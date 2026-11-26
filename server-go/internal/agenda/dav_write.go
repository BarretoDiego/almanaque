package agenda

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/google/uuid"
)

func etag(uid, raw, now string) string {
	sum := sha256.Sum256([]byte(uid + ":" + raw + ":" + now))
	return `"` + hex.EncodeToString(sum[:12]) + `"`
}

func conditions(r *http.Request, old *resource) bool {
	if matches := r.Header.Get("If-Match"); matches != "" {
		if old == nil {
			return false
		}
		ok := false
		for _, value := range strings.Split(matches, ",") {
			value = strings.TrimSpace(value)
			if value == "*" || value == old.ETag {
				ok = true
				break
			}
		}
		if !ok {
			return false
		}
	}
	if none := r.Header.Get("If-None-Match"); none != "" && old != nil {
		for _, value := range strings.Split(none, ",") {
			value = strings.TrimPrefix(strings.TrimSpace(value), "W/")
			if value == "*" || value == old.ETag {
				return false
			}
		}
	}
	return true
}

func (a *server) writeResource(w http.ResponseWriter, r *http.Request, u user, isCal bool, owner, slug, name string) {
	ctx := r.Context()
	var raw string
	var ev eventFields
	var contact contactFields
	var dataErr error
	if r.Method == http.MethodPut {
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8<<20))
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				w.WriteHeader(413)
			} else {
				w.WriteHeader(400)
			}
			return
		}
		raw = string(data)
		if isCal {
			ev, dataErr = parseEvent(raw)
			if dataErr == nil && !strings.Contains(raw, "BEGIN:VCALENDAR") {
				raw = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + strings.TrimRight(raw, "\r\n") + "\r\nEND:VCALENDAR\r\n"
			}
		} else {
			contact, dataErr = parseContact(raw)
		}
	}
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		writeInternal(w, err)
		return
	}
	defer tx.Rollback()
	c, err := a.store.collection(ctx, tx, u, isCal, owner, slug)
	if errors.Is(err, sql.ErrNoRows) {
		w.WriteHeader(404)
		return
	}
	if err != nil {
		writeInternal(w, err)
		return
	}
	if !c.writable() {
		w.WriteHeader(403)
		return
	}
	old, err := optionalResource(a.store.resource(ctx, tx, c, name))
	if err != nil {
		writeInternal(w, err)
		return
	}
	if r.Method == http.MethodDelete && old == nil {
		w.WriteHeader(404)
		return
	}
	if !conditions(r, old) {
		w.WriteHeader(412)
		return
	}
	if dataErr != nil {
		w.WriteHeader(400)
		if isCal {
			_, _ = io.WriteString(w, "Invalid iCalendar payload: no VEVENT found")
		} else {
			_, _ = io.WriteString(w, "Invalid vCard payload")
		}
		return
	}
	table, column := "contacts", "addressbook_id"
	if isCal {
		table, column = "events", "calendar_id"
	}
	if r.Method == http.MethodDelete {
		_, err = tx.ExecContext(ctx, "DELETE FROM "+table+" WHERE "+column+"=? AND uid=?", c.ID, old.UID)
		if err != nil {
			writeInternal(w, err)
			return
		}
		if err := touchCollection(ctx, tx, c); err != nil {
			writeInternal(w, err)
			return
		}
		if err := tx.Commit(); err != nil {
			writeInternal(w, err)
			return
		}
		w.WriteHeader(204)
		return
	}
	uid := contact.UID
	if isCal {
		uid = ev.UID
	}
	if old != nil && old.UID != uid {
		w.WriteHeader(403)
		return
	}
	if old == nil {
		var exists bool
		err := tx.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM "+table+" WHERE "+column+"=? AND uid=?)", c.ID, uid).Scan(&exists)
		if err != nil {
			writeInternal(w, err)
			return
		}
		if exists {
			w.WriteHeader(403)
			return
		}
	}
	now := timestamp()
	tag := etag(uid, raw, now)
	if old != nil && old.ETag == tag {
		// Avoid reusing a strong validator if the database is edited twice in
		// the same wall-clock millisecond.
		tag = etag(uid, raw, now+uuid.NewString())
	}
	if isCal {
		err = putEvent(ctx, tx, c.ID, name, raw, tag, now, ev)
	} else {
		err = putContact(ctx, tx, c.ID, name, raw, tag, now, contact)
	}
	if err != nil {
		writeInternal(w, err)
		return
	}
	if err := touchCollection(ctx, tx, c); err != nil {
		writeInternal(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		writeInternal(w, err)
		return
	}
	w.Header().Set("ETag", tag)
	if old == nil {
		w.WriteHeader(201)
	} else {
		w.WriteHeader(204)
	}
}

func nullableName(name string) any {
	if name == "" {
		return nil
	}
	return name
}

func jsonText(v any) string {
	data, _ := json.Marshal(v)
	return string(data)
}

