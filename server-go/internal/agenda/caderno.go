package agenda

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

type cadernoTask struct {
	ID         string  `json:"id"`
	ExternalID string  `json:"externalId"`
	Title      string  `json:"title"`
	Notes      string  `json:"notes"`
	DueAt      string  `json:"dueAt"`
	Completed  bool    `json:"completed"`
	Priority   string  `json:"priority"`
	SourceURL  *string `json:"sourceUrl"`
	UpdatedAt  string  `json:"updatedAt"`
}

const cadernoSelect = "SELECT id,external_id,title,notes,due_at,completed,priority,source_url,updated_at FROM caderno_tasks_cache"

func scanCaderno(row scanner) (cadernoTask, error) {
	var task cadernoTask
	err := row.Scan(&task.ID, &task.ExternalID, &task.Title, &task.Notes, &task.DueAt, &task.Completed, &task.Priority, &task.SourceURL, &task.UpdatedAt)
	return task, err
}
func saveTask(ctx context.Context, tx *sql.Tx, t cadernoTask) (cadernoTask, error) {
	if t.Priority != "low" && t.Priority != "high" {
		t.Priority = "normal"
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO caderno_tasks_cache(id,external_id,title,notes,due_at,completed,priority,source_url,updated_at)
		VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(external_id) DO UPDATE SET title=excluded.title,notes=excluded.notes,
		due_at=excluded.due_at,completed=excluded.completed,priority=excluded.priority,source_url=excluded.source_url,updated_at=excluded.updated_at`,
		uuid.NewString(), t.ExternalID, t.Title, t.Notes, t.DueAt, t.Completed, t.Priority, t.SourceURL, timestamp())
	if err != nil {
		return t, err
	}
	return scanCaderno(tx.QueryRowContext(ctx, cadernoSelect+" WHERE external_id=?", t.ExternalID))
}

type cadernoState struct{ sync.Mutex }

func (a *server) cadernoTasks(w http.ResponseWriter, r *http.Request, u user) error {
	if u.Role != "owner" {
		apiError(w, 403, "owner_required")
		return nil
	}
	ctx := r.Context()
	if r.Method == http.MethodGet {
		tasks, err := collect(ctx, a.store.db, scanCaderno, cadernoSelect+" ORDER BY due_at ASC")
		if err != nil {
			return err
		}
		apiJSON(w, 200, map[string]any{"configuredCadernoUrl": a.config.CadernoURL != "", "tasks": tasks})
		return nil
	}
	var payload struct{ Tasks []cadernoTask }
	if !readAPI(w, r, &payload) {
		return nil
	}
	if payload.Tasks == nil {
		apiError(w, 400, "tasks_array_required")
		return nil
	}
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	tasks := []cadernoTask{}
	for _, task := range payload.Tasks {
		if task.ExternalID == "" || task.Title == "" || task.DueAt == "" {
			continue
		}
		row, err := saveTask(ctx, tx, task)
		if err != nil {
			return err
		}
		tasks = append(tasks, row)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	apiJSON(w, 200, map[string]any{"syncedCount": len(tasks), "tasks": tasks})
	return nil
}

func (a *server) cadernoSync(w http.ResponseWriter, r *http.Request, u user) error {
	if u.Role != "owner" {
		apiError(w, 403, "owner_required")
		return nil
	}
	ctx := r.Context()
	if a.config.CadernoURL == "" {
		tasks, err := collect(ctx, a.store.db, scanCaderno, cadernoSelect+" ORDER BY due_at ASC")
		if err != nil {
			return err
		}
		apiJSON(w, 200, map[string]any{"ok": false, "message": "CADERNO_URL not configured", "tasks": tasks})
		return nil
	}
	a.upstream.Lock()
	defer a.upstream.Unlock()
	timeout, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(timeout, http.MethodGet, a.config.CadernoURL+"/v1/tasks?due=all", nil)
	if err != nil {
		apiError(w, 502, "caderno_fetch_failed")
		return nil
	}
	if a.config.CadernoToken != "" {
		req.Header.Set("Authorization", "Bearer "+a.config.CadernoToken)
	}
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		apiError(w, 502, "caderno_fetch_failed")
		return nil
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		apiError(w, 502, "caderno_upstream_"+strconv.Itoa(res.StatusCode))
		return nil
	}
	var data struct{ Tasks []map[string]json.RawMessage }
	if err := json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(&data); err != nil || data.Tasks == nil {
		apiError(w, 502, "invalid_caderno_tasks")
		return nil
	}
	tx, err := a.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	valid := map[string]bool{}
	tasks := []cadernoTask{}
	for _, raw := range data.Tasks {
		var id, text, due, title, priority string
		var completed bool
		if json.Unmarshal(raw["id"], &id) != nil || json.Unmarshal(raw["text"], &text) != nil || json.Unmarshal(raw["dueDate"], &due) != nil ||
			strings.TrimSpace(id) == "" {
			continue
		}
		if _, err := parseTime(due); err != nil {
			continue
		}
		_ = json.Unmarshal(raw["noteTitle"], &title)
		_ = json.Unmarshal(raw["priority"], &priority)
		_ = json.Unmarshal(raw["completed"], &completed)
		t, err := saveTask(ctx, tx, cadernoTask{ExternalID: id, Title: text, Notes: title, DueAt: due, Priority: priority, Completed: completed})
		if err != nil {
			return err
		}
		valid[t.ExternalID] = true
		tasks = append(tasks, t)
	}
	existing, err := collect(ctx, tx, func(row scanner) (string, error) {
		var id string
		err := row.Scan(&id)
		return id, err
	}, "SELECT external_id FROM caderno_tasks_cache")
	if err != nil {
		return err
	}
	for _, id := range existing {
		if !valid[id] {
			if _, err := tx.ExecContext(ctx, "DELETE FROM caderno_tasks_cache WHERE external_id=?", id); err != nil {
				return err
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	apiJSON(w, 200, map[string]any{"ok": true, "syncedCount": len(tasks), "tasks": tasks})
	return nil
}
