package agenda

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"

	"github.com/google/uuid"
)

type contactRecord struct {
	contactFields
	ID            string  `json:"id"`
	AddressBookID string  `json:"addressBookId"`
	DavName       *string `json:"davName,omitempty"`
	RawVCF        string  `json:"rawVcf"`
	ETag          string  `json:"etag"`
	CreatedAt     string  `json:"createdAt"`
	UpdatedAt     string  `json:"updatedAt"`
	owner         string
}

const contactRecordQuery = `SELECT c.id,c.addressbook_id,c.uid,c.dav_name,c.full_name,c.given_name,c.family_name,c.nickname,
	c.org,c.title,c.emails_json,c.phones_json,c.addresses_json,c.birthday,c.groups_json,c.note,c.photo_data_uri,
	c.raw_vcf,c.etag,c.created_at,c.updated_at,a.owner_id FROM contacts c JOIN addressbooks a ON a.id=c.addressbook_id`

func scanContactRecord(row scanner) (contactRecord, error) {
	var c contactRecord
	var emails, phones, addresses, groups string
	err := row.Scan(&c.ID, &c.AddressBookID, &c.UID, &c.DavName, &c.FullName, &c.GivenName, &c.FamilyName, &c.Nickname,
		&c.Org, &c.Title, &emails, &phones, &addresses, &c.Birthday, &groups, &c.Note, &c.Photo, &c.RawVCF, &c.ETag, &c.CreatedAt, &c.UpdatedAt, &c.owner)
	if err != nil {
		return c, err
	}
	err = errors.Join(json.Unmarshal([]byte(emails), &c.Emails), json.Unmarshal([]byte(phones), &c.Phones),
		json.Unmarshal([]byte(addresses), &c.Addresses), json.Unmarshal([]byte(groups), &c.Groups))
	return c, err
}

func contactsFor(ctx context.Context, db queryable, u user) ([]contactRecord, error) {
	return collect(ctx, db, scanContactRecord, contactRecordQuery+" WHERE a.owner_id=? ORDER BY c.full_name COLLATE NOCASE ASC", u.ID)
}

func matchContact(c contactRecord, probe, group string) bool {
	if group != "" && !slices.ContainsFunc(c.Groups, func(v string) bool { return strings.EqualFold(v, group) }) {
		return false
	}
	if probe == "" {
		return true
	}
	if strings.Contains(strings.ToLower(c.FullName), probe) || strings.Contains(strings.ToLower(c.Org), probe) {
		return true
	}
	contains := func(v propertyValue) bool { return strings.Contains(strings.ToLower(v.Value), probe) }
	return slices.ContainsFunc(c.Emails, contains) || slices.ContainsFunc(c.Phones, contains)
}

func (a *server) listContacts(w http.ResponseWriter, r *http.Request, u user) error {
	contacts, err := contactsFor(r.Context(), a.store.db, u)
	if err != nil {
		return err
	}
	probe, group := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q"))), strings.TrimSpace(r.URL.Query().Get("group"))
	result, groups := []contactRecord{}, []string{}
	for _, c := range contacts {
		for _, g := range c.Groups {
			if !slices.Contains(groups, g) {
				groups = append(groups, g)
			}
		}
		if matchContact(c, probe, group) {
			result = append(result, c)
		}
	}
	slices.Sort(groups)
	apiJSON(w, 200, map[string]any{"contacts": result, "groups": groups})
	return nil
}