func putEvent(ctx context.Context, tx *sql.Tx, id, name, raw, tag, now string, ev eventFields) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO events(id,calendar_id,uid,dav_name,summary,description,location,dtstart,dtend,all_day,
		timezone,rrule,exdates_json,alarms_json,attendees_json,organizer,status,raw_ics,etag,sequence,created_at,updated_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(calendar_id,uid) DO UPDATE SET summary=excluded.summary,description=excluded.description,
		location=excluded.location,dtstart=excluded.dtstart,dtend=excluded.dtend,all_day=excluded.all_day,
		timezone=excluded.timezone,rrule=excluded.rrule,exdates_json=excluded.exdates_json,alarms_json=excluded.alarms_json,
		attendees_json=excluded.attendees_json,organizer=excluded.organizer,status=excluded.status,raw_ics=excluded.raw_ics,
		etag=excluded.etag,sequence=excluded.sequence,updated_at=excluded.updated_at`,
		uuid.NewString(), id, ev.UID, nullableName(name), ev.Summary, ev.Description, ev.Location, ev.Start, ev.End, ev.AllDay, ev.Timezone, ev.RRule,
		jsonText(ev.Exdates), jsonText(ev.Alarms), jsonText(ev.Attendees), ev.Organizer, ev.Status, raw, tag, ev.Sequence, now, now)
	return err
}

func putContact(ctx context.Context, tx *sql.Tx, id, name, raw, tag, now string, c contactFields) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO contacts(id,addressbook_id,uid,dav_name,full_name,given_name,family_name,nickname,org,title,
		emails_json,phones_json,addresses_json,birthday,groups_json,note,photo_data_uri,raw_vcf,etag,created_at,updated_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(addressbook_id,uid) DO UPDATE SET full_name=excluded.full_name,given_name=excluded.given_name,
		family_name=excluded.family_name,nickname=excluded.nickname,org=excluded.org,title=excluded.title,
		emails_json=excluded.emails_json,phones_json=excluded.phones_json,addresses_json=excluded.addresses_json,
		birthday=excluded.birthday,groups_json=excluded.groups_json,note=excluded.note,photo_data_uri=excluded.photo_data_uri,
		raw_vcf=excluded.raw_vcf,etag=excluded.etag,updated_at=excluded.updated_at`,
		uuid.NewString(), id, c.UID, nullableName(name), c.FullName, c.GivenName, c.FamilyName, c.Nickname, c.Org, c.Title, jsonText(c.Emails),
		jsonText(c.Phones), jsonText(c.Addresses), c.Birthday, jsonText(c.Groups), c.Note, c.Photo, raw, tag, now, now)
	return err
}

func touchCollection(ctx context.Context, tx *sql.Tx, c collection) error {
	table := "addressbooks"
	if c.Calendar {
		table = "calendars"
	}
	rev := revision()
	_, err := tx.ExecContext(ctx, "UPDATE "+table+" SET ctag=?,sync_token=?,updated_at=? WHERE id=?",
		rev, tokenFor(rev), timestamp(), c.ID)
	return err
}

func (a *server) writeCalendar(w http.ResponseWriter, r *http.Request, u user, owner, slug string) {
	if (r.Method == "MKCALENDAR" || r.Method == "MKCOL") && owner != u.Username {
		w.WriteHeader(403)
		return
	}
	payload, err := parseRequestXML(w, r)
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
	if r.Method == "PROPPATCH" {
		c, err := a.store.collection(ctx, tx, u, true, owner, slug)
		if errors.Is(err, sql.ErrNoRows) {
			w.WriteHeader(404)
			return
		}
		if err != nil {
			writeInternal(w, err)
			return
		}
		if !c.writable() {
			w.WriteHeader(403)
			return
		}
		values := []any{}
		fields := []string{}
		for _, field := range []struct{ tag, column string }{{"displayname", "name"}, {"calendar-description", "description"}, {"calendar-color", "color"}} {
			if value, ok := payload.text[field.tag]; ok {
				fields = append(fields, field.column+"=?")
				values = append(values, value)
			}
		}
		if len(fields) > 0 {
			rev := revision()
			fields = append(fields, "ctag=?", "sync_token=?", "updated_at=?")
			values = append(values, rev, tokenFor(rev), timestamp(), c.ID)
			if _, err := tx.ExecContext(ctx, "UPDATE calendars SET "+strings.Join(fields, ",")+" WHERE id=?", values...); err != nil {
				writeInternal(w, err)
				return
			}
		}
		if err := tx.Commit(); err != nil {
			writeInternal(w, err)
			return
		}
		multiStatus(w, []string{propResponse(collectionPath(c), "")}, "")
		return
	}
	name, color, description := payload.text["displayname"], payload.text["calendar-color"], payload.text["calendar-description"]
	if name == "" {
		name = slug
	}
	if color == "" {
		color = "#2563EB"
	}
	rev, now := revision(), timestamp()
	result, err := tx.ExecContext(ctx, `INSERT INTO calendars(id,owner_id,slug,name,description,color,ctag,sync_token,created_at,updated_at)
		VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,slug) DO NOTHING`,
		uuid.NewString(), u.ID, slug, name, description, color, rev, tokenFor(rev), now, now)
	if err != nil {
		writeInternal(w, err)
		return
	}
	rows, err := result.RowsAffected()
	if err != nil {
		writeInternal(w, err)
		return
	}
	if rows == 0 {
		w.WriteHeader(405)
		return
	}
	if err := tx.Commit(); err != nil {
		writeInternal(w, err)
		return
	}
	w.WriteHeader(201)
}
