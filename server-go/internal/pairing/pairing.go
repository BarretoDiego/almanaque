package pairing

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// TestVector holds the mandatory suite-wide HMAC-SHA256 verification code test vector
// from docs/pairing-protocol.md.
var TestVector = struct {
	Secret       string
	Nonce        string
	ExpectedCode string
}{
	Secret:       "00112233445566778899aabbccddeeff",
	Nonce:        "0123456789abcdef",
	ExpectedCode: "625877",
}

var (
	secretHexRe      = regexp.MustCompile(`^[0-9a-fA-F]{32}$`)
	nonceHexRe       = regexp.MustCompile(`^[0-9a-fA-F]{16}$`)
	deviceTokenHexRe = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	sixDigitsRe      = regexp.MustCompile(`^\d{6}$`)
	uriSchemeRe      = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*$`)
)

var forbiddenQRParams = map[string]struct{}{
	"token":         {},
	"mastertoken":   {},
	"master_token":  {},
	"apikey":        {},
	"api_key":       {},
	"password":      {},
	"passwd":        {},
	"authorization": {},
	"auth":          {},
	"secret":        {},
}

// QRPayload represents a parsed or to-be-encoded Pairing v2 QR URI.
type QRPayload struct {
	Scheme  string   `json:"scheme"`
	Version int      `json:"version"`
	Name    string   `json:"name"`
	Pair    string   `json:"pair"`
	URLs    []string `json:"urls"`
	FP      string   `json:"fp,omitempty"`
}

// IsValidSecretHex reports whether s is a 32-character hexadecimal ephemeral pairing secret.
func IsValidSecretHex(s string) bool {
	return secretHexRe.MatchString(s)
}

// IsValidNonceHex reports whether s is a 16-character hexadecimal claim nonce.
func IsValidNonceHex(s string) bool {
	return nonceHexRe.MatchString(s)
}

// IsValidDeviceTokenHex reports whether s is a 64-character hexadecimal device bearer token.
func IsValidDeviceTokenHex(s string) bool {
	return deviceTokenHexRe.MatchString(s)
}

// SHA256Hex returns the lowercase hexadecimal SHA-256 digest of value (UTF-8).
func SHA256Hex(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func randomHex(numBytes int) (string, error) {
	b := make([]byte, numBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// GeneratePairSecret generates a cryptographically random 32-hex (16-byte) ephemeral pairing secret.
func GeneratePairSecret() (string, error) {
	return randomHex(16)
}

// GenerateNonce generates a cryptographically random 16-hex (8-byte) claim nonce.
func GenerateNonce() (string, error) {
	return randomHex(8)
}

// GenerateDeviceToken generates a cryptographically random 64-hex (32-byte) device token.
func GenerateDeviceToken() (string, error) {
	return randomHex(32)
}

// ComputeVerificationCode computes the 6-digit Pairing v2 confirmation code:
//
//	uint32_be(HMAC_SHA256(key = hex_decode(secretHex), msg = utf8(nonce))[0..4]) % 1_000_000
//
// zero-padded to 6 digits.
func ComputeVerificationCode(secretHex, nonce string) (string, error) {
	if !IsValidSecretHex(secretHex) {
		return "", errors.New("invalid pair secret: expected 32 hex chars")
	}
	if len(nonce) == 0 {
		return "", errors.New("invalid nonce: expected non-empty string")
	}
	key, err := hex.DecodeString(secretHex)
	if err != nil {
		return "", fmt.Errorf("invalid pair secret hex: %w", err)
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(nonce))
	digest := mac.Sum(nil)
	num := binary.BigEndian.Uint32(digest[:4]) % 1_000_000
	return fmt.Sprintf("%06d", num), nil
}

// FormatVerificationCode formats a 6-digit code for human readability ("625877" -> "625 877").
func FormatVerificationCode(code string) string {
	if sixDigitsRe.MatchString(code) {
		return code[:3] + " " + code[3:]
	}
	return code
}

// ConstantTimeHexEquals compares two strings in constant time when they have equal length.
func ConstantTimeHexEquals(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func assertURLContainsNoSecrets(rawURL string) error {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("invalid pairing route URL: %w", err)
	}
	if parsed.User != nil {
		return errors.New("pairing route URL must not contain embedded credentials")
	}
	for k := range parsed.Query() {
		if _, forbidden := forbiddenQRParams[strings.ToLower(k)]; forbidden {
			return fmt.Errorf("forbidden secret parameter %q in pairing route URL", k)
		}
	}
	return nil
}

// BuildPairingURI builds a canonical Pairing v2 QR URI without any master tokens or secrets.
func BuildPairingURI(payload QRPayload) (string, error) {
	if !uriSchemeRe.MatchString(payload.Scheme) {
		return "", fmt.Errorf("invalid pairing URI scheme: %s", payload.Scheme)
	}
	name := strings.TrimSpace(payload.Name)
	if name == "" {
		return "", errors.New("pairing payload requires a non-empty server name")
	}
	if !IsValidSecretHex(payload.Pair) {
		return "", errors.New("pairing payload requires a 32-hex ephemeral secret")
	}
	fp := strings.ToLower(strings.TrimSpace(payload.FP))
	if _, err := ValidateRoutesTLSPolicy(payload.URLs, fp, RouteClassifyOptions{}); err != nil {
		return "", err
	}
	for _, u := range payload.URLs {
		if err := assertURLContainsNoSecrets(u); err != nil {
			return "", err
		}
	}

	// Preserve deterministic parameter order matching TS URLSearchParams: v, name, pair, url..., fp.
	var b strings.Builder
	b.WriteString(strings.ToLower(payload.Scheme))
	b.WriteString("://pair?v=2&name=")
	b.WriteString(url.QueryEscape(name))
	b.WriteString("&pair=")
	b.WriteString(strings.ToLower(payload.Pair))
	for _, u := range payload.URLs {
		b.WriteString("&url=")
		b.WriteString(url.QueryEscape(u))
	}
	if fp != "" {
		b.WriteString("&fp=")
		b.WriteString(url.QueryEscape(fp))
	}
	return b.String(), nil
}

// ParsePairingURI parses and validates a Pairing v2 QR URI, rejecting embedded secrets and invalid TLS policy.
func ParsePairingURI(rawURI string) (QRPayload, error) {
	parsed, err := url.Parse(rawURI)
	if err != nil || parsed.Scheme == "" || !uriSchemeRe.MatchString(parsed.Scheme) {
		return QRPayload{}, errors.New("malformed pairing URI")
	}
	if strings.ToLower(parsed.Host) != "pair" {
		return QRPayload{}, errors.New("invalid pairing URI host")
	}
	if parsed.User != nil {
		return QRPayload{}, errors.New("forbidden credentials in pairing URI")
	}
	query, err := url.ParseQuery(parsed.RawQuery)
	if err != nil {
		return QRPayload{}, errors.New("malformed pairing URI query")
	}
	for k := range query {
		if _, forbidden := forbiddenQRParams[strings.ToLower(k)]; forbidden {
			return QRPayload{}, fmt.Errorf("forbidden secret parameter %q in pairing URI (never embed master tokens in QR)", k)
		}
	}
	if v := query.Get("v"); v != "2" {
		return QRPayload{}, fmt.Errorf("unsupported pairing version: %s", v)
	}

	name := strings.TrimSpace(query.Get("name"))
	pair := strings.TrimSpace(query.Get("pair"))
	rawURLs := query["url"]
	urls := make([]string, 0, len(rawURLs))
	for _, u := range rawURLs {
		if strings.HasPrefix(u, "https://") {
			urls = append(urls, u)
		}
	}
	fp := strings.ToLower(strings.TrimSpace(query.Get("fp")))

	if name == "" || pair == "" || !IsValidSecretHex(pair) || len(urls) == 0 || len(urls) != len(rawURLs) {
		return QRPayload{}, errors.New("incomplete or malformed pairing URI")
	}
	if fp != "" && !IsValidFingerprintHex(fp) {
		return QRPayload{}, errors.New("invalid TLS fingerprint (fp) in pairing URI")
	}
	if _, err := ValidateRoutesTLSPolicy(urls, fp, RouteClassifyOptions{}); err != nil {
		return QRPayload{}, err
	}
	for _, u := range urls {
		if err := assertURLContainsNoSecrets(u); err != nil {
			return QRPayload{}, err
		}
	}

	return QRPayload{
		Scheme:  strings.ToLower(parsed.Scheme),
		Version: 2,
		Name:    name,
		Pair:    strings.ToLower(pair),
		URLs:    urls,
		FP:      fp,
	}, nil
}
