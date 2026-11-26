package agenda

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"log"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/barretodiego/agenda/server-go/internal/pairing"
	qrcode "github.com/skip2/go-qrcode"
)

const (
	pairTTL       = 10 * time.Minute
	claimTTL      = 2 * time.Minute
	redeliveryTTL = time.Minute
)

type session struct {
	expires      time.Time
	claims       int
	used         bool
	role, friend string
}

type claim struct {
	id, hash, device, platform, code, status string
	expires                                  time.Time
	token, deviceID, role                    string
	user                                     user
	redelivery                               time.Time
}

type pairingService struct {
	mu                    sync.Mutex
	claimLimit, pollLimit *pairing.SlidingWindowRateLimiter
	sessions              map[string]*session
	claims                map[string]*claim
	order                 []string
}

func newPairing() *pairingService {
	return &pairingService{claimLimit: pairing.NewSlidingWindowRateLimiter(10, time.Minute, nil),
		pollLimit: pairing.NewSlidingWindowRateLimiter(90, time.Minute, nil),
		sessions:  map[string]*session{}, claims: map[string]*claim{}}
}

func (p *pairingService) clean(now time.Time) {
	for key, s := range p.sessions {
		if now.After(s.expires.Add(time.Minute)) {
			delete(p.sessions, key)
		}
	}
	for key, c := range p.claims {
		if c.status == "pending" && now.After(c.expires) {
			c.status = "expired"
		}
		if !c.redelivery.IsZero() && now.After(c.redelivery) {
			c.token = ""
		}
		if now.After(c.expires.Add(2*time.Minute)) && now.After(c.redelivery) {
			delete(p.claims, key)
		}
	}
	p.order = slices.DeleteFunc(p.order, func(id string) bool { return p.claims[id] == nil })
}

