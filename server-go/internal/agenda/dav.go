package agenda

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

type server struct {
	upstream cadernoState
	store    *store
	config   Config
	pairing  *pairingService
}

func New(ctx context.Context, config Config) (http.Handler, func() error, error) {
	s, err := openStore(ctx, config)
	if err != nil {
		return nil, nil, err
	}
	if config.Demo {
		if err := seedDemo(ctx, s); err != nil {
			s.db.Close()
			return nil, nil, err
		}
	}
	app := &server{store: s, config: config, pairing: newPairing()}
	api := app.apiRoutes()
	start := time.Now()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Pair-Secret, Depth, If-Match, If-None-Match")
		w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS, PROPFIND, PROPPATCH, REPORT, MKCALENDAR")
		if strings.HasPrefix(r.URL.Path, "/v1/") || strings.HasPrefix(r.URL.Path, "/dav") {
			w.Header().Set("Cache-Control", "no-store")
		}
		if r.Method == http.MethodOptions && !strings.HasPrefix(r.URL.Path, "/dav") && !strings.HasPrefix(r.URL.Path, "/.well-known/") {
			w.WriteHeader(204)
			return
		}
		switch r.URL.Path {
		case "/healthz":
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "app": "agenda", "version": "0.1.0",
				"uptimeSec": int(time.Since(start).Seconds()), "demoMode": config.Demo})
		case "/.well-known/caldav", "/.well-known/carddav":
			w.Header().Set("Location", "/dav/")
			w.WriteHeader(http.StatusMovedPermanently)
		default:
			if r.URL.Path == "/dav" || strings.HasPrefix(r.URL.Path, "/dav/") {
				app.dav(w, r)
			} else {
				api.ServeHTTP(w, r)
			}
		}
	}), s.db.Close, nil
}

func (a *server) dav(w http.ResponseWriter, r *http.Request) {
	if r.Method == "OPTIONS" {
		w.Header().Set("Allow", "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCALENDAR, MKCOL")
		w.Header().Set("DAV", davHeader)
		w.Header().Set("Content-Length", "0")
		w.WriteHeader(200)
		return
	}
	username, password, _ := r.BasicAuth()
	bearer, isBearer := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !isBearer {
		bearer = ""
	}
	u, err := a.store.authenticate(r.Context(), strings.TrimSpace(bearer), username, password)
	if err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			writeInternal(w, err)
			return
		}
		w.Header().Set("WWW-Authenticate", `Basic realm="Agenda CalDAV/CardDAV", charset="UTF-8"`)
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(401)
		_, _ = io.WriteString(w, "Authentication required")
		return
	}
	segments := strings.Split(strings.Trim(r.URL.EscapedPath(), "/"), "/")
	for i, part := range segments {
		value, err := url.PathUnescape(part)
		if err != nil {
			w.WriteHeader(400)
			return
		}
		segments[i] = value
	}
	if len(segments) == 1 {
		if r.Method == "PROPFIND" {
			p := principalSet(u)
			multiStatus(w, []string{propResponse("/dav/", "<D:resourcetype><D:collection/></D:resourcetype>"+
				tag("D:current-user-principal", href(p))+tag("D:principal-URL", href(p)))}, "")
		} else {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = io.WriteString(w, "Agenda CalDAV/CardDAV endpoint")
		}
		return
	}
	ns := segments[1]
	owner := ""
	if len(segments) >= 3 {
		owner = strings.ToLower(segments[2])
	}
	if ns == "principals" && len(segments) == 3 {
		if owner != u.Username {
			w.WriteHeader(403)
			return
		}
		if r.Method != "PROPFIND" {
			w.WriteHeader(405)
			return
		}
		p := principalSet(u)
		props := "<D:resourcetype><D:principal/></D:resourcetype>" + textTag("D:displayname", u.DisplayName) +
			tag("D:current-user-principal", href(p)) + tag("D:principal-URL", href(p)) +
			tag("C:calendar-home-set", href(homeSet(u, true))) + tag("CR:addressbook-home-set", href(homeSet(u, false))) +
			tag("C:calendar-user-address-set", href("mailto:"+u.Email))
		multiStatus(w, []string{propResponse(p, props)}, "")
		return
	}
	isCalendar := ns == "calendars"
	if !isCalendar && ns != "addressbooks" {
		w.WriteHeader(404)
		return
	}
	scope := "carddav"
	if isCalendar {
		scope = "caldav"
	}
	if u.Scopes != nil && !slices.Contains(u.Scopes, scope) {
		w.WriteHeader(403)
		_, _ = io.WriteString(w, "Insufficient DAV scope")
		return
	}
	if (!isCalendar || len(segments) == 3) && owner != u.Username {
		w.WriteHeader(403)
		return
	}
	switch len(segments) {
	case 3:
		a.davHome(w, r, u, isCalendar)
	case 4, 5:
		a.davCollection(w, r, u, isCalendar, owner, segments[3], segments[4:])
	default:
		w.WriteHeader(404)
	}
}

