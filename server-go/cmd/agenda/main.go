package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/barretodiego/agenda/server-go/internal/agenda"
	"github.com/joho/godotenv"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	if err := godotenv.Load(); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("load .env: %w", err)
	}
	cfg := agenda.ConfigFromEnv()
	if len(os.Args) > 1 {
		switch {
		case len(os.Args) == 2 && os.Args[1] == "healthcheck":
			return healthcheck(cfg.Port)
		case os.Args[1] == "pair":
			return managePairing(cfg.Port, os.Args[2:])
		default:
			return errors.New("Uso: agenda [healthcheck | pair ...]")
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	h, close, err := agenda.New(ctx, cfg)
	if err != nil {
		return err
	}
	defer close()
	listener, err := net.Listen("tcp", net.JoinHostPort(cfg.Host, cfg.Port))
	if err != nil {
		return err
	}
	srv := http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(listener) }()
	log.Printf("Almanaque Go listening on http://%s", listener.Addr())
	select {
	case err := <-done:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return srv.Shutdown(drain)
	}
}