func randomID(size int) (string, error) {
	buf := make([]byte, size)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func clipText(s string, limit int) string {
	chars := []rune(strings.TrimSpace(s))
	return string(chars[:min(len(chars), limit)])
}

func (a *server) pairStart(w http.ResponseWriter, r *http.Request, u user) error {
	var payload struct {
		URLs   []string `json:"urls"`
		FP     *string  `json:"fp"`
		Role   string   `json:"defaultRole"`
		Friend string   `json:"friendUsername"`
	}
	if !readAPI(w, r, &payload) {
		return nil
	}
	urls := payload.URLs
	if len(urls) == 0 {
		urls = []string{}
		if a.config.PublicURL != "" || r.Header.Get("X-Forwarded-Proto") == "https" && r.Header.Get("X-Forwarded-For") != "" {
			urls = append(urls, a.publicURL(r))
		}
		if a.config.LANURL != "" {
			urls = append(urls, a.config.LANURL)
		}
	}
	fp := a.config.LANFP
	if payload.FP != nil {
		fp = *payload.FP
	}
	if len(urls) == 0 {
		apiError(w, 400, "At least one HTTPS URL is required")
		return nil
	}
	secret, err := pairing.GeneratePairSecret()
	if err != nil {
		return err
	}
	uri, err := pairing.BuildPairingURI(pairing.QRPayload{Scheme: "agenda", Name: a.config.ServerName, Pair: secret, URLs: urls, FP: fp})
	if err != nil {
		apiError(w, 400, err.Error())
		return nil
	}
	png, err := qrcode.Encode(uri, qrcode.Medium, 280)
	if err != nil {
		return err
	}
	p := a.pairing
	p.mu.Lock()
	now := time.Now()
	p.clean(now)
	expires := now.Add(pairTTL)
	if payload.Role != "friend" {
		payload.Role = "owner"
	}
	p.sessions[pairing.SHA256Hex(secret)] = &session{expires: expires, role: payload.Role, friend: payload.Friend}
	p.mu.Unlock()
	apiJSON(w, 201, map[string]any{"secret": secret, "uri": uri, "expiresInSec": int(pairTTL.Seconds()),
		"expiresAt": iso(expires), "qrDataUrl": "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)})
	return nil
}

func (a *server) pairClaim(w http.ResponseWriter, r *http.Request) {
	var payload struct{ Secret, Device, Platform, Nonce string }
	if !readAPI(w, r, &payload) {
		return
	}
	p := a.pairing
	if !p.claimLimit.Allow(clientIP(r)) {
		apiError(w, 429, "rate_limited")
		return
	}
	secret := strings.ToLower(strings.TrimSpace(payload.Secret))
	nonce := strings.TrimSpace(payload.Nonce)
	name := clipText(payload.Device, 80)
	if !pairing.IsValidSecretHex(secret) || !pairing.IsValidNonceHex(nonce) || name == "" {
		apiError(w, 400, "invalid_claim_payload")
		return
	}
	platform := clipText(payload.Platform, 32)
	if platform == "" {
		platform = "unknown"
	}
	hash := pairing.SHA256Hex(secret)
	p.mu.Lock()
	defer p.mu.Unlock()
	now := time.Now()
	p.clean(now)
	s := p.sessions[hash]
	if s == nil || now.After(s.expires) {
		apiError(w, 404, "invalid_or_expired_secret")
		return
	}
	if s.used {
		apiError(w, 410, "secret_used")
		return
	}
	if s.claims >= 5 {
		apiError(w, 429, "too_many_claims")
		return
	}
	id, err := randomID(16)
	if err != nil {
		writeInternal(w, err)
		return
	}
	code, err := pairing.ComputeVerificationCode(secret, nonce)
	if err != nil {
		apiError(w, 400, "invalid_claim_payload")
		return
	}
	s.claims++
	p.claims[id] = &claim{id: id, device: name, platform: platform, code: code, hash: hash, status: "pending", expires: now.Add(claimTTL)}
	p.order = append(p.order, id)
	apiJSON(w, 202, map[string]any{"requestId": id, "code": code, "expiresInSec": int(claimTTL.Seconds())})
}

func (a *server) pairPoll(w http.ResponseWriter, r *http.Request) {
	p := a.pairing
	if r.Method == http.MethodGet && !p.pollLimit.Allow(clientIP(r)) {
		apiError(w, 429, "rate_limited")
		return
	}
	secret := r.Header.Get("X-Pair-Secret")
	if !pairing.IsValidSecretHex(secret) {
		apiError(w, 401, "missing_or_invalid_pair_secret")
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	now := time.Now()
	p.clean(now)
	c := p.claims[r.PathValue("id")]
	if c == nil || subtle.ConstantTimeCompare([]byte(c.hash), []byte(pairing.SHA256Hex(secret))) != 1 {
		apiError(w, 404, "claim_not_found")
		return
	}
	if r.Method == http.MethodPost {
		delete(p.claims, c.id)
		apiJSON(w, 200, map[string]any{"ok": true})
		return
	}
	if c.status == "approved" && c.token != "" {
		if c.redelivery.IsZero() {
			c.redelivery = now.Add(redeliveryTTL)
		}
		apiJSON(w, 200, map[string]any{"status": c.status, "token": c.token, "deviceId": c.deviceID,
			"role": c.role, "user": publicUser(c.user)})
		return
	}
	status := c.status
	if status == "approved" {
		status = "expired"
	}
	apiJSON(w, 200, map[string]any{"status": status})
}

func (a *server) pairPending(w http.ResponseWriter, r *http.Request, u user) error {
	p := a.pairing
	p.mu.Lock()
	defer p.mu.Unlock()
	p.clean(time.Now())
	out := []map[string]any{}
	for _, id := range p.order {
		c := p.claims[id]
		if c == nil || c.status != "pending" {
			continue
		}
		out = append(out, map[string]any{"requestId": c.id, "device": c.device, "platform": c.platform, "code": c.code,
			"formattedCode": pairing.FormatVerificationCode(c.code), "expiresAt": iso(c.expires)})
	}
	apiJSON(w, 200, map[string]any{"pending": out})
	return nil
}

func (a *server) pairApprove(w http.ResponseWriter, r *http.Request, admin user) error {
	var payload struct {
		RequestID, Role, UserID, FriendUsername, FriendDisplayName string
	}
	if !readAPI(w, r, &payload) {
		return nil
	}
	if payload.RequestID == "" {
		apiError(w, 400, "requestId_required")
		return nil
	}
	p := a.pairing
	p.mu.Lock()
	defer p.mu.Unlock()
	p.clean(time.Now())
	c := p.claims[payload.RequestID]
	if c == nil {
		apiError(w, 404, "claim_not_found")
		return nil
	}
	if c.status != "pending" {
		apiError(w, 409, "claim_"+c.status)
		return nil
	}
	s := p.sessions[c.hash]
	if s == nil {
		return errors.New("pairing session is missing")
	}
	role := payload.Role
	if role == "" {
		role = s.role
	}
	if role != "owner" && role != "friend" {
		apiError(w, 400, "invalid_role")
		return nil
	}
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var u user
	switch {
	case payload.UserID != "":
		u, err = scanUser(tx.QueryRowContext(ctx, usersQuery+" WHERE id=?", payload.UserID))
	case role == "owner":
		u, err = ownerUser(ctx, tx)
	default:
		handle := payload.FriendUsername
		if handle == "" {
			handle = s.friend
		}
		if handle == "" {
			handle = "friend-" + c.id[:6]
		}
		handle = strings.ToLower(handle)
		u, err = scanUser(tx.QueryRowContext(ctx, usersQuery+" WHERE username=?", handle))
		if err != nil {
			if payload.FriendDisplayName == "" {
				payload.FriendDisplayName = c.device
			}
			u, err = createUser(ctx, tx, handle, payload.FriendDisplayName, "", "friend")
		}
	}
	if err != nil {
		return err
	}
	if role != u.Role {
		apiError(w, 400, "user_role_mismatch")
		return nil
	}
	token, err := pairing.GenerateDeviceToken()
	if err != nil {
		return err
	}
	id, err := insertDevice(ctx, tx, u, c.device, c.platform, role, token)
	if err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.used = true
	for _, other := range p.claims {
		if other.id != c.id && other.hash == c.hash && other.status == "pending" {
			other.status = "denied"
		}
	}
	c.status, c.token, c.deviceID, c.role, c.user = "approved", token, id, role, u
	if err := a.store.syncDevices(ctx); err != nil {
		log.Printf("Almanaque devices snapshot: %v", err)
	}
	apiJSON(w, 200, map[string]any{"ok": true, "deviceId": id, "role": role, "user": u})
	return nil
}

func (a *server) pairDeny(w http.ResponseWriter, r *http.Request, u user) error {
	var payload struct{ RequestID string }
	if !readAPI(w, r, &payload) {
		return nil
	}
	if payload.RequestID == "" {
		apiError(w, 400, "requestId_required")
		return nil
	}
	p := a.pairing
	p.mu.Lock()
	defer p.mu.Unlock()
	c := p.claims[payload.RequestID]
	ok := c != nil && c.status == "pending"
	status := 404
	if ok {
		c.status = "denied"
		status = 200
	}
	apiJSON(w, status, map[string]any{"ok": ok})
	return nil
}
