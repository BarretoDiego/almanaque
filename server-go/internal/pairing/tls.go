package pairing

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// RouteKind classifies the network category of a pairing route.
type RouteKind string

const (
	RouteKindTailscale    RouteKind = "tailscale"
	RouteKindMeshCustom   RouteKind = "mesh-custom"
	RouteKindPublic       RouteKind = "public"
	RouteKindLanRFC1918   RouteKind = "lan-rfc1918"
	RouteKindLanMDNS      RouteKind = "lan-mdns"
	RouteKindLanLinkLocal RouteKind = "lan-link-local"
	RouteKindLanCGNAT     RouteKind = "lan-cgnat"
	RouteKindLanULA       RouteKind = "lan-ula"
	RouteKindLoopback     RouteKind = "loopback"
)

// TLSPolicy specifies how a client must validate TLS for a given route.
type TLSPolicy string

const (
	TLSPolicySystemTLS            TLSPolicy = "system-tls"
	TLSPolicyPinnedLanFingerprint TLSPolicy = "pinned-lan-fingerprint"
)

// RouteClassifyOptions configures dynamic mesh suffix recognition (never hardcode *.ts.net).
type RouteClassifyOptions struct {
	MeshDNSSuffix string
}

// RouteTLSClassification describes a classified pairing route and its TLS policy.
type RouteTLSClassification struct {
	URL                 string    `json:"url"`
	Hostname            string    `json:"hostname"`
	Port                int       `json:"port"`
	Kind                RouteKind `json:"kind"`
	Policy              TLSPolicy `json:"policy"`
	RequiresFingerprint bool      `json:"requiresFingerprint"`
	Priority            int       `json:"priority"`
}

var sha256LowerHexRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// IsValidFingerprintHex reports whether fp is exactly 64 lowercase hexadecimal characters.
func IsValidFingerprintHex(fp string) bool {
	return sha256LowerHexRe.MatchString(fp)
}

// NormalizeFingerprint strips colons, hyphens, and whitespace, lowercases the input,
// and returns (normalized, true) if the result is a valid 64-hex SHA-256 fingerprint.
func NormalizeFingerprint(fp string) (string, bool) {
	var b strings.Builder
	b.Grow(len(fp))
	for _, r := range fp {
		switch r {
		case ':', '-', ' ', '\t', '\n', '\r':
			continue
		default:
			b.WriteRune(r)
		}
	}
	cleaned := strings.ToLower(b.String())
	if !IsValidFingerprintHex(cleaned) {
		return "", false
	}
	return cleaned, true
}

// ComputeCertFingerprintSHA256 returns the lowercase 64-hex SHA-256 fingerprint of a DER certificate.
func ComputeCertFingerprintSHA256(certDER []byte) string {
	sum := sha256.Sum256(certDER)
	return hex.EncodeToString(sum[:])
}

// VerifyLanCertificateFingerprint checks in constant time whether certDER matches expectedFP.
func VerifyLanCertificateFingerprint(expectedFP string, certDER []byte) bool {
	lower := strings.ToLower(expectedFP)
	if !IsValidFingerprintHex(lower) {
		return false
	}
	actual := ComputeCertFingerprintSHA256(certDER)
	return ConstantTimeHexEquals(lower, actual)
}

func stripBrackets(hostname string) string {
	if strings.HasPrefix(hostname, "[") && strings.HasSuffix(hostname, "]") {
		return hostname[1 : len(hostname)-1]
	}
	return hostname
}

func normalizeDNSSuffix(raw string) string {
	return strings.Trim(strings.ToLower(strings.TrimSpace(raw)), ".")
}

func classifyIPv4Bytes(ip [4]byte) RouteKind {
	a, b := ip[0], ip[1]
	switch {
	case a == 127 || a == 0:
		return RouteKindLoopback
	case a == 10:
		return RouteKindLanRFC1918
	case a == 172 && b >= 16 && b <= 31:
		return RouteKindLanRFC1918
	case a == 192 && b == 168:
		return RouteKindLanRFC1918
	case a == 169 && b == 254:
		return RouteKindLanLinkLocal
	case a == 100 && b >= 64 && b <= 127:
		return RouteKindLanCGNAT
	default:
		return RouteKindPublic
	}
}

func classifyIPAddr(addr netip.Addr) RouteKind {
	addr = addr.WithZone("")
	if addr.Is4() {
		return classifyIPv4Bytes(addr.As4())
	}
	if addr.Is4In6() {
		return classifyIPv4Bytes(addr.Unmap().As4())
	}
	if addr.IsLoopback() || addr.IsUnspecified() {
		return RouteKindLoopback
	}
	raw := addr.As16()
	firstHextet := uint16(raw[0])<<8 | uint16(raw[1])
	// fe80::/10 => 0xfe80 .. 0xfebf
	if firstHextet >= 0xfe80 && firstHextet <= 0xfebf {
		return RouteKindLanLinkLocal
	}
	// fc00::/7 => 0xfc00 .. 0xfdff (ULA)
	if firstHextet >= 0xfc00 && firstHextet <= 0xfdff {
		return RouteKindLanULA
	}
	return RouteKindPublic
}

