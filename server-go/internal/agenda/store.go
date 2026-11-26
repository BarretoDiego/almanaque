package agenda

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	_ "modernc.org/sqlite"
)

//go:embed schema.sql
var schema string

type store struct {
	db       *sql.DB
	snapshot deviceSnapshot
}

type queryable interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type scanner interface{ Scan(...any) error }

func collect[T any](ctx context.Context, db queryable, f func(scanner) (T, error), query string, args ...any) ([]T, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []T{}
	for rows.Next() {
		item, err := f(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func openStore(ctx context.Context, config Config) (*store, error) {
	path, err := filepath.Abs(config.DataDir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(path, 0o700); err != nil {
		return nil, err
	}
	dsn := url.URL{Scheme: "file", Path: filepath.Join(path, "agenda.db"), RawQuery: url.Values{
		"_pragma": {"busy_timeout(5000)", "foreign_keys(1)"}, "_txlock": {"immediate"},
	}.Encode()}
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(8)
	if err := migrate(ctx, db, config); err != nil {
		db.Close()
		return nil, fmt.Errorf("open agenda.db: %w", err)
	}
	s := &store{db: db, snapshot: deviceSnapshot{dir: path}}
	if err := s.syncDevices(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func migrate(ctx context.Context, db *sql.DB, config Config) error {
	if _, err := db.ExecContext(ctx, "PRAGMA journal_mode=WAL"); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, schema); err != nil {
		return err
	}
	for _, table := range []string{"events", "contacts"} {
		var present bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?) WHERE name='dav_name')", table).Scan(&present); err != nil {
			return err
		}
		if !present {
			if _, err := tx.ExecContext(ctx, "ALTER TABLE "+table+" ADD COLUMN dav_name TEXT"); err != nil {
				return err
			}
		}
	}
	if _, err := tx.ExecContext(ctx, `CREATE UNIQUE INDEX IF NOT EXISTS idx_event_dav_name ON events(calendar_id,COALESCE(dav_name,uid));
		CREATE UNIQUE INDEX IF NOT EXISTS idx_contact_dav_name ON contacts(addressbook_id,COALESCE(dav_name,uid));`); err != nil {
		return err
	}
	var ownerExists bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM users WHERE role='owner')").Scan(&ownerExists); err != nil {
		return err
	}
	if !ownerExists {
		id := uuid.NewString()
		now := timestamp()
		if _, err := tx.ExecContext(ctx, `INSERT INTO users(id,username,display_name,email,role,created_at)
			VALUES(?,?,?,?,'owner',?)`, id, config.OwnerUsername, config.OwnerName, config.OwnerEmail, now); err != nil {
			return err
		}
		rev := revision()
		if _, err := tx.ExecContext(ctx, `INSERT INTO calendars(id,owner_id,slug,name,description,color,ctag,sync_token,is_default,created_at,updated_at)
			VALUES(?,?,'pessoal','Pessoal','Calendário pessoal principal','#2563EB',?,?,1,?,?)`, uuid.NewString(), id, rev, tokenFor(rev), now, now); err != nil {
			return err
		}
		rev = revision()
		if _, err := tx.ExecContext(ctx, `INSERT INTO addressbooks(id,owner_id,slug,name,description,ctag,sync_token,is_default,created_at,updated_at)
			VALUES(?,?,'contatos','Contatos','Agenda principal de contatos',?,?,1,?,?)`, uuid.NewString(), id, rev, tokenFor(rev), now, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func timestamp() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

func revision() string { return fmt.Sprintf("%d-%s", time.Now().UnixMilli(), uuid.NewString()[:8]) }

func tokenFor(rev string) string { return "https://agenda.suite/sync/" + rev }

type user struct {
	ID          string   `json:"id"`
	Username    string   `json:"username"`
	DisplayName string   `json:"displayName"`
	Email       string   `json:"email"`
	Role        string   `json:"role"`
	CreatedAt   string   `json:"createdAt"`
	Scopes      []string `json:"-"`
	DeviceID    *string  `json:"-"`
}

func (s *store) authenticate(ctx context.Context, bearer, username, password string) (user, error) {
	var u user
	if bearer != "" {
		digest := sha256.Sum256([]byte(bearer))
		tokenHash := hex.EncodeToString(digest[:])
		var deviceID, storedHash string
		err := s.db.QueryRowContext(ctx, `SELECT u.id,u.username,u.display_name,u.email,u.role,u.created_at,d.id,d.token_hash
			FROM users u JOIN devices d ON d.user_id=u.id WHERE d.token_hash=? AND d.revoked_at IS NULL`, tokenHash).
			Scan(&u.ID, &u.Username, &u.DisplayName, &u.Email, &u.Role, &u.CreatedAt, &deviceID, &storedHash)
		if err != nil {
			return u, err
		}
		if subtle.ConstantTimeCompare([]byte(storedHash), []byte(tokenHash)) != 1 {
			return u, sql.ErrNoRows
		}
		err = s.db.QueryRowContext(ctx, "UPDATE devices SET last_seen_at=? WHERE id=? AND revoked_at IS NULL RETURNING id",
			timestamp(), deviceID).Scan(&deviceID)
		u.DeviceID = &deviceID
		return u, err
	}

	if username == "" {
		return u, sql.ErrNoRows
	}
	type candidate struct {
		user
		id, hash, scopes string
	}
	passwords, err := collect(ctx, s.db, func(row scanner) (candidate, error) {
		var p candidate
		err := row.Scan(&p.ID, &p.Username, &p.DisplayName, &p.Email, &p.Role, &p.CreatedAt, &p.id, &p.hash, &p.scopes)
		return p, err
	}, `SELECT u.id,u.username,u.display_name,u.email,u.role,u.created_at,p.id,p.secret_hash,p.scopes
		FROM users u JOIN dav_app_passwords p ON p.user_id=u.id WHERE p.username=? AND p.revoked_at IS NULL`, strings.ToLower(username))
	if err != nil {
		return u, err
	}
	digest := sha256.Sum256([]byte(password))
	hash := hex.EncodeToString(digest[:])
	for _, p := range passwords {
		if subtle.ConstantTimeCompare([]byte(p.hash), []byte(hash)) != 1 {
			continue
		}
		u = p.user
		for _, scope := range strings.Split(p.scopes, ",") {
			u.Scopes = append(u.Scopes, strings.ToLower(strings.TrimSpace(scope)))
		}
		err = s.db.QueryRowContext(ctx, "UPDATE dav_app_passwords SET last_used_at=? WHERE id=? AND revoked_at IS NULL RETURNING id", timestamp(), p.id).Scan(new(string))
		return u, err
	}
	return u, sql.ErrNoRows
}

type collection struct {
	ID, OwnerID, Owner, Slug, Name, Description, Color, Timezone, CTag, SyncToken, Permission string
	CreatedAt, UpdatedAt                                                                      string
	IsDefault                                                                                 bool
	Calendar, Virtual                                                                         bool
}

func (c collection) writable() bool {
	return !c.Virtual && (c.Permission == "owner" || c.Permission == "write")
}

const calendarSelect = `SELECT c.id,c.owner_id,u.username,c.slug,c.name,c.description,c.color,c.timezone,c.ctag,c.sync_token,
	CASE WHEN c.owner_id=? THEN 'owner' ELSE coalesce(s.permission,'') END, c.is_default, c.created_at, c.updated_at
	FROM calendars c JOIN users u ON u.id=c.owner_id LEFT JOIN calendar_shares s ON s.calendar_id=c.id AND s.shared_with_user_id=?`

const bookSelect = `SELECT a.id,a.owner_id,u.username,a.slug,a.name,a.description,'','',a.ctag,a.sync_token,'owner',a.is_default,a.created_at,a.updated_at
	FROM addressbooks a JOIN users u ON u.id=a.owner_id`

func scanCollection(isCalendar bool) func(scanner) (collection, error) {
	return func(row scanner) (collection, error) {
		var c collection
		c.Calendar = isCalendar
		err := row.Scan(&c.ID, &c.OwnerID, &c.Owner, &c.Slug, &c.Name, &c.Description, &c.Color, &c.Timezone, &c.CTag, &c.SyncToken, &c.Permission, &c.IsDefault, &c.CreatedAt, &c.UpdatedAt)
		return c, err
	}
}

func (s *store) collections(ctx context.Context, u user, isCalendar bool) ([]collection, error) {
	if !isCalendar {
		return collect(ctx, s.db, scanCollection(false), bookSelect+" WHERE a.owner_id=? ORDER BY a.is_default DESC,a.created_at ASC", u.ID)
	}
	owned, err := collect(ctx, s.db, scanCollection(true), calendarSelect+" WHERE c.owner_id=? ORDER BY c.is_default DESC,c.created_at ASC", u.ID, u.ID, u.ID)
	if err != nil {
		return nil, err
	}
	shared, err := collect(ctx, s.db, scanCollection(true), calendarSelect+" WHERE s.shared_with_user_id=? AND c.owner_id!=? ORDER BY c.name ASC", u.ID, u.ID, u.ID, u.ID)
	return append(owned, shared...), err
}

func (s *store) collection(ctx context.Context, db queryable, u user, isCalendar bool, owner, slug string) (collection, error) {
	if !isCalendar {
		if owner != u.Username {
			return collection{}, sql.ErrNoRows
		}
		return scanCollection(false)(db.QueryRowContext(ctx, bookSelect+" WHERE a.owner_id=? AND a.slug=?", u.ID, slug))
	}
	c, err := scanCollection(true)(db.QueryRowContext(ctx, calendarSelect+" WHERE u.username=? AND c.slug=?", u.ID, u.ID, owner, slug))
	if err == nil && c.Permission == "" {
		err = sql.ErrNoRows
	}
	return c, err
}

type resource struct {
	ID, UID, Name, Payload, ETag string
	Start, End, Timezone         string
	RRule                        *string
	Exdates                      []string
	AllDay                       bool
}

func scanEvent(row scanner) (resource, error) {
	var item resource
	var rawExdates string
	err := row.Scan(&item.UID, &item.Name, &item.Payload, &item.ETag, &item.Start, &item.End, &item.Timezone, &item.RRule, &rawExdates, &item.AllDay)
	if err == nil {
		err = json.Unmarshal([]byte(rawExdates), &item.Exdates)
	}
	return item, err
}

func scanContact(row scanner) (resource, error) {
	var item resource
	err := row.Scan(&item.UID, &item.Name, &item.Payload, &item.ETag)
	return item, err
}

const eventSelect = "SELECT uid,COALESCE(dav_name,uid),raw_ics,etag,dtstart,dtend,timezone,rrule,exdates_json,all_day FROM events"
const contactSelect = "SELECT uid,COALESCE(dav_name,uid),raw_vcf,etag FROM contacts"

func (s *store) resources(ctx context.Context, db queryable, c collection) ([]resource, error) {
	if c.Calendar {
		return collect(ctx, db, scanEvent, eventSelect+" WHERE calendar_id=? ORDER BY dtstart ASC", c.ID)
	}
	return collect(ctx, db, scanContact, contactSelect+" WHERE addressbook_id=? ORDER BY full_name COLLATE NOCASE ASC", c.ID)
}

func (s *store) resource(ctx context.Context, db queryable, c collection, name string) (resource, error) {
	if c.Calendar {
		return scanEvent(db.QueryRowContext(ctx, eventSelect+" WHERE calendar_id=? AND COALESCE(dav_name,uid)=?", c.ID, name))
	}
	return scanContact(db.QueryRowContext(ctx, contactSelect+" WHERE addressbook_id=? AND COALESCE(dav_name,uid)=?", c.ID, name))
}

func optionalResource(r resource, err error) (*resource, error) {
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &r, nil
}