func encodeContact(c contactFields, now string) string {
	date, _ := parseTime(now)
	lines := []string{"BEGIN:VCARD", "VERSION:4.0", "PRODID:-//Barreto Personal Suite//Agenda 0.1.0//PT-BR", "UID:" + c.UID,
		"FN:" + icsEscaper.Replace(c.FullName), "N:" + icsEscaper.Replace(c.FamilyName) + ";" + icsEscaper.Replace(c.GivenName) + ";;;"}
	for _, property := range []struct{ k, v string }{{"NICKNAME", c.Nickname}, {"ORG", c.Org}, {"TITLE", c.Title}} {
		if property.v != "" {
			lines = append(lines, property.k+":"+icsEscaper.Replace(property.v))
		}
	}
	writeFields := func(prop, typ string, items []propertyValue) {
		for _, field := range items {
			label := strings.ToLower(field.Type)
			if label == "" {
				label = typ
			}
			lines = append(lines, prop+";TYPE="+label+":"+icsEscaper.Replace(field.Value))
		}
	}
	writeFields("EMAIL", "home", c.Emails)
	writeFields("TEL", "cell", c.Phones)
	for _, address := range c.Addresses {
		label := strings.ToLower(address.Type)
		if label == "" {
			label = "home"
		}
		values := []string{"", "", address.Street, address.City, address.Region, address.PostalCode, address.Country}
		for i, value := range values {
			values[i] = icsEscaper.Replace(value)
		}
		lines = append(lines, "ADR;TYPE="+label+":"+strings.Join(values, ";"))
	}
	if c.Birthday != nil && *c.Birthday != "" {
		lines = append(lines, "BDAY:"+*c.Birthday)
	}
	if len(c.Groups) > 0 {
		groups := make([]string, len(c.Groups))
		for i, g := range c.Groups {
			groups[i] = icsEscaper.Replace(g)
		}
		lines = append(lines, "CATEGORIES:"+strings.Join(groups, ","))
	}
	if c.Note != "" {
		lines = append(lines, "NOTE:"+icsEscaper.Replace(c.Note))
	}
	if c.Photo != nil && *c.Photo != "" {
		lines = append(lines, "PHOTO:"+*c.Photo)
	}
	lines = append(lines, "REV:"+date.UTC().Format("20060102T150405Z"), "END:VCARD")
	for i, line := range lines {
		lines[i] = foldICS(line)
	}
	return strings.Join(lines, "\r\n") + "\r\n"
}

func defaultBook(ctx context.Context, tx *sql.Tx, u user) (string, error) {
	var id string
	err := tx.QueryRowContext(ctx, "SELECT id FROM addressbooks WHERE owner_id=? ORDER BY is_default DESC,created_at ASC LIMIT 1", u.ID).Scan(&id)
	if !errors.Is(err, sql.ErrNoRows) {
		return id, err
	}
	id = uuid.NewString()
	now, rev := timestamp(), revision()
	_, err = tx.ExecContext(ctx, `INSERT INTO addressbooks(id,owner_id,slug,name,ctag,sync_token,is_default,created_at,updated_at)
		VALUES(?,?,'contatos','Contatos',?,?,1,?,?)`, id, u.ID, rev, tokenFor(rev), now, now)
	return id, err
}

func saveContact(ctx context.Context, tx *sql.Tx, id string, c contactFields) (contactRecord, error) {
	if c.Emails == nil {
		c.Emails = []propertyValue{}
	}
	if c.Phones == nil {
		c.Phones = []propertyValue{}
	}
	if c.Addresses == nil {
		c.Addresses = []postalAddress{}
	}
	if c.Groups == nil {
		c.Groups = []string{}
	}
	now := timestamp()
	raw := encodeContact(c, now)
	if err := putContact(ctx, tx, id, "", raw, etag(c.UID, raw, now), now, c); err != nil {
		return contactRecord{}, err
	}
	if err := touchCollection(ctx, tx, collection{ID: id}); err != nil {
		return contactRecord{}, err
	}
	return scanContactRecord(tx.QueryRowContext(ctx, contactRecordQuery+" WHERE c.addressbook_id=? AND c.uid=?", id, c.UID))
}

