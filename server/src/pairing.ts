import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { parseHttpsOrigin, requiresFingerprint, SHA256_HEX_RE } from "./tls-policy.ts";
import type { AgendaStore, UserRecord, UserRole } from "./db.ts";

/**
 * Protocolo de Pareamento v2 da Suite (Padrão Dita) — 100% compatível com o vetor 625877.
 */
export const PAIRING_TEST_VECTOR = {
  secret: "00112233445566778899aabbccddeeff",
  nonce: "0123456789abcdef",
  expectedCode: "625877",
} as const;

export const SECRET_HEX_RE = /^[0-9a-f]{32}$/i;
export const NONCE_HEX_RE = /^[0-9a-f]{16}$/i;
export { SHA256_HEX_RE } from "./tls-policy.ts";

export interface PairingQrPayload {
  scheme: string;
  version: 2;
  name: string;
  pair: string;
  urls: string[];
  fp?: string;
}

export function generatePairSecret(): string {
  return randomBytes(16).toString("hex");
}

export function generateNonce(): string {
  return randomBytes(8).toString("hex");
}

export function generateDeviceToken(): string {
  return randomBytes(32).toString("hex");
}

export function computeVerificationCode(secretHex: string, nonce: string): string {
  if (!SECRET_HEX_RE.test(secretHex)) {
    throw new Error("Invalid pair secret: expected 32 hex chars");
  }
  const key = Buffer.from(secretHex, "hex");
  const digest = createHmac("sha256", key).update(nonce, "utf8").digest();
  const num = digest.readUInt32BE(0) % 1_000_000;
  return String(num).padStart(6, "0");
}

