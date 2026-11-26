package agenda

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

type eventRecord struct {
	eventFields
	ID, CalendarID, RawICS, ETag, CreatedAt, UpdatedAt string
	DavName                                            *string
}

const eventRecordQuery = `SELECT id,calendar_id,uid,dav_name,summary,description,location,dtstart,dtend,all_day,timezone,
	rrule,exdates_json,alarms_json,attendees_json,organizer,status,raw_ics,etag,sequence,created_at,updated_at FROM events`

func scanEventRecord(row scanner) (eventRecord, error) {
	var ev eventRecord
	var exdates, alarms, attendees string
	err := row.Scan(&ev.ID, &ev.CalendarID, &ev.UID, &ev.DavName, &ev.Summary, &ev.Description, &ev.Location, &ev.Start, &ev.End,
		&ev.AllDay, &ev.Timezone, &ev.RRule, &exdates, &alarms, &attendees, &ev.Organizer, &ev.Status, &ev.RawICS, &ev.ETag, &ev.Sequence,
		&ev.CreatedAt, &ev.UpdatedAt)
	if err != nil {
		return ev, err
	}
	listErr := decodeEventLists(&ev, exdates, alarms, attendees)
	return ev, listErr
}

func decodeEventLists(ev *eventRecord, exdates, alarms, attendees string) error {
	return errors.Join(json.Unmarshal([]byte(exdates), &ev.Exdates), json.Unmarshal([]byte(alarms), &ev.Alarms),
		json.Unmarshal([]byte(attendees), &ev.Attendees))
}

const eventOccurrenceQuery = `SELECT id,calendar_id,uid,summary,description,location,dtstart,dtend,all_day,timezone,
	rrule,exdates_json,alarms_json,attendees_json,organizer,status FROM events`

func scanOccurrenceEvent(row scanner) (eventRecord, error) {
	var ev eventRecord
	var exdates, alarms, attendees string
	if err := row.Scan(&ev.ID, &ev.CalendarID, &ev.UID, &ev.Summary, &ev.Description, &ev.Location, &ev.Start, &ev.End,
		&ev.AllDay, &ev.Timezone, &ev.RRule, &exdates, &alarms, &attendees, &ev.Organizer, &ev.Status); err != nil {
		return ev, err
	}
	listErr := decodeEventLists(&ev, exdates, alarms, attendees)
	return ev, listErr
}

func eventJSON(e eventRecord) map[string]any {
	out := map[string]any{"id": e.ID, "calendarId": e.CalendarID, "uid": e.UID, "summary": e.Summary, "description": e.Description,
		"location": e.Location, "dtstart": e.Start, "dtend": e.End, "allDay": e.AllDay, "timezone": e.Timezone, "rrule": e.RRule,
		"exdates": e.Exdates, "alarms": e.Alarms, "attendees": e.Attendees, "organizer": e.Organizer, "status": e.Status,
		"rawIcs": e.RawICS, "etag": e.ETag, "sequence": e.Sequence, "createdAt": e.CreatedAt, "updatedAt": e.UpdatedAt}
	if e.DavName != nil {
		out["davName"] = e.DavName
	}
	return out
}

func (e eventRecord) resource() resource {
	return resource{UID: e.UID, Start: e.Start, End: e.End, Timezone: e.Timezone, RRule: e.RRule, Exdates: e.Exdates, AllDay: e.AllDay}
}

type occurrence struct {
	EventID       string     `json:"eventId"`
	CalendarID    string     `json:"calendarId"`
	CalendarName  string     `json:"calendarName"`
	CalendarColor string     `json:"calendarColor"`
	UID           string     `json:"uid"`
	OccurrenceID  string     `json:"occurrenceId"`
	Summary       string     `json:"summary"`
	Description   string     `json:"description"`
	Location      string     `json:"location"`
	Start         string     `json:"start"`
	End           string     `json:"end"`
	AllDay        bool       `json:"allDay"`
	Timezone      string     `json:"timezone"`
	RRule         *string    `json:"rrule"`
	Alarms        []alarm    `json:"alarms"`
	Attendees     []attendee `json:"attendees"`
	Organizer     *string    `json:"organizer"`
	Status        string     `json:"status"`
	Source        string     `json:"source"`
	ReadOnly      bool       `json:"readOnly"`
}

