package agenda

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

func defaultWebDir() string {
	for _, path := range []string{"web/dist", "../web/dist"} {
		if info, err := os.Stat(filepath.Join(path, "index.html")); err == nil && info.Mode().IsRegular() {
			return path
		}
	}
	return ""
}

func staticWeb(dir string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1/") || strings.HasPrefix(r.URL.Path, "/.well-known/") || dir == "" {
			apiJSON(w, 404, map[string]any{"error": "not_found"})
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			apiJSON(w, 404, map[string]any{"error": "not_found"})
			return
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			apiJSON(w, 404, map[string]any{"error": "not_found"})
			return
		}
		defer root.Close()
		name := filepath.FromSlash(strings.TrimPrefix(r.URL.Path, "/"))
		for _, path := range []string{name, "index.html"} {
			if !filepath.IsLocal(path) {
				continue
			}
			f, err := root.Open(path)
			if err != nil {
				continue
			}
			info, err := f.Stat()
			if err != nil || !info.Mode().IsRegular() {
				f.Close()
				continue
			}
			defer f.Close()
			http.ServeContent(w, r, info.Name(), info.ModTime(), f)
			return
		}
		apiJSON(w, 404, map[string]any{"error": "not_found"})
	}
}
