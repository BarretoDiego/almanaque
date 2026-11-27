import { findPairingRoute, parseHttpsOrigin, requiresFingerprint, SHA256_HEX_RE } from "../../server/src/tls-policy";

export interface ParsedPairingUri {
  scheme: string;
  version: 2;
  name: string;
  pair: string;
  urls: string[];
  fp?: string;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(hex.length / 2);
  const out = new Uint8Array(buf);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function generateNonceHex(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Calcula o código de verificação de 6 dígitos do Pareamento v2 via WebCrypto HMAC-SHA256
 * (idêntico ao vetor 625877 da Suite / Dita).
 */
export async function computeVerificationCodeWeb(secretHex: string, nonce: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    hexToBytes(secretHex),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(nonce)));
  const view = new DataView(sig.buffer, sig.byteOffset, sig.byteLength);
  const num = view.getUint32(0, false) % 1_000_000;
  return String(num).padStart(6, "0");
}

export function formatCode(code: string): string {
  return /^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

export function parsePairingUriWeb(uri: string): ParsedPairingUri {
  const parsed = new URL(uri.trim());
  if (parsed.protocol !== "agenda:" || parsed.hostname !== "pair") throw new Error("URI de pareamento inválida (host esperado: pair)");
  if (parsed.searchParams.get("v") !== "2") throw new Error("Versão de pareamento não suportada");
  const name = parsed.searchParams.get("name")?.trim() || "";
  const pair = (parsed.searchParams.get("pair") || "").trim().toLowerCase();
  const urls = parsed.searchParams.getAll("url").map((url) => parseHttpsOrigin(url).origin);
  const fp = parsed.searchParams.get("fp")?.trim().toLowerCase() || undefined;
  if (!name || !/^[0-9a-f]{32}$/.test(pair) || urls.length === 0 ||
      (fp !== undefined && !SHA256_HEX_RE.test(fp)) ||
      (urls.some((url) => requiresFingerprint(new URL(url).hostname)) && !fp)) {
    throw new Error("QR/URI de pareamento incompleto ou inválido");
  }
  return {
    scheme: parsed.protocol.replace(/:$/, "").toLowerCase(),
    version: 2,
    name,
    pair,
    urls,
    fp,
  };
}

export function webHttpsOrigin(raw: string): string {
  const url = parseHttpsOrigin(raw);
  if (requiresFingerprint(url.hostname)) {
    throw new Error("Use o app nativo do Agenda para rotas com fingerprint ou conecte por um domínio HTTPS.");
  }
  return url.origin;
}

export function findWebPairingRoute(routes: string[]): Promise<string> {
  return findPairingRoute(routes, async (url) => {
    const origin = webHttpsOrigin(url.href);
    const response = await fetch(origin + "/.well-known/suite-service.json", {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(5000),
    });
    const app = response.ok ? (await response.json())?.app : undefined;
    if (app !== "almanaque" && app !== "agenda") {
      throw new Error("Servidor Agenda indisponível nesta rota.");
    }
    return origin;
  });
}

export async function readPairingQr(file: File): Promise<string> {
  if (file.size > 10 * 1024 * 1024) throw new Error("Selecione uma imagem de até 10 MB.");
  const { default: decode } = await import("jsqr");
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Leitura de imagem indisponível.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
    const qr = decode(data, width, height);
    if (!qr) throw new Error("Nenhum QR Code encontrado na imagem.");
    parsePairingUriWeb(qr.data);
    return qr.data;
  } finally {
    bitmap.close();
  }
}
