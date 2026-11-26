package agenda

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/google/uuid"
)

func calendarJSON(c collection, includePermission bool) map[string]any {
	out := map[string]any{"id": c.ID, "ownerId": c.OwnerID, "ownerUsername": c.Owner, "slug": c.Slug, "name": c.Name,
		"description": c.Description, "color": c.Color, "timezone": c.Timezone, "ctag": c.CTag, "syncToken": c.SyncToken,
		"isDefault": c.IsDefault, "createdAt": c.CreatedAt, "updatedAt": c.UpdatedAt}
	if includePermission {
		out["permission"] = c.Permission
	}
	return out
}

func calendarByID(ctx context.Context, db queryable, u user, id string) (collection, error) {
	c, err := scanCollection(true)(db.QueryRowContext(ctx, calendarSelect+" WHERE c.id=?", u.ID, u.ID, id))
	if err == nil && c.Permission == "" {
		err = sql.ErrNoRows
	}
	return c, err
}

func (a *server) listCalendars(w http.ResponseWriter, r *http.Request, u user) error {
	collections, err := a.store.collections(r.Context(), u, true)
	if err != nil {
		return err
	}
	public := make([]map[string]any, 0, len(collections))
	for _, c := range collections {
		public = append(public, calendarJSON(c, true))
	}
	virtual := []map[string]any{{"id": "virtual-birthdays", "name": "Aniversários", "color": "#EC4899", "readOnly": true}}
	if u.Role == "owner" {
		virtual = append(virtual, map[string]any{"id": "virtual-caderno", "name": "Tarefas (Caderno)", "color": "#F59E0B", "readOnly": true})
	}
	apiJSON(w, 200, map[string]any{"calendars": public, "virtualCalendars": virtual})
	return nil
}

func selected[T any](value *T, fallback T) T {
	if value != nil {
		return *value
	}
	return fallback
}

func (a *server) createCalendar(w http.ResponseWriter, r *http.Request, u user) error {
	var payload struct {
		Name                               string
		Description, Color, Timezone, Slug *string
	}
	if !readAPI(w, r, &payload) {
		return nil
	}
	name := strings.TrimSpace(payload.Name)
	if name == "" {
		apiError(w, 400, "name_required")
		return nil
	}
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	base := slugify(selected(payload.Slug, name), "calendario")
	id, now, rev := uuid.NewString(), timestamp(), revision()
	slug := base
	for n := 2; ; n++ {
		var exists bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM calendars WHERE owner_id=? AND slug=?)", u.ID, slug).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			break
		}
		slug = base + "-" + strconv.Itoa(n)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO calendars(id,owner_id,slug,name,description,color,timezone,ctag,sync_token,created_at,updated_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?)`, id, u.ID, slug, name, selected(payload.Description, ""), selected(payload.Color, "#2563EB"),
		selected(payload.Timezone, "America/Sao_Paulo"), rev, tokenFor(rev), now, now); err != nil {
		return err
	}
	c, err := calendarByID(ctx, tx, u, id)
	if err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	apiJSON(w, 201, map[string]any{"calendar": calendarJSON(c, false)})
	return nil
}

func (a *server) changeCalendar(w http.ResponseWriter, r *http.Request, u user) error {
	delete := r.Method == http.MethodDelete
	var payload struct{ Name, Description, Color, Timezone *string }
	if !delete && !readAPI(w, r, &payload) {
		return nil
	}
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	c, err := calendarByID(ctx, tx, u, r.PathValue("id"))
	if errors.Is(err, sql.ErrNoRows) {
		apiError(w, 404, "calendar_not_found")
		return nil
	}
	if err != nil {
		return err
	}
	if c.Permission != "owner" {
		apiError(w, 403, "owner_required")
		return nil
	}
	if delete {
		if _, err := tx.ExecContext(ctx, "DELETE FROM calendars WHERE id=?", c.ID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM dav_sync_snapshots WHERE collection_id=?", c.ID); err != nil {
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		apiJSON(w, 200, map[string]bool{"ok": true})
		return nil
	}
	c.Name = selected(payload.Name, c.Name)
	c.Description = selected(payload.Description, c.Description)
	c.Color = selected(payload.Color, c.Color)
	c.Timezone = selected(payload.Timezone, c.Timezone)
	c.UpdatedAt, c.CTag = timestamp(), revision()
	c.SyncToken = tokenFor(c.CTag)
	if _, err := tx.ExecContext(ctx, `UPDATE calendars SET name=?,description=?,color=?,timezone=?,ctag=?,sync_token=?,updated_at=? WHERE id=?`,
		c.Name, c.Description, c.Color, c.Timezone, c.CTag, c.SyncToken, c.UpdatedAt, c.ID); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	apiJSON(w, 200, map[string]any{"calendar": calendarJSON(c, false)})
	return nil
}

type calendarShare struct {
	ID          string `json:"id"`
	CalendarID  string `json:"calendarId"`
	UserID      string `json:"sharedWithUserId"`
	Username    string `json:"sharedWithUsername"`
	DisplayName string `json:"sharedWithDisplayName"`
	Permission  string `json:"permission"`
	CreatedAt   string `json:"createdAt"`
}

const shareQuery = `SELECT s.id,s.calendar_id,u.id,u.username,u.display_name,s.permission,s.created_at
	FROM calendar_shares s JOIN users u ON u.id=s.shared_with_user_id`

func scanShare(row scanner) (calendarShare, error) {
	var s calendarShare
	err := row.Scan(&s.ID, &s.CalendarID, &s.UserID, &s.Username, &s.DisplayName, &s.Permission, &s.CreatedAt)
	return s, err
}

func (a *server) calendarShares(w http.ResponseWriter, r *http.Request, u user) error {
	var payload struct{ Username, DisplayName, Permission string }
	if r.Method == http.MethodPost && !readAPI(w, r, &payload) {
		return nil
	}
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	c, err := calendarByID(ctx, tx, u, r.PathValue("id"))
	if errors.Is(err, sql.ErrNoRows) {
		if r.Method == http.MethodDelete {
			apiError(w, 403, "owner_required")
		} else {
			apiError(w, 404, "calendar_not_found")
		}
		return nil
	}
	if err != nil {
		return err
	}
	if c.Permission != "owner" {
		apiError(w, 403, "owner_required")
		return nil
	}
	switch r.Method {
	case http.MethodGet:
		shares, err := collect(ctx, tx, scanShare, shareQuery+" WHERE s.calendar_id=? ORDER BY s.created_at ASC", c.ID)
		if err != nil {
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		apiJSON(w, 200, map[string]any{"shares": shares})
	case http.MethodPost:
		username := strings.ToLower(strings.TrimSpace(payload.Username))
		if username == "" {
			apiError(w, 400, "username_required")
			return nil
		}
		target, err := scanUser(tx.QueryRowContext(ctx, usersQuery+" WHERE username=?", username))
		if errors.Is(err, sql.ErrNoRows) {
			display := strings.TrimSpace(payload.DisplayName)
			if display == "" {
				display = username
			}
			target, err = createUser(ctx, tx, username, display, "", "friend")
		}
		if err != nil {
			return err
		}
		if payload.Permission != "write" {
			payload.Permission = "read"
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO calendar_shares(id,calendar_id,shared_with_user_id,permission,created_at)
			VALUES(?,?,?,?,?) ON CONFLICT(calendar_id,shared_with_user_id) DO UPDATE SET permission=excluded.permission`,
			uuid.NewString(), c.ID, target.ID, payload.Permission, timestamp()); err != nil {
			return err
		}
		share, err := scanShare(tx.QueryRowContext(ctx, shareQuery+" WHERE s.calendar_id=? AND s.shared_with_user_id=?", c.ID, target.ID))
		if err != nil {
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		apiJSON(w, 201, map[string]any{"share": share, "user": target})
	case http.MethodDelete:
		err := tx.QueryRowContext(ctx, "DELETE FROM calendar_shares WHERE calendar_id=? AND id=? RETURNING id", c.ID, r.PathValue("share")).Scan(new(string))
		if errors.Is(err, sql.ErrNoRows) {
			apiJSON(w, 404, map[string]bool{"ok": false})
			return nil
		}
		if err != nil {
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		apiJSON(w, 200, map[string]bool{"ok": true})
	}
	return nil
}

