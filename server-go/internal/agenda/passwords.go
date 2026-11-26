package agenda

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/barretodiego/agenda/server-go/internal/pairing"
)

type appPassword struct {
	ID        string  `json:"id"`
	UserID    string  `json:"userId"`
	DeviceID  *string `json:"deviceId"`
	Label     string  `json:"label"`
	Username  string  `json:"username"`
	Scopes    string  `json:"scopes"`
	RevokedAt *string `json:"revokedAt"`
	CreatedAt string  `json:"createdAt"`
	LastUsed  *string `json:"lastUsedAt"`
}

func newPassword(ctx context.Context, db *sql.DB, u user, label, scopes string) (appPassword, string, error) {
	label = strings.TrimSpace(label)
	if label == "" {
		label = "CalDAV/CardDAV Device"
	}
	hex, err := randomID(16)
	if err != nil {
		return appPassword{}, "", err
	}
	secret := fmt.Sprintf("agd-%s-%s-%s-%s", hex[:8], hex[8:16], hex[16:24], hex[24:])
	rec := appPassword{ID: uuid.NewString(), UserID: u.ID, DeviceID: u.DeviceID, Label: label, Username: u.Username, Scopes: scopes, CreatedAt: timestamp()}
	_, err = db.ExecContext(ctx, `INSERT INTO dav_app_passwords(id,user_id,device_id,label,username,secret_hash,scopes,created_at)
		VALUES(?,?,?,?,?,?,?,?)`, rec.ID, rec.UserID, rec.DeviceID, rec.Label, rec.Username, pairing.SHA256Hex(secret), rec.Scopes, rec.CreatedAt)
	return rec, secret, err
}

func (a *server) listPasswords(w http.ResponseWriter, r *http.Request, u user) error {
	base := a.publicURL(r)
	q := "SELECT id,user_id,device_id,label,username,scopes,revoked_at,created_at,last_used_at FROM dav_app_passwords"
	var args []any
	if u.Role != "owner" {
		q += " WHERE user_id=?"
		args = []any{u.ID}
	}
	passwords, err := collect(r.Context(), a.store.db, func(row scanner) (appPassword, error) {
		var p appPassword
		err := row.Scan(&p.ID, &p.UserID, &p.DeviceID, &p.Label, &p.Username, &p.Scopes, &p.RevokedAt, &p.CreatedAt, &p.LastUsed)
		return p, err
	}, q+" ORDER BY created_at DESC", args...)
	if err != nil {
		return err
	}
	apiJSON(w, 200, map[string]any{"passwords": passwords, "davRootUrl": base + "/dav/", "principalUrl": base + principalSet(u), "username": u.Username})
	return nil
}

func (a *server) issuePassword(w http.ResponseWriter, r *http.Request, u user) error {
	var input struct{ Label, Scopes string }
	if !readAPI(w, r, &input) {
		return nil
	}
	if input.Label == "" {
		input.Label = "CalDAV/CardDAV App"
	}
	if input.Scopes == "" {
		input.Scopes = "caldav,carddav"
	}
	rec, secret, err := newPassword(r.Context(), a.store.db, u, input.Label, input.Scopes)
	if err != nil {
		return err
	}
	base := a.publicURL(r)
	apiJSON(w, 201, map[string]any{"record": rec, "password": secret, "davRootUrl": base + "/dav/", "principalUrl": base + principalSet(u)})
	return nil
}

