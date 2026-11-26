package agenda

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/google/uuid"
)

func seedDemo(ctx context.Context, s *store) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	u, err := ownerUser(ctx, tx)
	if err != nil {
		return err
	}
	var personal string
	err = tx.QueryRowContext(ctx, "SELECT id FROM calendars WHERE owner_id=? ORDER BY is_default DESC,created_at ASC LIMIT 1", u.ID).Scan(&personal)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	var populated bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM events WHERE calendar_id=?)", personal).Scan(&populated); err != nil {
		return err
	}
	if populated {
		return nil
	}
	ids := map[string]string{"pessoal": personal}
	for _, fixture := range []struct{ slug, name, desc, color string }{
		{"trabalho", "Trabalho", "Reuniões, entregas e sprints", "#10B981"},
		{"familia", "Família (Compartilhado)", "Agenda compartilhada com família pela Tailscale", "#8B5CF6"},
	} {
		rev, now := revision(), timestamp()
		_, err := tx.ExecContext(ctx, `INSERT INTO calendars(id,owner_id,slug,name,description,color,ctag,sync_token,created_at,updated_at)
			VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,slug) DO NOTHING`,
			uuid.NewString(), u.ID, fixture.slug, fixture.name, fixture.desc, fixture.color, rev, tokenFor(rev), now, now)
		if err != nil {
			return err
		}
		var id string
		if err := tx.QueryRowContext(ctx, "SELECT id FROM calendars WHERE owner_id=? AND slug=?", u.ID, fixture.slug).Scan(&id); err != nil {
			return err
		}
		ids[fixture.slug] = id
	}
	today := time.Now().UTC().Format(time.DateOnly)
	for _, fixture := range []struct {
		cal, uid, name, desc, location, start, end, rule string
		mins                                             int
	}{
		{"trabalho", "demo-standup", "Daily da Engenharia", "Alinhamento rápido de prioridades do dia.", "Sala Jitsi Homelab",
			"T12:30:00.000Z", "T12:50:00.000Z", "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", 10},
		{"pessoal", "demo-academia", "Treino de Corrida", "5km ritmo leve no parque.", "Parque da Cidade",
			"T21:00:00.000Z", "T22:00:00.000Z", "FREQ=WEEKLY;BYDAY=MO,WE,FR", 30},
		{"familia", "demo-almoco", "Almoço de Domingo em Família", "Levar sobremesa.", "Casa dos Pais",
			"T15:00:00.000Z", "T18:00:00.000Z", "FREQ=WEEKLY;BYDAY=SU", 60},
	} {
		ev := eventFields{UID: fixture.uid + "@agenda.suite", Summary: fixture.name, Description: fixture.desc, Location: fixture.location,
			Start: today + fixture.start, End: today + fixture.end, Timezone: "America/Sao_Paulo", RRule: ptr(fixture.rule), Organizer: &u.Email,
			Status: "CONFIRMED", Exdates: []string{}, Alarms: []alarm{{Action: "DISPLAY", Minutes: fixture.mins}}, Attendees: []attendee{}}
		if fixture.uid == "demo-standup" {
			ev.Attendees = append(ev.Attendees, attendee{Email: "equipe@example.org", Name: "Equipe Dev", Partstat: "ACCEPTED"})
		}
		if _, err := saveEvent(ctx, tx, collection{ID: ids[fixture.cal], Calendar: true}, ev, ""); err != nil {
			return err
		}
	}
	book, err := defaultBook(ctx, tx, u)
	if err != nil {
		return err
	}
	var contacts bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM contacts WHERE addressbook_id=?)", book).Scan(&contacts); err != nil {
		return err
	}
	if !contacts {
		for _, c := range []contactFields{
			{UID: "demo-ana@agenda.suite", FullName: "Ana Clara Souza", GivenName: "Ana Clara", FamilyName: "Souza", Org: "Estúdio Horizonte",
				Title: "Designer de Produto", Emails: []propertyValue{{Type: "work", Value: "ana.souza@example.org"}},
				Phones: []propertyValue{{Type: "cell", Value: "+55 11 99999-1001"}}, Addresses: []postalAddress{{Type: "home", City: "São Paulo", Region: "SP", Country: "Brasil"}},
				Birthday: ptr("1993" + today[4:]), Groups: []string{"Família", "Favoritos"}, Note: "Contato de demonstração (aniversário hoje!)."},
			{UID: "demo-bruno@agenda.suite", FullName: "Bruno Mendes", GivenName: "Bruno", FamilyName: "Mendes", Org: "Homelab Guild",
				Title: "SRE", Emails: []propertyValue{{Type: "home", Value: "bruno.mendes@example.org"}},
				Phones: []propertyValue{{Type: "cell", Value: "+55 21 98888-2002"}}, Addresses: []postalAddress{{Type: "work", City: "Rio de Janeiro", Region: "RJ", Country: "Brasil"}},
				Birthday: ptr("1990-07-18"), Groups: []string{"Amigos", "Trabalho"}, Note: "Compartilha agendas via Tailscale."},
		} {
			if _, err := saveContact(ctx, tx, book, c); err != nil {
				return err
			}
		}
	}
	var tasks bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM caderno_tasks_cache)").Scan(&tasks); err != nil {
		return err
	}
	if !tasks {
		for _, task := range []cadernoTask{
			{ExternalID: "caderno-demo-1", Title: "Revisar backup ZFS do Homelab", Notes: "Verificar snapshots semanais e espaço livre.",
				DueAt: today + "T20:00:00.000Z", Priority: "high"},
			{ExternalID: "caderno-demo-2", Title: "Renovar certificado LAN da suite", Notes: "Atualizar fingerprint SHA-256 se necessário.",
				DueAt: today, Priority: "normal"},
		} {
			if _, err := saveTask(ctx, tx, task); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}
