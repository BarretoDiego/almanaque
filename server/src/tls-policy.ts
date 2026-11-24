// Browser-safe policy shared by the hub, PWA and Expo client.
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function requiresFingerprint(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;

  const mapped = /^::ffff:([\da-f]{1,4}):[\da-f]{1,4}$/.exec(host);
  const ipv4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (mapped || ipv4) {
    const prefix = mapped ? parseInt(mapped[1], 16) : 0;
    const [a, b] = ipv4 ? [Number(ipv4[1]), Number(ipv4[2])] : [prefix >> 8, prefix & 255];
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168);
  }
  return host === "::" || host === "::1" || /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/.test(host);
}

export function parseHttpsOrigin(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Informe a origem HTTPS do Agenda, sem credenciais ou caminho.");
  }
  return url;
}

export async function findPairingRoute<T>(
  routes: string[],
  connect: (url: URL) => Promise<T>,
): Promise<T> {
  let lastError: unknown = new Error("Nenhuma rota de pareamento disponível.");
  for (const route of routes) {
    try {
      return await connect(parseHttpsOrigin(route));
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