func (a *server) revokePassword(w http.ResponseWriter, r *http.Request, u user) error {
	ctx := r.Context()
	query := "UPDATE dav_app_passwords SET revoked_at=? WHERE id=? AND revoked_at IS NULL"
	args := []any{timestamp(), r.PathValue("id")}
	if u.Role != "owner" {
		query += " AND user_id=?"
		args = append(args, u.ID)
	}
	err := a.store.db.QueryRowContext(ctx, query+" RETURNING id", args...).Scan(new(string))
	if errors.Is(err, sql.ErrNoRows) {
		apiJSON(w, 404, map[string]bool{"ok": false})
		return nil
	}
	if err != nil {
		return err
	}
	apiJSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (a *server) mobileconfig(w http.ResponseWriter, r *http.Request, u user) error {
	var payload struct{ Label, BaseURL string }
	if !readAPI(w, r, &payload) {
		return nil
	}
	if payload.Label == "" {
		payload.Label = "Apple iOS/macOS (.mobileconfig)"
	}
	base := strings.TrimSpace(payload.BaseURL)
	if base == "" {
		base = a.publicURL(r)
	}
	uri, err := url.Parse(base)
	if err != nil || uri.Hostname() == "" || uri.User != nil || (uri.Scheme != "https" && uri.Scheme != "http") {
		apiError(w, 400, "invalid_base_url")
		return nil
	}
	rec, secret, err := newPassword(r.Context(), a.store.db, u, payload.Label, "caldav,carddav")
	if err != nil {
		return err
	}
	raw := appleProfile(a.config.ServerName, uri, u, secret)
	w.Header().Set("Content-Type", "application/x-apple-aspen-config; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="agenda-`+u.Username+`.mobileconfig"`)
	w.Header().Set("X-Agenda-Dav-Password-Id", rec.ID)
	w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	w.WriteHeader(200)
	_, _ = io.WriteString(w, raw)
	return nil
}

func plistField(key, raw string) string  { return textTag("key", key) + raw }
func plistText(key, value string) string { return plistField(key, textTag("string", value)) }

func appleProfile(serverName string, base *url.URL, u user, secret string) string {
	description := serverName + " (Agenda)"
	principal := base.Scheme + "://" + base.Host + principalSet(u)
	port, tls := "80", "<false/>"
	if base.Scheme == "https" {
		port, tls = "443", "<true/>"
	}
	if explicit := base.Port(); explicit != "" {
		port = explicit
	}
	items := ""
	for _, account := range []struct{ name, kind, label string }{{"CalDAV", "caldav", "Calendários"}, {"CardDAV", "carddav", "Contatos"}} {
		id := strings.ToUpper(uuid.NewString())
		prefix := account.name
		items += tag("dict", plistText(prefix+"AccountDescription", description+" — "+account.label)+
			plistText(prefix+"HostName", base.Hostname())+plistField(prefix+"Port", textTag("integer", port))+
			plistText(prefix+"PrincipalURL", principal)+plistField(prefix+"UseSSL", tls)+
			plistText(prefix+"Username", u.Username)+plistText(prefix+"Password", secret)+
			plistText("PayloadDescription", "Sincronização "+prefix+" nativa com seu servidor privado Agenda.")+
			plistText("PayloadDisplayName", description+" ("+prefix+")")+
			plistText("PayloadIdentifier", "dev.barreto.agenda."+account.kind+"."+id)+
			plistText("PayloadType", "com.apple."+account.kind+".account")+plistText("PayloadUUID", id)+
			plistField("PayloadVersion", "<integer>1</integer>"))
	}
	dp := strings.ToUpper(uuid.NewString())
	props := plistField("PayloadContent", tag("array", items)) +
		plistText("PayloadDescription", "Configura automaticamente Calendários (CalDAV) e Contatos (CardDAV) do servidor privado "+serverName+".") +
		plistText("PayloadDisplayName", description) + plistText("PayloadIdentifier", "dev.barreto.agenda.profile."+dp) +
		plistText("PayloadOrganization", "Agenda (Barreto Personal Suite)") + plistField("PayloadRemovalDisallowed", "<false/>") +
		plistText("PayloadType", "Configuration") + plistText("PayloadUUID", dp) + plistField("PayloadVersion", "<integer>1</integer>")
	return `<?xml version="1.0" encoding="UTF-8"?>` + "\n" +
		`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n" +
		`<plist version="1.0">` + tag("dict", props) + "</plist>\n"
}
