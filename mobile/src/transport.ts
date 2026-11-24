import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import { parseHttpsOrigin, requiresFingerprint, SHA256_HEX_RE } from "../../server/src/tls-policy";

type Reply = { status: number; body: string };
type Transport = {
  request(address: string, method: string, headers: Record<string, string>, body: string | null, fp: string | null): Promise<Reply>;
};
type RequestOptions = { method?: string; headers?: Record<string, string>; body?: string };

export function createTransport(raw: string, fp?: string) {
  const origin = parseHttpsOrigin(raw);
  const pin = requiresFingerprint(origin.hostname) ? fp : undefined;
  if (requiresFingerprint(origin.hostname) && (!pin || !SHA256_HEX_RE.test(pin))) {
    throw new Error("Esta rota local exige o fingerprint TLS SHA-256 do servidor.");
  }
  const native = requireOptionalNativeModule<Transport>("AgendaTransport");
  if (!native && (pin || Platform.OS !== "web")) {
    throw new Error("Instale um build nativo do Agenda para conectar ao servidor.");
  }

  return async (path: string, { method = "GET", headers = {}, body }: RequestOptions = {}) => {
    const address = new URL(path, origin);
    if (address.origin !== origin.origin) throw new Error("Destino HTTPS inválido.");
    let reply: Reply;
    if (native) {
      reply = await native.request(address.href, method, headers, body ?? null, pin ?? null);
    } else {
      const response = await fetch(address.href, { method, headers, body, redirect: "error", credentials: "omit" });
      reply = { status: response.status, body: await response.text() };
    }
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      text: () => reply.body,
      json: <T>() => JSON.parse(reply.body) as T,
    };
  };
}