func principalSet(u user) string { return "/dav/principals/" + segment(u.Username) + "/" }

func homeSet(u user, calendar bool) string {
	if calendar {
		return "/dav/calendars/" + segment(u.Username) + "/"
	}
	return "/dav/addressbooks/" + segment(u.Username) + "/"
}

func (a *server) davHome(w http.ResponseWriter, r *http.Request, u user, isCalendar bool) {
	if r.Method != "PROPFIND" {
		w.WriteHeader(405)
		return
	}
	title := "Contatos de "
	if isCalendar {
		title = "Calendários de "
	}
	responses := []string{propResponse(homeSet(u, isCalendar), "<D:resourcetype><D:collection/></D:resourcetype>"+
		textTag("D:displayname", title+u.DisplayName)+tag("D:current-user-principal", href(principalSet(u))))}
	if r.Header.Get("Depth") != "0" {
		collections, err := a.store.collections(r.Context(), u, isCalendar)
		if err != nil {
			writeInternal(w, err)
			return
		}
		if isCalendar {
			virtuals := []string{"_birthdays"}
			if u.Role == "owner" {
				virtuals = append(virtuals, "_caderno")
			}
			for _, slug := range virtuals {
				c, _, err := a.store.virtual(r.Context(), a.store.db, u, slug)
				if err != nil {
					writeInternal(w, err)
					return
				}
				collections = append(collections, c)
			}
		}
		for _, c := range collections {
			responses = append(responses, collectionResponse(c, true))
		}
	}
	multiStatus(w, responses, "")
}

func (a *server) davCollection(w http.ResponseWriter, r *http.Request, u user, isCal bool, owner, slug string, tail []string) {
	ctx := r.Context()
	isVirtual := isCal && owner == u.Username && (slug == "_birthdays" || (slug == "_caderno" && u.Role == "owner"))
	if len(tail) == 0 && isCal && (r.Method == "MKCALENDAR" || r.Method == "MKCOL" || r.Method == "PROPPATCH") {
		if isVirtual {
			w.WriteHeader(403)
			return
		}
		a.writeCalendar(w, r, u, owner, slug)
		return
	}
	if len(tail) == 1 && (r.Method == http.MethodPut || r.Method == http.MethodDelete) {
		if isVirtual {
			w.WriteHeader(403)
			return
		}
		ext := ".vcf"
		if isCal {
			ext = ".ics"
		}
		name := tail[0]
		if !strings.HasSuffix(strings.ToLower(name), ext) || len(name) <= len(ext) {
			w.WriteHeader(404)
			return
		}
		a.writeResource(w, r, u, isCal, owner, slug, name[:len(name)-len(ext)])
		return
	}
	if len(tail) == 0 && r.Method == "REPORT" {
		a.collectionReport(w, r, u, isCal, isVirtual, owner, slug)
		return
	}
	var c collection
	var rs []resource
	var err error
	if isVirtual {
		c, rs, err = a.store.virtual(ctx, a.store.db, u, slug)
	} else {
		c, err = a.store.collection(ctx, a.store.db, u, isCal, owner, slug)
	}
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			w.WriteHeader(404)
			return
		}
		writeInternal(w, err)
		return
	}
	if len(tail) == 1 {
		file := tail[0]
		ext := suffix(c)
		if !strings.HasSuffix(strings.ToLower(file), ext) || len(file) <= len(ext) {
			w.WriteHeader(404)
			return
		}
		name := file[:len(file)-len(ext)]
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(405)
			return
		}
		var item *resource
		if c.Virtual {
			for _, candidate := range rs {
				if candidate.Name == name {
					item = &candidate
					break
				}
			}
		} else {
			item, err = optionalResource(a.store.resource(ctx, a.store.db, c, name))
			if err != nil {
				writeInternal(w, err)
				return
			}
		}
		if item == nil {
			w.WriteHeader(404)
			return
		}
		media := "text/vcard; charset=utf-8"
		if c.Calendar {
			media = "text/calendar; charset=utf-8; component=vevent"
		}
		w.Header().Set("Content-Type", media)
		w.Header().Set("ETag", item.ETag)
		w.Header().Set("Content-Length", strconv.Itoa(len(item.Payload)))
		w.WriteHeader(200)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, item.Payload)
		}
		return
	}
	if r.Method != "PROPFIND" {
		w.WriteHeader(405)
		return
	}
	if !c.Virtual && r.Header.Get("Depth") != "0" {
		rs, err = a.store.resources(ctx, a.store.db, c)
		if err != nil {
			writeInternal(w, err)
			return
		}
	}
	responses := []string{collectionResponse(c, false)}
	if r.Header.Get("Depth") != "0" {
		for _, item := range rs {
			responses = append(responses, resourceResponse(c, item, false))
		}
	}
	multiStatus(w, responses, "")
}

