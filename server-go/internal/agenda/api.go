package agenda

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
)

var appCapabilities = []string{"caldav", "carddav", "icalendar", "vcard", "recurrence", "reminders", "shared-calendars",
	"invites", "caderno-tasks-feed", "apple-mobileconfig"}

func manifest() map[string]any {
	return map[string]any{"suite": "selfstream", "schemaVersion": 1, "app": "almanaque", "displayName": "Almanaque", "version": "0.1.0",
		"pairing": map[string]any{"version": 2, "scheme": "agenda://pair", "claimPath": "/v1/pair/claim"}, "capabilities": appCapabilities,
		"healthPath": "/healthz", "license": "AGPL-3.0-or-later", "minClientVersion": "0.1.0",
		"links": map[string]string{"repository": "https://github.com/BarretoDiego/agenda"}}
}

func apiJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
func apiError(w http.ResponseWriter, status int, code string) {
	apiJSON(w, status, map[string]string{"error": code})
}

func readAPI(w http.ResponseWriter, r *http.Request, payload any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20))
	err := dec.Decode(payload)
	if errors.Is(err, io.EOF) {
		return true
	}
	if err == nil {
		var trailing json.RawMessage
		if err = dec.Decode(&trailing); errors.Is(err, io.EOF) {
			return true
		}
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		apiError(w, 413, "payload_too_large")
	} else {
		apiError(w, 400, "invalid_json")
	}
	return false
}

func publicUser(u user) map[string]any {
	return map[string]any{"id": u.ID, "username": u.Username, "displayName": u.DisplayName, "email": u.Email, "role": u.Role}
}

func socketIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func isLoopback(host string) bool {
	return host == "127.0.0.1" || host == "::1" || host == "::ffff:127.0.0.1"
}

func clientIP(r *http.Request) string {
	remote := socketIP(r)
	if isLoopback(remote) {
		hops := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
		for i := len(hops) - 1; i >= 0; i-- {
			if ip := strings.TrimSpace(hops[i]); ip != "" {
				return ip
			}
		}
	}
	return remote
}

func localRequest(r *http.Request) bool {
	if !isLoopback(socketIP(r)) || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return false
	}
	for _, header := range []string{"Authorization", "Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
		if r.Header.Get(header) != "" {
			return false
		}
	}
	parsed, err := url.Parse("http://" + r.Host)
	if err != nil || parsed.User != nil {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return false
	}
	origin := r.Header.Get("Origin")
	return origin == "" || origin == "http://"+parsed.Host
}

func (a *server) publicURL(r *http.Request) string {
	if a.config.PublicURL != "" {
		return a.config.PublicURL
	}
	scheme := "http"
	if r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}

func (a *server) auth(next func(http.ResponseWriter, *http.Request, user) error, local, admin bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var u user
		err := sql.ErrNoRows
		if token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok && token != "" {
			u, err = a.store.authenticate(r.Context(), strings.TrimSpace(token), "", "")
		} else if local && localRequest(r) {
			u, err = ownerUser(r.Context(), a.store.db)
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			writeInternal(w, err)
			return
		}
		if admin && u.Role != "owner" {
			apiError(w, 403, "admin_required")
			return
		}
		if u.ID == "" || errors.Is(err, sql.ErrNoRows) {
			apiError(w, 401, "unauthorized")
			return
		}
		if err := next(w, r, u); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				apiError(w, 404, "not_found")
			} else {
				writeInternal(w, err)
			}
		}
	}
}

