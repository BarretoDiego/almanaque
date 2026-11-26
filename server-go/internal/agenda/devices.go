package agenda

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/google/uuid"
	"golang.org/x/text/unicode/norm"

	"github.com/barretodiego/agenda/server-go/internal/pairing"
)

var unwantedSlug = regexp.MustCompile("[^a-z0-9]+")
var accents = regexp.MustCompile("[\u0300-\u036f]")

func slugify(raw, fallback string) string {
	clean := strings.ToLower(accents.ReplaceAllString(norm.NFD.String(raw), ""))
	clean = strings.Trim(unwantedSlug.ReplaceAllString(clean, "-"), "-")
	if clean == "" {
		return fallback
	}
	return clean[:min(48, len(clean))]
}

const usersQuery = "SELECT id,username,display_name,email,role,created_at FROM users"

func scanUser(row scanner) (user, error) {
	var u user
	err := row.Scan(&u.ID, &u.Username, &u.DisplayName, &u.Email, &u.Role, &u.CreatedAt)
	return u, err
}

func ownerUser(ctx context.Context, db queryable) (user, error) {
	return scanUser(db.QueryRowContext(ctx, usersQuery+" WHERE role='owner' ORDER BY created_at ASC LIMIT 1"))
}

func createUser(ctx context.Context, tx *sql.Tx, username, display, email, role string) (user, error) {
	id := uuid.NewString()
	slug := slugify(username, "user-"+id[:6])
	display, email = strings.TrimSpace(display), strings.TrimSpace(email)
	if display == "" {
		display = slug
	}
	if email == "" {
		email = slug + "@agenda.local"
	}
	u := user{ID: id, Username: slug, DisplayName: display, Email: email, Role: role, CreatedAt: timestamp()}
	if _, err := tx.ExecContext(ctx, "INSERT INTO users(id,username,display_name,email,role,created_at) VALUES(?,?,?,?,?,?)",
		u.ID, u.Username, u.DisplayName, u.Email, u.Role, u.CreatedAt); err != nil {
		return u, err
	}
	if role == "friend" {
		rev := revision()
		if _, err := tx.ExecContext(ctx, `INSERT INTO addressbooks(id,owner_id,slug,name,description,ctag,sync_token,is_default,created_at,updated_at)
			VALUES(?,?,'contatos','Contatos','Agenda de contatos',?,?,1,?,?)`,
			uuid.NewString(), u.ID, rev, tokenFor(rev), u.CreatedAt, u.CreatedAt); err != nil {
			return u, err
		}
	}
	return u, nil
}

type device struct {
	ID        string  `json:"id"`
	UserID    string  `json:"userId"`
	Username  string  `json:"username,omitempty"`
	Name      string  `json:"name"`
	Platform  string  `json:"platform"`
	Role      string  `json:"role"`
	Hash      string  `json:"tokenHashSha256,omitempty"`
	RevokedAt *string `json:"revokedAt"`
	CreatedAt string  `json:"createdAt"`
	LastSeen  *string `json:"lastSeenAt"`
}

func (s *store) listDevices(ctx context.Context, public bool) ([]device, error) {
	return collect(ctx, s.db, func(row scanner) (device, error) {
		var d device
		err := row.Scan(&d.ID, &d.UserID, &d.Username, &d.Name, &d.Platform, &d.Role, &d.Hash, &d.RevokedAt, &d.CreatedAt, &d.LastSeen)
		if public {
			d.Hash = ""
		} else {
			d.Username = ""
		}
		return d, err
	}, `SELECT d.id,d.user_id,u.username,d.name,d.platform,d.role,d.token_hash,d.revoked_at,d.created_at,d.last_seen_at
		FROM devices d JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC`)
}

func insertDevice(ctx context.Context, tx *sql.Tx, u user, name, platform, role, token string) (string, error) {
	id, now := uuid.NewString(), timestamp()
	_, err := tx.ExecContext(ctx, `INSERT INTO devices(id,user_id,name,platform,role,token_hash,created_at,last_seen_at)
		VALUES(?,?,?,?,?,?,?,?)`, id, u.ID, name, platform, role, pairing.SHA256Hex(token), now, now)
	return id, err
}

func (s *store) revokeDevice(ctx context.Context, id string) (bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	now := timestamp()
	if err := tx.QueryRowContext(ctx, "UPDATE devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL RETURNING id", now, id).Scan(new(string)); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		return false, err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE dav_app_passwords SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL", now, id); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, s.syncDevices(ctx)
}

type deviceSnapshot struct {
	dir string
	mu  sync.Mutex
}

func (s *store) syncDevices(ctx context.Context) error {
	s.snapshot.mu.Lock()
	defer s.snapshot.mu.Unlock()
	devices, err := s.listDevices(ctx, false)
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(map[string]any{"schemaVersion": 1, "updatedAt": timestamp(), "devices": devices}, "", "  ")
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(s.snapshot.dir, ".devices-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(append(data, '\n'))
	if err := errors.Join(writeErr, file.Sync(), file.Close()); err != nil {
		return fmt.Errorf("write devices snapshot: %w", err)
	}
	return os.Rename(file.Name(), filepath.Join(s.snapshot.dir, "devices.json"))
}