func (a *server) listEvents(w http.ResponseWriter, r *http.Request, u user) error {
	ctx := r.Context()
	q := r.URL.Query()
	from, to := q.Get("from"), q.Get("to")
	now := time.Now()
	if from == "" {
		from = iso(now.AddDate(0, 0, -30))
	}
	if to == "" {
		to = iso(now.AddDate(0, 0, 60))
	}
	start, e1 := parseTime(from)
	end, e2 := parseTime(to)
	if e1 != nil || e2 != nil {
		apiError(w, 400, "invalid_event_range")
		return nil
	}
	calendars, err := a.store.collections(ctx, u, true)
	if err != nil {
		return err
	}
	filter := q.Get("calendarId")
	results := []occurrence{}
	appendEvent := func(e eventRecord, c collection, source string, readOnly bool) {
		for _, slot := range expand(e.resource(), start, end, 500) {
			when := iso(slot.start)
			results = append(results, occurrence{EventID: e.ID, CalendarID: e.CalendarID, CalendarName: c.Name,
				CalendarColor: c.Color, UID: e.UID, OccurrenceID: e.UID + "::" + when, Summary: e.Summary,
				Description: e.Description, Location: e.Location, Start: when, End: iso(slot.end), AllDay: e.AllDay,
				Timezone: e.Timezone, RRule: e.RRule, Alarms: e.Alarms, Attendees: e.Attendees, Organizer: e.Organizer,
				Status: e.Status, Source: source, ReadOnly: readOnly})
		}
	}
	for _, c := range calendars {
		if filter != "" && filter != c.ID {
			continue
		}
		events, err := collect(ctx, a.store.db, scanOccurrenceEvent, eventOccurrenceQuery+" WHERE calendar_id=? ORDER BY dtstart ASC", c.ID)
		if err != nil {
			return err
		}
		for _, ev := range events {
			appendEvent(ev, c, "event", !c.writable())
		}
	}
	for _, v := range []struct{ slug, id, source, query string }{
		{"_birthdays", "virtual-birthdays", "birthday", "includeBirthdays"}, {"_caderno", "virtual-caderno", "caderno", "includeTasks"},
	} {
		if (v.slug == "_caderno" && u.Role != "owner") || q.Get(v.query) == "0" || (filter != "" && filter != v.id) {
			continue
		}
		c, events, err := a.store.virtual(ctx, a.store.db, u, v.slug)
		if err != nil {
			return err
		}
		for _, res := range events {
			ev, err := parseEvent(res.Payload)
			if err != nil {
				return err
			}
			id := res.ID
			if id == "" {
				id = res.UID
			}
			if v.source == "caderno" {
				ev.Location = "Caderno"
			}
			appendEvent(eventRecord{ID: id, CalendarID: v.id, eventFields: ev}, c, v.source, true)
		}
	}
	slices.SortStableFunc(results, func(a, b occurrence) int { return strings.Compare(a.Start, b.Start) })
	apiJSON(w, 200, map[string]any{"from": from, "to": to, "occurrences": results})
	return nil
}

type eventPatch struct {
	CalendarID, UID                                                  string
	Summary, Description, Location, DTStart, DTEnd, Timezone, Status *string
	AllDay                                                           *bool
	RRule                                                            json.RawMessage
	Exdates                                                          []string
	Alarms                                                           []alarm
	Attendees                                                        []attendee
}

func applyEventPatch(event *eventFields, p eventPatch) error {
	event.Summary = selected(p.Summary, event.Summary)
	event.Description = selected(p.Description, event.Description)
	event.Location = selected(p.Location, event.Location)
	event.Timezone = selected(p.Timezone, event.Timezone)
	event.Status = selected(p.Status, event.Status)
	event.AllDay = selected(p.AllDay, event.AllDay)
	for _, item := range []struct {
		input  *string
		target *string
	}{{p.DTStart, &event.Start}, {p.DTEnd, &event.End}} {
		if item.input == nil || *item.input == "" {
			continue
		}
		value, err := parseTime(*item.input)
		if err != nil {
			return err
		}
		*item.target = iso(value)
	}
	if p.RRule != nil {
		if err := json.Unmarshal(p.RRule, &event.RRule); err != nil {
			return err
		}
	}
	if p.Exdates != nil {
		event.Exdates = p.Exdates
	}
	if p.Alarms != nil {
		event.Alarms = p.Alarms
	}
	if p.Attendees != nil {
		event.Attendees = p.Attendees
	}
	return nil
}