func (a *server) apiRoutes() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/", staticWeb(a.config.WebDir))
	mux.HandleFunc("GET /.well-known/suite-service.json", func(w http.ResponseWriter, r *http.Request) { apiJSON(w, 200, manifest()) })
	mux.HandleFunc("POST /v1/pair/claim", a.pairClaim)
	mux.HandleFunc("GET /v1/pair/claim/{id}", a.pairPoll)
	mux.HandleFunc("POST /v1/pair/claim/{id}/ack", a.pairPoll)
	mux.HandleFunc("GET /v1/pair", a.auth(func(w http.ResponseWriter, r *http.Request, u user) error {
		apiJSON(w, 200, map[string]any{"name": a.config.ServerName, "app": "agenda", "version": "0.1.0", "deviceId": u.DeviceID,
			"role": u.Role, "user": publicUser(u), "capabilities": appCapabilities})
		return nil
	}, false, false))
	mux.HandleFunc("POST /v1/admin/pair/start", a.auth(a.pairStart, true, true))
	mux.HandleFunc("GET /v1/admin/pair/pending", a.auth(a.pairPending, true, true))
	mux.HandleFunc("POST /v1/admin/pair/approve", a.auth(a.pairApprove, true, true))
	mux.HandleFunc("POST /v1/admin/pair/deny", a.auth(a.pairDeny, true, true))
	mux.HandleFunc("GET /v1/admin/devices", a.auth(func(w http.ResponseWriter, r *http.Request, u user) error {
		ctx := r.Context()
		devices, err := a.store.listDevices(ctx, true)
		if err != nil {
			return err
		}
		users, err := collect(ctx, a.store.db, scanUser, usersQuery+" ORDER BY role DESC,created_at ASC")
		if err != nil {
			return err
		}
		apiJSON(w, 200, map[string]any{"devices": devices, "users": users})
		return nil
	}, true, true))
	mux.HandleFunc("DELETE /v1/admin/devices/{id}", a.auth(func(w http.ResponseWriter, r *http.Request, u user) error {
		id := r.PathValue("id")
		ok, err := a.store.revokeDevice(r.Context(), id)
		if err != nil {
			return err
		}
		status := 404
		if ok {
			status = 200
		}
		apiJSON(w, status, map[string]any{"ok": ok})
		return nil
	}, true, true))
	mux.HandleFunc("POST /v1/admin/users", a.auth(func(w http.ResponseWriter, r *http.Request, u user) error {
		var input struct{ Username, DisplayName, Email, Role string }
		if !readAPI(w, r, &input) {
			return nil
		}
		if input.Username == "" || input.DisplayName == "" {
			apiError(w, 400, "username_and_displayName_required")
			return nil
		}
		role := "friend"
		if input.Role == "owner" {
			role = "owner"
		}
		ctx := r.Context()
		tx, err := a.store.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		created, err := createUser(ctx, tx, input.Username, input.DisplayName, input.Email, role)
		if err != nil {
			apiError(w, 409, "user_exists")
			return nil
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		apiJSON(w, 201, map[string]any{"user": created})
		return nil
	}, true, true))
	mux.HandleFunc("GET /v1/dav/passwords", a.auth(a.listPasswords, true, false))
	mux.HandleFunc("POST /v1/dav/passwords", a.auth(a.issuePassword, true, false))
	mux.HandleFunc("DELETE /v1/dav/passwords/{id}", a.auth(a.revokePassword, true, false))
	mux.HandleFunc("POST /v1/dav/mobileconfig", a.auth(a.mobileconfig, true, false))
	mux.HandleFunc("GET /v1/calendars", a.auth(a.listCalendars, true, false))
	mux.HandleFunc("POST /v1/calendars", a.auth(a.createCalendar, true, false))
	mux.HandleFunc("PATCH /v1/calendars/{id}", a.auth(a.changeCalendar, true, false))
	mux.HandleFunc("DELETE /v1/calendars/{id}", a.auth(a.changeCalendar, true, false))
	mux.HandleFunc("GET /v1/calendars/{id}/shares", a.auth(a.calendarShares, true, false))
	mux.HandleFunc("POST /v1/calendars/{id}/shares", a.auth(a.calendarShares, true, false))
	mux.HandleFunc("DELETE /v1/calendars/{id}/shares/{share}", a.auth(a.calendarShares, true, false))
	mux.HandleFunc("GET /v1/calendars/{id}/export.ics", a.auth(a.exportCalendar, true, false))
	mux.HandleFunc("POST /v1/calendars/{id}/import.ics", a.auth(a.importCalendar, true, false))
	mux.HandleFunc("GET /v1/events", a.auth(a.listEvents, true, false))
	mux.HandleFunc("POST /v1/events", a.auth(a.createEvent, true, false))
	mux.HandleFunc("GET /v1/events/{id}", a.auth(a.changeEvent, true, false))
	mux.HandleFunc("PATCH /v1/events/{id}", a.auth(a.changeEvent, true, false))
	mux.HandleFunc("DELETE /v1/events/{id}", a.auth(a.changeEvent, true, false))
	mux.HandleFunc("GET /v1/events/{id}/invite.ics", a.auth(a.invite, true, false))
	mux.HandleFunc("GET /v1/contacts", a.auth(a.listContacts, true, false))
	mux.HandleFunc("POST /v1/contacts", a.auth(a.createContact, true, false))
	mux.HandleFunc("GET /v1/contacts/{id}", a.auth(a.changeContact, true, false))
	mux.HandleFunc("PATCH /v1/contacts/{id}", a.auth(a.changeContact, true, false))
	mux.HandleFunc("DELETE /v1/contacts/{id}", a.auth(a.changeContact, true, false))
	mux.HandleFunc("GET /v1/contacts/export.vcf", a.auth(a.exportContacts, true, false))
	mux.HandleFunc("POST /v1/contacts/import.vcf", a.auth(a.importContacts, true, false))
	mux.HandleFunc("GET /v1/integrations/caderno/tasks", a.auth(a.cadernoTasks, true, false))
	mux.HandleFunc("POST /v1/integrations/caderno/tasks", a.auth(a.cadernoTasks, true, false))
	mux.HandleFunc("POST /v1/integrations/caderno/sync", a.auth(a.cadernoSync, true, false))
	return mux
}
