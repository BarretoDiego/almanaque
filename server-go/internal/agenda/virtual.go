package agenda

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"time"
	"unicode/utf8"
)

type virtualEvent struct {
	resource
	Summary, Description, Updated, Status string
	Alarm                                 *int
}

func ptr[T any](value T) *T { return &value }

func (s *store) virtual(ctx context.Context, db queryable, u user, slug string) (collection, []resource, error) {
	c := collection{ID: "virtual:" + u.ID + ":" + slug, OwnerID: u.ID, Owner: u.Username, Slug: slug, Calendar: true, Virtual: true}
	events := []resource{}
	var revisionID string
	switch slug {
	case "_birthdays":
		c.Name, c.Description, c.Color = "Aniversários", "Aniversários dos contatos", "#EC4899"
		revisionID = u.ID + ":birthdays"
		type birthday struct{ id, uid, name, date, etag, updated string }
		contacts, err := collect(ctx, db, func(row scanner) (birthday, error) {
			var b birthday
			err := row.Scan(&b.id, &b.uid, &b.name, &b.date, &b.etag, &b.updated)
			return b, err
		}, `SELECT c.id,c.uid,c.full_name,c.birthday,c.etag,c.updated_at FROM contacts c JOIN addressbooks a ON a.id=c.addressbook_id
			WHERE a.owner_id=? AND c.birthday IS NOT NULL ORDER BY c.full_name COLLATE NOCASE ASC`, u.ID)
		if err != nil {
			return c, nil, err
		}
		for _, b := range contacts {
			date := b.date
			knownYear := !strings.HasPrefix(date, "--")
			if !knownYear {
				date = "2000-" + strings.TrimPrefix(date, "--")
			}
			start, err := time.Parse(time.DateOnly, date)
			if err != nil {
				continue
			}
			uid := "birthday-" + b.uid + "@agenda.suite"
			desc := "Aniversário: " + start.Format("02/01")
			if knownYear {
				desc = "Nascimento: " + start.Format("02/01/2006")
			}
			item := resource{ID: "birthday-" + b.id, UID: uid, Name: uid, ETag: b.etag, Start: iso(start), End: iso(start.AddDate(0, 0, 1)),
				Timezone: "UTC", RRule: ptr("FREQ=YEARLY"), Exdates: []string{}, AllDay: true}
			item.Payload = virtualICS(virtualEvent{resource: item, Summary: "🎂 Aniversário de " + b.name, Description: desc,
				Updated: b.updated, Status: "CONFIRMED", Alarm: ptr(0)})
			events = append(events, item)
		}
	case "_caderno":
		c.Name, c.Description, c.Color = "Tarefas (Caderno)", "Tarefas com prazo vindas do Caderno", "#F59E0B"
		revisionID = u.ID + ":caderno"
		type task struct {
			id, external, title, notes, due, priority, source, updated string
			completed                                                  bool
		}
		tasks, err := collect(ctx, db, func(row scanner) (task, error) {
			var t task
			err := row.Scan(&t.id, &t.external, &t.title, &t.notes, &t.due, &t.priority, &t.source, &t.updated, &t.completed)
			return t, err
		}, `SELECT id,external_id,title,notes,due_at,priority,COALESCE(source_url,''),updated_at,completed
			FROM caderno_tasks_cache ORDER BY due_at ASC`)
		if err != nil {
			return c, nil, err
		}
		for _, t := range tasks {
			start, err := parseTime(t.due)
			if err != nil {
				continue
			}
			allDay := len(t.due) == 10
			duration := 30 * time.Minute
			if allDay {
				duration = 24 * time.Hour
			}
			uid := "caderno-task-" + t.external + "@agenda.suite"
			icon, status, alarm := "☑️", "CONFIRMED", ptr(30)
			if t.completed {
				icon, status, alarm = "✅", "CANCELLED", nil
			} else if t.priority == "high" {
				icon = "🔴"
			}
			desc := t.notes
			if t.source != "" {
				if desc != "" {
					desc += "\n"
				}
				desc += "Link: " + t.source
			}
			item := resource{ID: "caderno-" + t.id, UID: uid, Name: uid, ETag: `"caderno-` + t.updated + `"`, Start: iso(start), End: iso(start.Add(duration)),
				Timezone: "UTC", Exdates: []string{}, AllDay: allDay}
			item.Payload = virtualICS(virtualEvent{resource: item, Summary: icon + " [Caderno] " + t.title, Description: desc,
				Updated: t.updated, Status: status, Alarm: alarm})
			events = append(events, item)
		}
	}
	members := make([][2]string, 0, len(events))
	for _, item := range events {
		members = append(members, [2]string{item.UID, item.ETag})
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(members)
	digest := sha256.Sum256(bytes.TrimSuffix(buf.Bytes(), []byte("\n")))
	c.CTag = hex.EncodeToString(digest[:])
	c.SyncToken = "urn:agenda:sync:" + revisionID + ":" + c.CTag
	return c, events, nil
}

var icsEscaper = strings.NewReplacer("\\", "\\\\", "\r\n", "\\n", "\n", "\\n", ";", "\\;", ",", "\\,")

func virtualICS(e virtualEvent) string {
	alarms := []alarm{}
	if e.Alarm != nil {
		alarms = append(alarms, alarm{Action: "DISPLAY", Minutes: *e.Alarm, Description: e.Summary})
	}
	return encodeEvent(eventFields{UID: e.UID, Summary: e.Summary, Description: e.Description,
		Start: e.Start, End: e.End, Timezone: e.Timezone, Status: e.Status, AllDay: e.AllDay, RRule: e.RRule,
		Alarms: alarms}, "", e.Updated)
}

func foldICS(line string) string {
	if len(line) <= 75 {
		return line
	}
	var b strings.Builder
	column := 0
	for _, r := range line {
		width := utf8.RuneLen(r)
		if column+width > 75 {
			b.WriteString("\r\n ")
			column = 1
		}
		b.WriteRune(r)
		column += width
	}
	return b.String()
}