func (a *server) collectionReport(w http.ResponseWriter, r *http.Request, u user, isCal, isVirtual bool, owner, slug string) {
	parsed, err := parseRequestXML(w, r)
	if err != nil {
		w.WriteHeader(400)
		return
	}
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		writeInternal(w, err)
		return
	}
	defer tx.Rollback()
	var c collection
	var items []resource
	if isVirtual {
		c, items, err = a.store.virtual(ctx, tx, u, slug)
	} else {
		c, err = a.store.collection(ctx, tx, u, isCal, owner, slug)
		if err == nil {
			items, err = a.store.resources(ctx, tx, c)
		}
	}
	if errors.Is(err, sql.ErrNoRows) {
		w.WriteHeader(404)
		return
	}
	if err != nil {
		writeInternal(w, err)
		return
	}
	a.report(w, r, tx, c, items, parsed)
}

func (a *server) report(w http.ResponseWriter, r *http.Request, tx *sql.Tx, c collection, items []resource, xml requestXML) {
	kind, data := "addressbook-multiget", "address-data"
	if c.Calendar {
		kind, data = "calendar-multiget", "calendar-data"
	}
	switch xml.root {
	case "sync-collection":
		a.syncReport(w, r, tx, c, items, xml.text["sync-token"], xml.presence[data])
	case kind:
		responses := make([]string, 0, len(xml.hrefs))
		byName := make(map[string]resource, len(items))
		for _, item := range items {
			byName[item.Name] = item
		}
		for _, path := range xml.hrefs {
			name := resourceFromHref(path, c)
			if item, ok := byName[name]; ok && name != "" {
				responses = append(responses, resourceResponse(c, item, true))
			} else {
				responses = append(responses, missingResponse(path))
			}
		}
		writeReport(w, tx, responses, "")
	default:
		responses := []string{}
		for _, item := range items {
			if c.Calendar && xml.presence["time-range"] && !overlaps(item, xml.from, xml.until) {
				continue
			}
			responses = append(responses, resourceResponse(c, item, xml.presence[data]))
		}
		writeReport(w, tx, responses, "")
	}
}

func resourceFromHref(raw string, c collection) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	name, ok := strings.CutPrefix(u.EscapedPath(), collectionPath(c))
	if !ok || strings.Contains(name, "/") || !strings.HasSuffix(name, suffix(c)) {
		return ""
	}
	decoded, err := url.PathUnescape(strings.TrimSuffix(name, suffix(c)))
	if err != nil {
		return ""
	}
	return decoded
}

func (a *server) syncReport(w http.ResponseWriter, r *http.Request, tx *sql.Tx, c collection, items []resource, requestToken string, wantsData bool) {
	ctx := r.Context()
	type member [2]string
	previous := []member{}
	if requestToken != "" {
		var stored string
		err := tx.QueryRowContext(ctx, "SELECT members_json FROM dav_sync_snapshots WHERE collection_id=? AND token=?", c.ID, requestToken).Scan(&stored)
		switch {
		case errors.Is(err, sql.ErrNoRows) && requestToken != c.SyncToken:
			sendXML(w, 403, `<D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>`)
			return
		case errors.Is(err, sql.ErrNoRows):
			for _, item := range items {
				previous = append(previous, member{eventPath(c, item), item.ETag})
			}
		case err != nil:
			writeInternal(w, err)
			return
		default:
			if err := json.Unmarshal([]byte(stored), &previous); err != nil {
				writeInternal(w, err)
				return
			}
		}
	}
	prev := make(map[string]string, len(previous))
	for _, old := range previous {
		prev[old[0]] = old[1]
	}
	responses := []string{}
	current := make([]member, 0, len(items))
	seen := make(map[string]bool, len(items))
	for _, item := range items {
		path := eventPath(c, item)
		current = append(current, member{path, item.ETag})
		seen[path] = true
		if prev[path] != item.ETag {
			responses = append(responses, resourceResponse(c, item, wantsData))
		}
	}
	for _, old := range previous {
		if !seen[old[0]] {
			responses = append(responses, missingResponse(old[0]))
		}
	}
	encoded, err := json.Marshal(current)
	if err != nil {
		writeInternal(w, err)
		return
	}
	if _, err := tx.ExecContext(ctx, "INSERT OR IGNORE INTO dav_sync_snapshots(collection_id,token,members_json) VALUES (?,?,?)", c.ID, c.SyncToken, string(encoded)); err != nil {
		writeInternal(w, err)
		return
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM dav_sync_snapshots WHERE collection_id=? AND id NOT IN
		(SELECT id FROM dav_sync_snapshots WHERE collection_id=? ORDER BY id DESC LIMIT 16)`, c.ID, c.ID); err != nil {
		writeInternal(w, err)
		return
	}
	writeReport(w, tx, responses, c.SyncToken)
}

func writeReport(w http.ResponseWriter, tx *sql.Tx, responses []string, token string) {
	if err := tx.Commit(); err != nil {
		writeInternal(w, err)
		return
	}
	multiStatus(w, responses, token)
}

func writeInternal(w http.ResponseWriter, err error) {
	log.Printf("Almanaque request: %v", err)
	w.WriteHeader(500)
}