export function formatVerificationCode(code: string): string {
  return /^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

export function validatePairingRoutes(urls: readonly string[], fp?: string): { ok: true } | { ok: false; error: string } {
  if (!Array.isArray(urls) || urls.length === 0) {
    return { ok: false, error: "At least one HTTPS URL is required" };
  }
  let needsFp = false;
  for (const raw of urls) {
    let u: URL;
    try {
      u = parseHttpsOrigin(raw);
    } catch {
      return { ok: false, error: `Invalid URL: ${raw}` };
    }
    if (requiresFingerprint(u.hostname)) {
      needsFp = true;
    }
  }
  if (fp !== undefined && !SHA256_HEX_RE.test(fp)) {
    return { ok: false, error: "TLS fingerprint (fp) must be 64 lowercase hex chars without colons" };
  }
  if (needsFp && !fp) {
    return { ok: false, error: "LAN HTTPS route requires SHA-256 leaf certificate fingerprint (fp)" };
  }
  return { ok: true };
}

export function buildPairingUri(payload: PairingQrPayload): string {
  const normalizedFp = payload.fp ? payload.fp.trim().toLowerCase() : undefined;
  const check = validatePairingRoutes(payload.urls, normalizedFp);
  if (!check.ok) throw new Error(check.error);
  if (!SECRET_HEX_RE.test(payload.pair)) throw new Error("Invalid 32-hex pair secret");
  if (!payload.name.trim()) throw new Error("Server name is required");

  const params = new URLSearchParams();
  params.set("v", "2");
  params.set("name", payload.name.trim());
  params.set("pair", payload.pair.toLowerCase());
  for (const url of payload.urls) {
    params.append("url", url);
  }
  if (normalizedFp) params.set("fp", normalizedFp);
  return `${payload.scheme.toLowerCase()}://pair?${params.toString()}`;
}

export function parsePairingUri(uri: string): PairingQrPayload {
  const parsed = new URL(uri);
  if (parsed.hostname !== "pair") throw new Error("Invalid pairing URI host");
  if (parsed.searchParams.get("v") !== "2") throw new Error("Unsupported pairing version");
  const name = parsed.searchParams.get("name")?.trim() ?? "";
  const pair = parsed.searchParams.get("pair")?.trim().toLowerCase() ?? "";
  const urls = parsed.searchParams.getAll("url");
  const fp = parsed.searchParams.get("fp")?.trim().toLowerCase() || undefined;
  if (!name || !SECRET_HEX_RE.test(pair)) throw new Error("Incomplete pairing URI");
  const check = validatePairingRoutes(urls, fp);
  if (!check.ok) throw new Error(check.error);
  return {
    scheme: parsed.protocol.replace(/:$/, "").toLowerCase(),
    version: 2,
    name,
    pair,
    urls,
    fp,
  };
}

function constantTimeHexEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a.toLowerCase(), "utf8");
  const bb = Buffer.from(b.toLowerCase(), "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

interface ActivePairSession {
  secret: string;
  createdAtMs: number;
  expiresAtMs: number;
  claimCount: number;
  used: boolean;
  defaultRole: UserRole;
  friendUsername?: string;
}

interface PendingClaim {
  requestId: string;
  secret: string;
  deviceName: string;
  platform: string;
  nonce: string;
  code: string;
  status: "pending" | "approved" | "denied" | "expired";
  createdAtMs: number;
  expiresAtMs: number;
  approvedPayload?: {
    token: string;
    deviceId: string;
    role: UserRole;
    user: Pick<UserRecord, "id" | "username" | "displayName" | "email" | "role">;
    redeliverUntilMs?: number;
  };
}

const PAIR_SESSION_TTL_MS = 10 * 60 * 1000;
const CLAIM_TTL_MS = 120 * 1000;
const REDELIVERY_TTL_MS = 60 * 1000;
const MAX_CLAIMS_PER_SECRET = 5;

export class RateLimiter {
  private buckets = new Map<string, number[]>();

  allow(key: string, maxRequests: number, windowMs: number, nowMs = Date.now()): boolean {
    const arr = (this.buckets.get(key) ?? []).filter((ts) => nowMs - ts < windowMs);
    if (arr.length >= maxRequests) {
      this.buckets.set(key, arr);
      return false;
    }
    arr.push(nowMs);
    this.buckets.set(key, arr);
    return true;
  }
}

export class PairingService {
  private sessions = new Map<string, ActivePairSession>();
  private claims = new Map<string, PendingClaim>();
  private claimLimiter = new RateLimiter();
  private pollLimiter = new RateLimiter();
  private readonly store: AgendaStore;

  constructor(store: AgendaStore) {
    this.store = store;
  }

  startSession(opts: {
    serverName: string;
    urls: string[];
    fp?: string;
    defaultRole?: UserRole;
    friendUsername?: string;
    nowMs?: number;
  }): {
    secret: string;
    uri: string;
    expiresInSec: number;
    expiresAt: string;
  } {
    const nowMs = opts.nowMs ?? Date.now();
    this.cleanup(nowMs);
    const secret = generatePairSecret();
    const expiresAtMs = nowMs + PAIR_SESSION_TTL_MS;
    const uri = buildPairingUri({
      scheme: "agenda",
      version: 2,
      name: opts.serverName,
      pair: secret,
      urls: opts.urls,
      fp: opts.fp,
    });
    this.sessions.set(secret, {
      secret,
      createdAtMs: nowMs,
      expiresAtMs,
      claimCount: 0,
      used: false,
      defaultRole: opts.defaultRole ?? "owner",
      friendUsername: opts.friendUsername,
    });
    return {
      secret,
      uri,
      expiresInSec: Math.floor(PAIR_SESSION_TTL_MS / 1000),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  claim(
    clientIp: string,
    body: { secret?: string; device?: string; platform?: string; nonce?: string },
    nowMs = Date.now(),
  ):
    | { ok: true; status: 202; body: { requestId: string; code: string; expiresInSec: number } }
    | { ok: false; status: number; error: string } {
    this.cleanup(nowMs);
    if (!this.claimLimiter.allow(`claim:${clientIp}`, 10, 60_000, nowMs)) {
      return { ok: false, status: 429, error: "rate_limited" };
    }

    const secret = body.secret?.trim().toLowerCase() ?? "";
    const nonce = body.nonce?.trim() ?? "";
    const deviceName = body.device?.trim() ?? "";
    const platform = (body.platform?.trim() || "unknown").slice(0, 32);

    if (!SECRET_HEX_RE.test(secret) || !NONCE_HEX_RE.test(nonce) || !deviceName) {
      return { ok: false, status: 400, error: "invalid_claim_payload" };
    }

    const session = this.sessions.get(secret);
    if (!session || nowMs > session.expiresAtMs) {
      return { ok: false, status: 404, error: "invalid_or_expired_secret" };
    }
    if (session.used) {
      return { ok: false, status: 410, error: "secret_used" };
    }
    if (session.claimCount >= MAX_CLAIMS_PER_SECRET) {
      return { ok: false, status: 429, error: "too_many_claims" };
    }

    session.claimCount += 1;
    const requestId = randomBytes(16).toString("hex");
    const code = computeVerificationCode(secret, nonce);
    this.claims.set(requestId, {
      requestId,
      secret,
      deviceName: deviceName.slice(0, 80),
      platform,
      nonce,
      code,
      status: "pending",
      createdAtMs: nowMs,
      expiresAtMs: nowMs + CLAIM_TTL_MS,
    });

    return {
      ok: true,
      status: 202,
      body: {
        requestId,
        code,
        expiresInSec: Math.floor(CLAIM_TTL_MS / 1000),
      },
    };
  }

  listPendingClaims(nowMs = Date.now()) {
    this.cleanup(nowMs);
    const pending: Array<{
      requestId: string;
      device: string;
      platform: string;
      code: string;
      formattedCode: string;
      expiresAt: string;
    }> = [];
    for (const c of this.claims.values()) {
      if (c.status === "pending" && nowMs <= c.expiresAtMs) {
        pending.push({
          requestId: c.requestId,
          device: c.deviceName,
          platform: c.platform,
          code: c.code,
          formattedCode: formatVerificationCode(c.code),
          expiresAt: new Date(c.expiresAtMs).toISOString(),
        });
      }
    }
    return pending;
  }

  approveClaim(
    requestId: string,
    opts: { role?: UserRole; userId?: string; friendUsername?: string; friendDisplayName?: string } = {},
    nowMs = Date.now(),
  ): { ok: true; deviceId: string; role: UserRole; user: UserRecord } | { ok: false; status: number; error: string } {
    this.cleanup(nowMs);
    const claim = this.claims.get(requestId);
    if (!claim) return { ok: false, status: 404, error: "claim_not_found" };
    if (claim.status !== "pending") return { ok: false, status: 409, error: `claim_${claim.status}` };
    if (nowMs > claim.expiresAtMs) {
      claim.status = "expired";
      return { ok: false, status: 410, error: "claim_expired" };
    }

    const session = this.sessions.get(claim.secret);
    const role: UserRole = opts.role ?? session?.defaultRole ?? "owner";

    let user: UserRecord | null = null;
    if (opts.userId) {
      user = this.store.getUserById(opts.userId);
    } else if (role === "owner") {
      user = this.store.getOwnerUser();
    } else {
      const uname = (opts.friendUsername ?? session?.friendUsername ?? `friend-${claim.requestId.slice(0, 6)}`).toLowerCase();
      user =
        this.store.getUserByUsername(uname) ??
        this.store.createUser({
          username: uname,
          displayName: opts.friendDisplayName ?? claim.deviceName,
          role: "friend",
        });
    }
    if (!user) return { ok: false, status: 500, error: "user_resolution_failed" };

    // Single approval invalidates secret and denies all other pending claims on same secret
    if (session) {
      session.used = true;
    }
    for (const other of this.claims.values()) {
      if (other.requestId !== requestId && other.secret === claim.secret && other.status === "pending") {
        other.status = "denied";
      }
    }

    const rawToken = generateDeviceToken();
    const device = this.store.registerDevice({
      userId: user.id,
      name: claim.deviceName,
      platform: claim.platform,
      role,
      rawToken,
    });

    claim.status = "approved";
    claim.approvedPayload = {
      token: rawToken,
      deviceId: device.id,
      role,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        email: user.email,
        role: user.role,
      },
    };

    return { ok: true, deviceId: device.id, role, user };
  }

  denyClaim(requestId: string): boolean {
    const claim = this.claims.get(requestId);
    if (!claim || claim.status !== "pending") return false;
    claim.status = "denied";
    return true;
  }

  pollClaim(
    clientIp: string,
    requestId: string,
    headerSecret: string | undefined,
    nowMs = Date.now(),
  ): { status: number; body: Record<string, unknown> } {
    this.cleanup(nowMs);
    if (!this.pollLimiter.allow(`poll:${clientIp}`, 90, 60_000, nowMs)) {
      return { status: 429, body: { error: "rate_limited" } };
    }
    if (!headerSecret || !SECRET_HEX_RE.test(headerSecret)) {
      return { status: 401, body: { error: "missing_or_invalid_pair_secret" } };
    }
    const claim = this.claims.get(requestId);
    if (!claim || !constantTimeHexEquals(claim.secret, headerSecret)) {
      return { status: 404, body: { error: "claim_not_found" } };
    }
    if (claim.status === "pending") {
      if (nowMs > claim.expiresAtMs) {
        claim.status = "expired";
        return { status: 200, body: { status: "expired" } };
      }
      return { status: 200, body: { status: "pending" } };
    }
    if (claim.status === "denied" || claim.status === "expired") {
      return { status: 200, body: { status: claim.status } };
    }
    if (claim.status === "approved") {
      if (!claim.approvedPayload) {
        return { status: 200, body: { status: "expired" } };
      }
      claim.approvedPayload.redeliverUntilMs ??= nowMs + REDELIVERY_TTL_MS;
      return {
        status: 200,
        body: {
          status: "approved",
          token: claim.approvedPayload.token,
          deviceId: claim.approvedPayload.deviceId,
          role: claim.approvedPayload.role,
          user: claim.approvedPayload.user,
        },
      };
    }
    return { status: 200, body: { status: "expired" } };
  }

  ackClaim(requestId: string, headerSecret: string | undefined): { status: number; body: Record<string, unknown> } {
    if (!headerSecret || !SECRET_HEX_RE.test(headerSecret)) {
      return { status: 401, body: { error: "missing_or_invalid_pair_secret" } };
    }
    const claim = this.claims.get(requestId);
    if (!claim || !constantTimeHexEquals(claim.secret, headerSecret)) {
      return { status: 404, body: { error: "claim_not_found" } };
    }
    // Immediately wipe in-memory token copy
    claim.approvedPayload = undefined;
    this.claims.delete(requestId);
    return { status: 200, body: { ok: true } };
  }

  private cleanup(nowMs: number): void {
    for (const [secret, session] of this.sessions.entries()) {
      if (nowMs > session.expiresAtMs + 60_000) {
        this.sessions.delete(secret);
      }
    }
    for (const [reqId, claim] of this.claims.entries()) {
      if (claim.status === "pending" && nowMs > claim.expiresAtMs) {
        claim.status = "expired";
      }
      const redeliverUntilMs = claim.approvedPayload?.redeliverUntilMs;
      if (redeliverUntilMs !== undefined && nowMs > redeliverUntilMs) {
        claim.approvedPayload = undefined;
      }
      if (nowMs > Math.max(claim.expiresAtMs + 120_000, redeliverUntilMs ?? 0)) {
        this.claims.delete(reqId);
      }
    }
  }
}
