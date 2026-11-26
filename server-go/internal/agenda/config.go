package agenda

import (
	"os"
	"strings"
)

type Config struct {
	Host, Port, DataDir, OwnerUsername, OwnerName, OwnerEmail string
}

func ConfigFromEnv() Config {
	return Config{
		Host:          env("AGENDA_HOST", "127.0.0.1"),
		Port:          env("AGENDA_PORT", "4550"),
		DataDir:       env("AGENDA_DATA_DIR", "./data"),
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
