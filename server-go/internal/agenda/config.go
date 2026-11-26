package agenda

import (
	"errors"
	"os"
	"strings"
)

type Config struct {
	WebDir                                                    string
	CadernoURL, CadernoToken                                  string
	ServerName, PublicURL, LANURL, LANFP                      string
	Demo                                                      bool
	Host, Port, DataDir, OwnerUsername, OwnerName, OwnerEmail string
}

func ConfigFromEnv() Config {
	return Config{
		WebDir:        env("AGENDA_WEB_DIST_DIR", defaultWebDir()),
		CadernoURL:    strings.TrimSuffix(strings.TrimSpace(os.Getenv("CADERNO_URL")), "/"),
		CadernoToken:  strings.TrimSpace(os.Getenv("CADERNO_TOKEN")),
		ServerName:    strings.TrimSpace(env("AGENDA_SERVER_NAME", "Agenda HomeLab")),
		PublicURL:     strings.TrimSuffix(strings.TrimSpace(os.Getenv("AGENDA_PUBLIC_URL")), "/"),
		LANURL:        strings.TrimSuffix(strings.TrimSpace(os.Getenv("AGENDA_LAN_URL")), "/"),
		LANFP:         strings.ToLower(strings.TrimSpace(os.Getenv("AGENDA_LAN_CERT_FP"))),
		Demo:          os.Getenv("DEMO_MODE") == "1" || os.Getenv("DEMO_MODE") == "true",
		Host:          env("AGENDA_HOST", "127.0.0.1"),
		Port:          env("AGENDA_PORT", "4550"),
		DataDir:       env("AGENDA_DATA_DIR", defaultDataDir()),
		OwnerUsername: strings.ToLower(strings.TrimSpace(env("AGENDA_OWNER_USERNAME", "owner"))),
		OwnerName:     strings.TrimSpace(env("AGENDA_OWNER_NAME", "Owner")),
		OwnerEmail:    strings.TrimSpace(env("AGENDA_OWNER_EMAIL", "owner@agenda.local")),
	}
}

func env(name, fallback string) string {
	if value, ok := os.LookupEnv(name); ok {
		return value
	}
	return fallback
}

func defaultDataDir() string {
	if _, err := os.Stat("data/agenda.db"); errors.Is(err, os.ErrNotExist) {
		if _, err := os.Stat("server/data/agenda.db"); err == nil {
			return "server/data"
		}
	}
	return "./data"
}