func (a *server) createContact(w http.ResponseWriter, r *http.Request, u user) error {
	var fields contactFields
	if !readAPI(w, r, &fields) {
		return nil
	}
	fields.FullName = strings.TrimSpace(fields.FullName)
	if fields.FullName == "" {
		apiError(w, 400, "fullName_required")
		return nil
	}
	fields.UID = uuid.NewString() + "@agenda.suite"
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	id, err := defaultBook(ctx, tx, u)
	if err != nil {
		return err
	}
	c, err := saveContact(ctx, tx, id, fields)
	if err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	apiJSON(w, 201, map[string]any{"contact": c})
	return nil
}

func (a *server) changeContact(w http.ResponseWriter, r *http.Request, u user) error {
	var patch json.RawMessage
	if r.Method == http.MethodPatch && !readAPI(w, r, &patch) {
		return nil
	}
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	c, err := scanContactRecord(tx.QueryRowContext(ctx, contactRecordQuery+" WHERE c.id=?", r.PathValue("id")))
	if errors.Is(err, sql.ErrNoRows) {
		apiError(w, 404, "contact_not_found")
		return nil
	}
	if err != nil {
		return err
	}
	if c.owner != u.ID {
		apiError(w, 403, "forbidden")
		return nil
	}
	switch r.Method {
	case http.MethodPatch:
		updated := c.contactFields
		if len(patch) > 0 {
			if err := json.Unmarshal(patch, &updated); err != nil {
				apiError(w, 400, "invalid_json")
				return nil
			}
		}
		updated.UID = c.UID
		if updated.Emails == nil {
			updated.Emails = c.Emails
		}
		if updated.Phones == nil {
			updated.Phones = c.Phones
		}
		if updated.Addresses == nil {
			updated.Addresses = c.Addresses
		}
		if updated.Groups == nil {
			updated.Groups = c.Groups
		}
		c, err = saveContact(ctx, tx, c.AddressBookID, updated)
		if err != nil {
			return err
		}
	case http.MethodDelete:
		if _, err := tx.ExecContext(ctx, "DELETE FROM contacts WHERE id=?", c.ID); err != nil {
			return err
		}
		if err := touchCollection(ctx, tx, collection{ID: c.AddressBookID}); err != nil {
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		apiJSON(w, 200, map[string]bool{"ok": true})
		return nil
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	apiJSON(w, 200, map[string]any{"contact": c})
	return nil
}

func (a *server) exportContacts(w http.ResponseWriter, r *http.Request, u user) error {
	items, err := contactsFor(r.Context(), a.store.db, u)
	if err != nil {
		return err
	}
	var out strings.Builder
	for _, c := range items {
		out.WriteString(encodeContact(c.contactFields, c.UpdatedAt))
	}
	downloadText(w, "text/vcard; charset=utf-8", "agenda-"+u.Username+"-contacts.vcf", out.String())
	return nil
}

func (a *server) importContacts(w http.ResponseWriter, r *http.Request, u user) error {
	bytes, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8<<20))
	if err != nil {
		return err
	}
	cards := []string{}
	var current []string
	for _, line := range contentLines(string(bytes)) {
		if strings.EqualFold(strings.TrimSpace(line), "BEGIN:VCARD") {
			current = []string{"BEGIN:VCARD"}
			continue
		}
		if len(current) == 0 {
			continue
		}
		current = append(current, line)
		if strings.EqualFold(strings.TrimSpace(line), "END:VCARD") {
			cards = append(cards, strings.Join(current, "\r\n"))
			current = nil
		}
	}
	ctx := r.Context()
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	id, err := defaultBook(ctx, tx, u)
	if err != nil {
		return err
	}
	items := []contactRecord{}
	for _, raw := range cards {
		fields, err := parseContact(raw)
		if err != nil {
			continue
		}
		item, err := saveContact(ctx, tx, id, fields)
		if err != nil {
			return err
		}
		items = append(items, item)
	}
	if len(items) == 0 {
		apiError(w, 400, "no_vcards_found")
		return nil
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	apiJSON(w, 200, map[string]any{"importedCount": len(items), "contacts": items})
	return nil
}