func bundleICS(name string, components []string) string {
	return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Barreto Personal Suite//Agenda 0.1.0//PT-BR\r\nCALSCALE:GREGORIAN\r\n" +
		foldICS("X-WR-CALNAME:"+icsEscaper.Replace(name)) + "\r\n" + strings.Join(components, "") + "END:VCALENDAR\r\n"
}

func componentsICS(raw string) []string {
	components := []string{}
	lines := []string{}
	for _, line := range contentLines(raw) {
		if strings.EqualFold(strings.TrimSpace(line), "BEGIN:VEVENT") {
			lines = []string{"BEGIN:VEVENT"}
			continue
		}
		if len(lines) == 0 {
			continue
		}
		lines = append(lines, foldICS(line))
		if strings.EqualFold(strings.TrimSpace(line), "END:VEVENT") {
			components = append(components, strings.Join(lines, "\r\n")+"\r\n")
			lines = nil
		}
	}
	return components
}

func downloadText(w http.ResponseWriter, media, filename, content string) {
	w.Header().Set("Content-Type", media)
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", filename))
	w.Header().Set("Content-Length", strconv.Itoa(len(content)))
	w.WriteHeader(200)
	_, _ = io.WriteString(w, content)
}

func (a *server) exportCalendar(w http.ResponseWriter, r *http.Request, u user) error {
	ctx := r.Context()
	c, err := calendarByID(ctx, a.store.db, u, r.PathValue("id"))
	if errors.Is(err, sql.ErrNoRows) {
		apiError(w, 404, "calendar_not_found")
		return nil
	}
	if err != nil {
		return err
	}
	events, err := a.store.resources(ctx, a.store.db, c)
	if err != nil {
		return err
	}
	var components []string
	for _, event := range events {
		components = append(components, componentsICS(event.Payload)...)
	}
	downloadText(w, "text/calendar; charset=utf-8", c.Slug+".ics", bundleICS(c.Name, components))
	return nil
}
