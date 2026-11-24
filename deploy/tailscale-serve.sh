#!/usr/bin/env bash
set -euo pipefail

LOCAL_PORT="${AGENDA_PORT:-4550}"
TAILNET_PORT="${AGENDA_TAILNET_PORT:-8550}"

# Read-only path for retrieving the URL before starting the hub.
if [[ "${1:-}" == "--print-url" ]]; then
  tailscale status --json | node -e '
    let input = "";
    process.stdin.setEncoding("utf8").on("data", (chunk) => input += chunk).on("end", () => {
      const state = JSON.parse(input);
      const suffix = state.MagicDNSSuffix || state.CurrentTailnet?.MagicDNSSuffix;
      const dns = state.Self?.DNSName || (state.Self?.HostName && suffix && state.Self.HostName + "." + suffix);
      if (!dns || !dns.includes(".")) {
        console.error("Ative MagicDNS e conecte o nó à rede mesh.");
        process.exitCode = 1;
        return;
      }
      console.log("https://" + dns.replace(/\.$/, "") + ":" + process.argv[1]);
    });
  ' "$TAILNET_PORT"
  exit
fi

echo "Configurando HTTPS na tailnet na porta ${TAILNET_PORT} para 127.0.0.1:${LOCAL_PORT}"
tailscale serve --bg --https="${TAILNET_PORT}" "http://127.0.0.1:${LOCAL_PORT}"
tailscale serve status