// ClassifyHostname classifies a hostname or IP address into its RouteKind.
func ClassifyHostname(rawHostname string, opts RouteClassifyOptions) (RouteKind, error) {
	cleaned := strings.TrimSuffix(stripBrackets(strings.ToLower(strings.TrimSpace(rawHostname))), ".")
	if cleaned == "" {
		return "", errors.New("empty hostname in pairing URL")
	}
	if cleaned == "localhost" || strings.HasSuffix(cleaned, ".localhost") {
		return RouteKindLoopback, nil
	}
	if strings.HasSuffix(cleaned, ".local") {
		return RouteKindLanMDNS, nil
	}

	if addr, err := netip.ParseAddr(cleaned); err == nil {
		return classifyIPAddr(addr), nil
	}
	// Handle zone-stripped IPv6 if netip rejected an unusual zone
	if idx := strings.IndexByte(cleaned, '%'); idx > 0 {
		if addr, err := netip.ParseAddr(cleaned[:idx]); err == nil {
			return classifyIPAddr(addr), nil
		}
	}

	if strings.HasSuffix(cleaned, ".ts.net") {
		return RouteKindTailscale, nil
	}
	if suffix := normalizeDNSSuffix(opts.MeshDNSSuffix); suffix != "" {
		if cleaned == suffix || strings.HasSuffix(cleaned, "."+suffix) {
			return RouteKindMeshCustom, nil
		}
	}
	return RouteKindPublic, nil
}

func priorityForKind(kind RouteKind) int {
	switch kind {
	case RouteKindTailscale, RouteKindMeshCustom:
		return 1
	case RouteKindLanRFC1918, RouteKindLanMDNS, RouteKindLanLinkLocal, RouteKindLanCGNAT, RouteKindLanULA, RouteKindLoopback:
		return 2
	default:
		return 3
	}
}

// ClassifyRouteURL parses and classifies an HTTPS pairing route URL and determines its TLS policy.
func ClassifyRouteURL(rawURL string, opts RouteClassifyOptions) (RouteTLSClassification, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return RouteTLSClassification{}, fmt.Errorf("invalid pairing URL: %s", rawURL)
	}
	if strings.ToLower(parsed.Scheme) != "https" {
		return RouteTLSClassification{}, fmt.Errorf("pairing v2 requires HTTPS (got %s: in %s)", parsed.Scheme, rawURL)
	}

	hostname := strings.ToLower(parsed.Hostname())
	kind, err := ClassifyHostname(hostname, opts)
	if err != nil {
		return RouteTLSClassification{}, err
	}

	port := 443
	if p := parsed.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return RouteTLSClassification{}, fmt.Errorf("invalid port in pairing URL: %s", rawURL)
		}
		port = n
	}

	requiresFP := kind != RouteKindTailscale && kind != RouteKindMeshCustom && kind != RouteKindPublic
	policy := TLSPolicySystemTLS
	if requiresFP {
		policy = TLSPolicyPinnedLanFingerprint
	}

	return RouteTLSClassification{
		URL:                 strings.TrimRight(parsed.String(), "/"),
		Hostname:            stripBrackets(hostname),
		Port:                port,
		Kind:                kind,
		Policy:              policy,
		RequiresFingerprint: requiresFP,
		Priority:            priorityForKind(kind),
	}, nil
}

// SortRoutesByPreference sorts URLs in canonical Suite preference order:
// Mesh (Tailscale/Headscale) -> LAN HTTPS -> Public domain, preserving relative order within each group.
func SortRoutesByPreference(urls []string, opts RouteClassifyOptions) ([]RouteTLSClassification, error) {
	out := make([]RouteTLSClassification, 0, len(urls))
	for _, u := range urls {
		c, err := ClassifyRouteURL(u, opts)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	sort.SliceStable(out, func(i, j int) bool {
		return out[i].Priority < out[j].Priority
	})
	return out, nil
}

// ValidateRoutesTLSPolicy verifies that all routes are valid HTTPS URLs and that a valid fp is present
// whenever any route requires pinned-lan-fingerprint validation.
func ValidateRoutesTLSPolicy(urls []string, fp string, opts RouteClassifyOptions) ([]RouteTLSClassification, error) {
	if len(urls) == 0 {
		return nil, errors.New("at least one HTTPS URL is required")
	}
	routes := make([]RouteTLSClassification, 0, len(urls))
	needsFP := false
	for _, u := range urls {
		c, err := ClassifyRouteURL(u, opts)
		if err != nil {
			return nil, err
		}
		if c.RequiresFingerprint {
			needsFP = true
		}
		routes = append(routes, c)
	}
	if fp != "" && !IsValidFingerprintHex(fp) {
		return nil, errors.New("TLS fingerprint (fp) must be exactly 64 lowercase hex chars without ':'")
	}
	if needsFP && fp == "" {
		return nil, errors.New("LAN/raw IP route requires fp parameter (leaf certificate SHA-256)")
	}
	return routes, nil
}