func encodeEvent(e eventFields, method, now string) string {
	stamp, _ := parseTime(now)
	lines := []string{"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Barreto Personal Suite//Agenda 0.1.0//PT-BR", "CALSCALE:GREGORIAN"}
	if method != "" {
		lines = append(lines, "METHOD:"+method)
	}
	lines = append(lines, "BEGIN:VEVENT", "UID:"+e.UID, "DTSTAMP:"+stamp.UTC().Format("20060102T150405Z"))
	for _, field := range []struct{ key, val string }{{"DTSTART", e.Start}, {"DTEND", e.End}} {
		t, _ := parseTime(field.val)
		name, when := field.key, t.UTC().Format("20060102T150405Z")
		if e.AllDay {
			name += ";VALUE=DATE"
			when = t.UTC().Format("20060102")
		} else if e.Timezone != "" && e.Timezone != "UTC" {
			if zone, err := time.LoadLocation(e.Timezone); err == nil {
				name += ";TZID=" + e.Timezone
				when = t.In(zone).Format("20060102T150405")
			}
		}
		lines = append(lines, name+":"+when)
	}
	lines = append(lines, "SUMMARY:"+icsEscaper.Replace(e.Summary))
	if e.Description != "" {
		lines = append(lines, "DESCRIPTION:"+icsEscaper.Replace(e.Description))
	}
	if e.Location != "" {
		lines = append(lines, "LOCATION:"+icsEscaper.Replace(e.Location))
	}
	if e.RRule != nil && *e.RRule != "" {
		lines = append(lines, "RRULE:"+*e.RRule)
	}
	if len(e.Exdates) > 0 {
		formatted := []string{}
		for _, raw := range e.Exdates {
			t, err := parseTime(raw)
			if err != nil {
				continue
			}
			if e.AllDay {
				formatted = append(formatted, t.UTC().Format("20060102"))
			} else {
				formatted = append(formatted, t.UTC().Format("20060102T150405Z"))
			}
		}
		key := "EXDATE:"
		if e.AllDay {
			key = "EXDATE;VALUE=DATE:"
		}
		if len(formatted) > 0 {
			lines = append(lines, key+strings.Join(formatted, ","))
		}
	}
	if e.Organizer != nil && *e.Organizer != "" {
		lines = append(lines, "ORGANIZER:mailto:"+*e.Organizer)
	}
	for _, a := range e.Attendees {
		p := "ATTENDEE"
		if a.Name != "" {
			p += `;CN="` + strings.ReplaceAll(a.Name, `"`, "") + `"`
		}
		if a.Role != "" {
			p += ";ROLE=" + a.Role
		}
		if a.Partstat != "" {
			p += ";PARTSTAT=" + a.Partstat
		}
		lines = append(lines, p+":mailto:"+a.Email)
	}
	lines = append(lines, "STATUS:"+e.Status, "SEQUENCE:"+strconv.Itoa(e.Sequence))
	for _, a := range e.Alarms {
		desc := a.Description
		if desc == "" {
			desc = e.Summary
		}
		action := a.Action
		if action == "" {
			action = "DISPLAY"
		}
		lines = append(lines, "BEGIN:VALARM", "ACTION:"+action, "TRIGGER:"+triggerMinutes(a.Minutes),
			"DESCRIPTION:"+icsEscaper.Replace(desc), "END:VALARM")
	}
	lines = append(lines, "END:VEVENT", "END:VCALENDAR")
	for i, line := range lines {
		lines[i] = foldICS(line)
	}
	return strings.Join(lines, "\r\n") + "\r\n"
}

func triggerMinutes(minutes int) string {
	switch {
	case minutes <= 0:
		return "PT0M"
	case minutes%1440 == 0:
		return "-P" + strconv.Itoa(minutes/1440) + "D"
	case minutes%60 == 0:
		return "-PT" + strconv.Itoa(minutes/60) + "H"
	default:
		return "-PT" + strconv.Itoa(minutes) + "M"
	}
}

func saveEvent(ctx context.Context, tx *sql.Tx, c collection, fields eventFields, raw string) (eventRecord, error) {
	now := timestamp()
	if raw == "" {
		raw = encodeEvent(fields, "", now)
	}
	if err := putEvent(ctx, tx, c.ID, "", raw, etag(fields.UID, raw, now), now, fields); err != nil {
		return eventRecord{}, err
	}
	if err := touchCollection(ctx, tx, c); err != nil {
		return eventRecord{}, err
	}
	return scanEventRecord(tx.QueryRowContext(ctx, eventRecordQuery+" WHERE calendar_id=? AND uid=?", c.ID, fields.UID))
}

func requireWritableCalendar(w http.ResponseWriter, c collection, err error) bool {
	if errors.Is(err, sql.ErrNoRows) {
		apiError(w, 404, "calendar_not_found")
		return false
	}
	if err != nil {
		writeInternal(w, err)
		return false
	}
	if !c.writable() {
		apiError(w, 403, "read_only_calendar")
		return false
	}
	return true
}

