package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"time"
)

func loopback(port string) string { return "http://" + net.JoinHostPort("127.0.0.1", port) }

func healthcheck(port string) error {
	client := http.Client{Timeout: 4 * time.Second}
	res, err := client.Get(loopback(port) + "/healthz")
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("healthz: %s", res.Status)
	}
	return nil
}

const pairUsage = "Uso: agenda pair start | pending | approve <request-id> owner|friend | deny <request-id>"

func managePairing(port string, args []string) error {
	if len(args) == 0 {
		return errors.New(pairUsage)
	}
	action := args[0]
	method := http.MethodPost
	data := map[string]string{}
	switch action {
	case "pending":
		if len(args) != 1 {
			return errors.New(pairUsage)
		}
		method = http.MethodGet
	case "start":
		if len(args) != 1 {
			return errors.New(pairUsage)
		}
	case "approve":
		if len(args) != 3 || (args[2] != "owner" && args[2] != "friend") {
			return errors.New(pairUsage)
		}
		data["requestId"], data["role"] = args[1], args[2]
	case "deny":
		if len(args) != 2 {
			return errors.New(pairUsage)
		}
		data["requestId"] = args[1]
	default:
		return errors.New(pairUsage)
	}
	payload, _ := json.Marshal(data)
	req, err := http.NewRequest(method, loopback(port)+"/v1/admin/pair/"+action, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	var reply json.RawMessage
	if err := json.NewDecoder(res.Body).Decode(&reply); err != nil {
		return err
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		var errorBody struct{ Error string }
		_ = json.Unmarshal(reply, &errorBody)
		if errorBody.Error != "" {
			return errors.New(errorBody.Error)
		}
		return fmt.Errorf("Pairing: %s", res.Status)
	}
	switch action {
	case "start":
		var session struct{ URI string }
		if err := json.Unmarshal(reply, &session); err != nil {
			return err
		}
		fmt.Println(session.URI)
	case "pending":
		var result struct {
			Pending []struct{ RequestID, Device, FormattedCode, ExpiresAt string }
		}
		if err := json.Unmarshal(reply, &result); err != nil {
			return err
		}
		for _, row := range result.Pending {
			fmt.Printf("%s\t%s\t%s\t%s\n", row.RequestID, row.Device, row.FormattedCode, row.ExpiresAt)
		}
	case "deny":
		fmt.Println("Pedido recusado.")
	case "approve":
		_, err = os.Stdout.Write(append(reply, '\n'))
		return err
	}
	return nil
}