func (a *server) createEvent(w http.ResponseWriter, r *http.Request, u user) error {
	var patch eventPatch
	if !readAPI(w, r, &patch) {
		return nil
	}
	if patch.CalendarID == "" || strings.TrimSpace(selected(patch.Summary, "")) == "" || selected(patch.DTStart, "") == "" || selected(patch.DTEnd, "") == "" {
		apiError(w, 400, "calendarId_summary_dtstart_dtend_required")
		return nil
	}
	fields := eventFields{UID: patch.UID, Timezone: "America/Sao_Paulo", Status: "CONFIRMED", Organizer: &u.Email,
		Exdates: []string{}, Alarms: []alarm{}, Attendees: []attendee{}}
	if err := applyEventPatch(&fields, patch); err != nil {
		apiError(w, 400, "invalid_event")
		return nil
	}
	fields.Summary = strings.TrimSpace(fields.Summary)
	if fields.RRule != nil {
		rule := strings.TrimSpace(*fields.RRule)
		if rule == "" {
			fields.RRule = nil
		} else {
			fields.RRule = &rule
		}
	}
	if fields.UID == "" {
		fields.UID = uuid.NewString() + "@agenda.suite"
	}
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	c, err := calendarByID(ctx, tx, u, patch.CalendarID)
	if !requireWritableCalendar(w, c, err) {
		return nil
	}
	err = tx.QueryRowContext(ctx, "SELECT sequence+1 FROM events WHERE calendar_id=? AND uid=?", c.ID, fields.UID).Scan(&fields.Sequence)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	ev, err := saveEvent(ctx, tx, c, fields, "")
	if err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	apiJSON(w, 201, map[string]any{"event": eventJSON(ev)})
	return nil
}

func (a *server) changeEvent(w http.ResponseWriter, r *http.Request, u user) error {
	var patch eventPatch
	if r.Method == http.MethodPatch && !readAPI(w, r, &patch) {
		return nil
	}
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	ev, err := scanEventRecord(tx.QueryRowContext(ctx, eventRecordQuery+" WHERE id=?", r.PathValue("id")))
	if errors.Is(err, sql.ErrNoRows) {
		apiError(w, 404, "event_not_found")
		return nil
	}
	if err != nil {
		return err
	}
	c, err := calendarByID(ctx, tx, u, ev.CalendarID)
	if errors.Is(err, sql.ErrNoRows) {
		apiError(w, 403, "forbidden")
		return nil
	}
	if err != nil {
		return err
	}
	if r.Method == http.MethodGet {
		if err := tx.Commit(); err != nil {
			return err
		}
		apiJSON(w, 200, map[string]any{"event": eventJSON(ev)})
		return nil
	}
	if !c.writable() {
		apiError(w, 403, "read_only_calendar")
		return nil
	}
	if r.Method == http.MethodDelete {
		if _, err := tx.ExecContext(ctx, "DELETE FROM events WHERE id=?", ev.ID); err != nil {
			return err
		}
		if err := touchCollection(ctx, tx, c); err != nil {
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		apiJSON(w, 200, map[string]bool{"ok": true})
		return nil
	}
	if err := applyEventPatch(&ev.eventFields, patch); err != nil {
		apiError(w, 400, "invalid_event")
		return nil
	}
	ev.Sequence++
	ev, err = saveEvent(ctx, tx, c, ev.eventFields, "")
	if err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	apiJSON(w, 200, map[string]any{"event": eventJSON(ev)})
	return nil
}

func (a *server) invite(w http.ResponseWriter, r *http.Request, u user) error {
	ctx := r.Context()
	event, err := scanEventRecord(a.store.db.QueryRowContext(ctx, eventRecordQuery+" WHERE id=?", r.PathValue("id")))
	if err == nil {
		_, err = calendarByID(ctx, a.store.db, u, event.CalendarID)
	}
	if errors.Is(err, sql.ErrNoRows) {
		apiError(w, 404, "event_not_found")
		return nil
	}
	if err != nil {
		return err
	}
	method := "REQUEST"
	if strings.EqualFold(r.URL.Query().Get("method"), "CANCEL") {
		method = "CANCEL"
	}
	downloadText(w, "text/calendar; charset=utf-8; method="+method, "invite-"+event.UID+".ics",
		encodeEvent(event.eventFields, method, timestamp()))
	return nil
}

func (a *server) importCalendar(w http.ResponseWriter, r *http.Request, u user) error {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8<<20))
	if err != nil {
		return err
	}
	components := componentsICS(string(raw))
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	c, err := calendarByID(ctx, tx, u, r.PathValue("id"))
	if !requireWritableCalendar(w, c, err) {
		return nil
	}
	events := []map[string]any{}
	for _, raw := range components {
		fields, err := parseEvent(raw)
		if err != nil {
			continue
		}
		ev, err := saveEvent(ctx, tx, c, fields, "")
		if err != nil {
			return err
		}
		events = append(events, eventJSON(ev))
	}
	if len(events) == 0 {
		apiError(w, 400, "no_events_in_ics")
		return nil
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	apiJSON(w, 200, map[string]any{"importedCount": len(events), "events": events})
	return nil
}
