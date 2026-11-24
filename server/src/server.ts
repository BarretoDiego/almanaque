import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import QRCode from "qrcode";
import { APP_VERSION, buildSuiteManifest, loadConfig, type AgendaConfig } from "./config.ts";
import { AgendaStore, type EventAlarm, type EventAttendee, type UserRecord } from "./db.ts";
import { handleDavRequest } from "./dav.ts";
import {
  buildBirthdayEventFromContact,
  buildEventFromCadernoTask,
  expandEventOccurrences,
  parseIcs,
  serializeCalendarToIcs,
  serializeEventToIcs,
  type ExpandedOccurrence,
} from "./ical.ts";
import { buildAppleMobileConfig } from "./mobileconfig.ts";
import { PairingService } from "./pairing.ts";
import { seedDemoData } from "./seed.ts";
import { parseVcf, serializeContactsToVcf, serializeContactToVcf } from "./vcard.ts";

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const buf = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(buf.length),
  });
  res.end(buf);
}

function parseJsonBody<T = Record<string, unknown>>(raw: string): T | null {
  if (!raw.trim()) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function getClientIp(req: IncomingMessage): string {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    // Respect last hop behind tailscale serve per pairing-protocol.md §5
    const hops = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return req.socket.remoteAddress || "127.0.0.1";
}

function isLoopbackRequest(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress || "";
  const isLocalSocket = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  // If behind tailscale serve proxy, X-Forwarded-For is set for external clients
  const headers = req.headers;
  if (!isLocalSocket || headers.authorization || headers.forwarded || headers["x-forwarded-for"] ||
      headers["x-forwarded-host"] || headers["x-forwarded-proto"] || headers["sec-fetch-site"] === "cross-site") {
    return false;
  }
  const host = new URL("http://" + (headers.host || "127.0.0.1"));
  return ["127.0.0.1", "localhost", "[::1]"].includes(host.hostname) &&
    (!headers.origin || headers.origin === host.origin);
}

export interface AgendaServerHandle {
  server: Server;
  store: AgendaStore;
  pairing: PairingService;
  config: AgendaConfig;
  close: () => Promise<void>;
}

export function createAgendaServer(overrides: Partial<AgendaConfig> = {}): AgendaServerHandle {
  const config = loadConfig(overrides);
  const store = new AgendaStore(config.dataDir, {
    username: config.ownerUsername,
    displayName: config.ownerName,
    email: config.ownerEmail,
  });
  if (config.demoMode) {
    seedDemoData(store);
  }
  const pairing = new PairingService(store);
  const startedAt = Date.now();

  const authenticateApi = (req: IncomingMessage): { user: UserRecord; deviceId: string | null } | null => {
    const auth = req.headers.authorization;
    if (auth?.startsWith("Bearer ")) {
      const match = store.authenticateBearerToken(auth.slice(7).trim());
      if (match) return { user: match.user, deviceId: match.device.id };
      return null;
    }
    return null;
  };

  const requireAdmin = (req: IncomingMessage): UserRecord | null => {
    const auth = authenticateApi(req);
    if (auth && auth.user.role === "owner") return auth.user;
    if (isLoopbackRequest(req)) return store.getOwnerUser();
    return null;
  };

  const inferPublicBaseUrl = (req: IncomingMessage): string => {
    if (config.publicUrl) return config.publicUrl;
    const proto = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    const host = req.headers.host || `127.0.0.1:${config.port}`;
    return `${proto}://${host}`;
  };

  const server = createServer(async (req, res) => {
    try {
      // CORS headers for PWA / Expo web dev
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, X-Pair-Secret, Depth, If-Match, If-None-Match",
      );
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS, PROPFIND, PROPPATCH, REPORT, MKCALENDAR",
      );

      const method = (req.method || "GET").toUpperCase();
      const urlObj = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = urlObj.pathname;
      if (pathname.startsWith("/v1/") || pathname.startsWith("/dav")) {
        res.setHeader("Cache-Control", "no-store");
      }

      // Handle CORS preflight on /v1/* only (let /dav/* handle DAV OPTIONS)
      if (method === "OPTIONS" && !pathname.startsWith("/dav") && pathname !== "/.well-known/caldav" && pathname !== "/.well-known/carddav") {
        res.writeHead(204).end();
        return;
      }

      // 1. Public Discovery & Health
      if (method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, {
          ok: true,
          app: "agenda",
          version: APP_VERSION,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          demoMode: config.demoMode,
        });
        return;
      }

      if (method === "GET" && pathname === "/.well-known/suite-service.json") {
        sendJson(res, 200, buildSuiteManifest());
        return;
      }

      // 2. CalDAV / CardDAV Protocol
      if (
        pathname === "/.well-known/caldav" ||
        pathname === "/.well-known/carddav" ||
        pathname === "/dav" ||
        pathname.startsWith("/dav/")
      ) {
        const bodyText = method === "GET" || method === "HEAD" || method === "OPTIONS" ? "" : await readBody(req);
        const handled = await handleDavRequest(req, res, pathname, bodyText, store);
        if (handled) return;
      }

      // Read body for REST API
      const rawBody = method === "GET" || method === "HEAD" ? "" : await readBody(req);

      // 3. Pairing v2 Public Endpoints
      if (method === "POST" && pathname === "/v1/pair/claim") {
        const payload = parseJsonBody<{ secret?: string; device?: string; platform?: string; nonce?: string }>(rawBody);
        if (!payload) {
          sendJson(res, 400, { error: "invalid_json" });
          return;
        }
        const result = pairing.claim(getClientIp(req), payload);
        if (!result.ok) {
          sendJson(res, result.status, { error: result.error });
          return;
        }
        sendJson(res, result.status, result.body);
        return;
      }

      const pollMatch = /^\/v1\/pair\/claim\/([0-9a-f]{32})$/i.exec(pathname);
      if (method === "GET" && pollMatch) {
        const headerSecret = req.headers["x-pair-secret"] as string | undefined;
        const result = pairing.pollClaim(getClientIp(req), pollMatch[1], headerSecret);
        sendJson(res, result.status, result.body);
        return;
      }

      const ackMatch = /^\/v1\/pair\/claim\/([0-9a-f]{32})\/ack$/i.exec(pathname);
      if (method === "POST" && ackMatch) {
        const headerSecret = req.headers["x-pair-secret"] as string | undefined;
        const result = pairing.ackClaim(ackMatch[1], headerSecret);
        sendJson(res, result.status, result.body);
        return;
      }

      if (method === "GET" && pathname === "/v1/pair") {
        const auth = authenticateApi(req);
        if (!auth) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        sendJson(res, 200, {
          name: config.serverName,
          app: "agenda",
          version: APP_VERSION,
          deviceId: auth.deviceId,
          role: auth.user.role,
          user: {
            id: auth.user.id,
            username: auth.user.username,
            displayName: auth.user.displayName,
            email: auth.user.email,
            role: auth.user.role,
          },
          capabilities: buildSuiteManifest().capabilities,
        });
        return;
      }

      // 4. Pairing v2 Admin Endpoints (127.0.0.1 or owner Bearer)
      if (method === "POST" && pathname === "/v1/admin/pair/start") {
        const admin = requireAdmin(req);
        if (!admin) {
          sendJson(res, 403, { error: "admin_required" });
          return;
        }
        const payload = parseJsonBody<{
          urls?: string[];
          fp?: string;
          defaultRole?: "owner" | "friend";
          friendUsername?: string;
        }>(rawBody);
        if (!payload) {
          sendJson(res, 400, { error: "invalid_json" });
          return;
        }
        const defaultUrls: string[] = [];
        if (config.publicUrl) defaultUrls.push(config.publicUrl);
        if (config.lanUrl) defaultUrls.push(config.lanUrl);
        if (!config.publicUrl && req.headers["x-forwarded-proto"] === "https" && req.headers["x-forwarded-for"]) {
          defaultUrls.unshift(inferPublicBaseUrl(req));
        }
        const urls = payload.urls && payload.urls.length > 0 ? payload.urls : defaultUrls;
        const fp = payload.fp ?? config.lanCertFp ?? undefined;
        try {
          const session = pairing.startSession({
            serverName: config.serverName,
            urls,
            fp,
            defaultRole: payload.defaultRole,
            friendUsername: payload.friendUsername,
          });
          const qrDataUrl = await QRCode.toDataURL(session.uri, { width: 280, margin: 1 });
          sendJson(res, 201, { ...session, qrDataUrl });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (method === "GET" && pathname === "/v1/admin/pair/pending") {
        if (!requireAdmin(req)) {
          sendJson(res, 403, { error: "admin_required" });
          return;
        }
        sendJson(res, 200, { pending: pairing.listPendingClaims() });
        return;
      }

      if (method === "POST" && pathname === "/v1/admin/pair/approve") {
        if (!requireAdmin(req)) {
          sendJson(res, 403, { error: "admin_required" });
          return;
        }
        const payload = parseJsonBody<{
          requestId?: string;
          role?: "owner" | "friend";
          userId?: string;
          friendUsername?: string;
          friendDisplayName?: string;
        }>(rawBody);
        if (!payload?.requestId) {
          sendJson(res, 400, { error: "requestId_required" });
          return;
        }
        const result = pairing.approveClaim(payload.requestId, {
          role: payload.role,
          userId: payload.userId,
          friendUsername: payload.friendUsername,
          friendDisplayName: payload.friendDisplayName,
        });
        if (!result.ok) {
          sendJson(res, result.status, { error: result.error });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          deviceId: result.deviceId,
          role: result.role,
          user: result.user,
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/admin/pair/deny") {
        if (!requireAdmin(req)) {
          sendJson(res, 403, { error: "admin_required" });
          return;
        }
        const payload = parseJsonBody<{ requestId?: string }>(rawBody);
        if (!payload?.requestId) {
          sendJson(res, 400, { error: "requestId_required" });
          return;
        }
        const ok = pairing.denyClaim(payload.requestId);
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      if (method === "GET" && pathname === "/v1/admin/devices") {
        if (!requireAdmin(req)) {
          sendJson(res, 403, { error: "admin_required" });
          return;
        }
        sendJson(res, 200, { devices: store.listDevices(), users: store.listUsers() });
        return;
      }

      const revokeDeviceMatch = /^\/v1\/admin\/devices\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && revokeDeviceMatch) {
        if (!requireAdmin(req)) {
          sendJson(res, 403, { error: "admin_required" });
          return;
        }
        const ok = store.revokeDevice(decodeURIComponent(revokeDeviceMatch[1]));
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      if (method === "POST" && pathname === "/v1/admin/users") {
        if (!requireAdmin(req)) {
          sendJson(res, 403, { error: "admin_required" });
          return;
        }
        const payload = parseJsonBody<{ username?: string; displayName?: string; email?: string; role?: "owner" | "friend" }>(rawBody);
        if (!payload?.username || !payload?.displayName) {
          sendJson(res, 400, { error: "username_and_displayName_required" });
          return;
        }
        try {
          const user = store.createUser({
            username: payload.username,
            displayName: payload.displayName,
            email: payload.email,
            role: payload.role === "owner" ? "owner" : "friend",
          });
          sendJson(res, 201, { user });
        } catch (err) {
          sendJson(res, 409, { error: err instanceof Error ? err.message : "user_exists" });
        }
        return;
      }

      // ---- Authenticated API Routes (/v1/*) ----
      if (pathname.startsWith("/v1/")) {
        const auth = authenticateApi(req);
        // Allow localhost admin convenience if no header provided on loopback in dev/self-host UI
        const effectiveAuth = auth ?? (isLoopbackRequest(req) ? { user: store.getOwnerUser()!, deviceId: null } : null);
        if (!effectiveAuth) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        const { user, deviceId } = effectiveAuth;

        // -- Revocable CalDAV/CardDAV App Passwords & Apple .mobileconfig --
        if (method === "GET" && pathname === "/v1/dav/passwords") {
          sendJson(res, 200, {
            passwords: store.listDavAppPasswords(user.role === "owner" ? undefined : user.id),
            davRootUrl: `${inferPublicBaseUrl(req)}/dav/`,
            principalUrl: `${inferPublicBaseUrl(req)}/dav/principals/${encodeURIComponent(user.username)}/`,
            username: user.username,
          });
          return;
        }

        if (method === "POST" && pathname === "/v1/dav/passwords") {
          const payload = parseJsonBody<{ label?: string; scopes?: string }>(rawBody);
          if (!payload) {
            sendJson(res, 400, { error: "invalid_json" });
            return;
          }
          const created = store.createDavAppPassword({
            userId: user.id,
            deviceId,
            label: payload.label || "CalDAV/CardDAV App",
            scopes: payload.scopes || "caldav,carddav",
          });
          sendJson(res, 201, {
            ...created,
            davRootUrl: `${inferPublicBaseUrl(req)}/dav/`,
            principalUrl: `${inferPublicBaseUrl(req)}/dav/principals/${encodeURIComponent(user.username)}/`,
          });
          return;
        }

        const davPassDelMatch = /^\/v1\/dav\/passwords\/([^/]+)$/.exec(pathname);
        if (method === "DELETE" && davPassDelMatch) {
          const ok = store.revokeDavAppPassword(
            decodeURIComponent(davPassDelMatch[1]),
            user.role === "owner" ? undefined : user.id,
          );
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }

        if (method === "POST" && pathname === "/v1/dav/mobileconfig") {
          const payload = parseJsonBody<{ label?: string; baseUrl?: string }>(rawBody) ?? {};
          const created = store.createDavAppPassword({
            userId: user.id,
            deviceId,
            label: payload.label || "Apple iOS/macOS (.mobileconfig)",
            scopes: "caldav,carddav",
          });
          const baseUrl = payload.baseUrl?.trim() || inferPublicBaseUrl(req);
          const xml = buildAppleMobileConfig({
            serverName: config.serverName,
            baseUrl,
            username: user.username,
            password: created.password,
          });
          const buf = Buffer.from(xml, "utf8");
          res.writeHead(200, {
            "Content-Type": "application/x-apple-aspen-config; charset=utf-8",
            "Content-Disposition": `attachment; filename="agenda-${user.username}.mobileconfig"`,
            "X-Agenda-Dav-Password-Id": created.record.id,
            "Content-Length": String(buf.length),
          });
          res.end(buf);
          return;
        }

        // -- Calendars CRUD, Shares & ICS Import/Export --
        if (method === "GET" && pathname === "/v1/calendars") {
          const calendars = store.listCalendarsForUser(user.id);
          sendJson(res, 200, {
            calendars,
            virtualCalendars: [
              { id: "virtual-birthdays", name: "Aniversários", color: "#EC4899", readOnly: true },
              ...(user.role === "owner"
                ? [{ id: "virtual-caderno", name: "Tarefas (Caderno)", color: "#F59E0B", readOnly: true }]
                : []),
            ],
          });
          return;
        }

        if (method === "POST" && pathname === "/v1/calendars") {
          const payload = parseJsonBody<{
            name?: string;
            description?: string;
            color?: string;
            timezone?: string;
            slug?: string;
          }>(rawBody);
          if (!payload?.name?.trim()) {
            sendJson(res, 400, { error: "name_required" });
            return;
          }
          const calendar = store.createCalendar({
            ownerId: user.id,
            name: payload.name,
            slug: payload.slug,
            description: payload.description,
            color: payload.color,
            timezone: payload.timezone,
          });
          sendJson(res, 201, { calendar });
          return;
        }

        const calIdMatch = /^\/v1\/calendars\/([^/]+)$/.exec(pathname);
        if (calIdMatch) {
          const calId = decodeURIComponent(calIdMatch[1]);
          const perm = store.getCalendarPermission(calId, user.id);
          if (!perm) {
            sendJson(res, 404, { error: "calendar_not_found" });
            return;
          }
          if (method === "PATCH") {
            if (perm !== "owner") {
              sendJson(res, 403, { error: "owner_required" });
              return;
            }
            const payload = parseJsonBody<{ name?: string; description?: string; color?: string; timezone?: string }>(rawBody);
            if (!payload) {
              sendJson(res, 400, { error: "invalid_json" });
              return;
            }
            const calendar = store.updateCalendar(calId, payload);
            sendJson(res, 200, { calendar });
            return;
          }
          if (method === "DELETE") {
            if (perm !== "owner") {
              sendJson(res, 403, { error: "owner_required" });
              return;
            }
            const ok = store.deleteCalendar(calId);
            sendJson(res, ok ? 200 : 404, { ok });
            return;
          }
        }

        const calExportMatch = /^\/v1\/calendars\/([^/]+)\/export\.ics$/.exec(pathname);
        if (method === "GET" && calExportMatch) {
          const calId = decodeURIComponent(calExportMatch[1]);
          const perm = store.getCalendarPermission(calId, user.id);
          if (!perm) {
            sendJson(res, 404, { error: "calendar_not_found" });
            return;
          }
          const cal = store.getCalendarById(calId)!;
          const ics = serializeCalendarToIcs(cal.name, store.listEventsByCalendar(cal.id));
          const buf = Buffer.from(ics, "utf8");
          res.writeHead(200, {
            "Content-Type": "text/calendar; charset=utf-8",
            "Content-Disposition": `attachment; filename="${cal.slug}.ics"`,
            "Content-Length": String(buf.length),
          });
          res.end(buf);
          return;
        }

        const calImportMatch = /^\/v1\/calendars\/([^/]+)\/import\.ics$/.exec(pathname);
        if (method === "POST" && calImportMatch) {
          const calId = decodeURIComponent(calImportMatch[1]);
          const perm = store.getCalendarPermission(calId, user.id);
          if (!perm || perm === "read") {
            sendJson(res, perm ? 403 : 404, { error: perm ? "read_only_calendar" : "calendar_not_found" });
            return;
          }
          const parsed = parseIcs(rawBody);
          if (parsed.length === 0) {
            sendJson(res, 400, { error: "no_events_in_ics" });
            return;
          }
          const imported = parsed.map((ev) =>
            store.upsertEvent({
              calendarId: calId,
              ...ev,
              rawIcs: serializeEventToIcs(ev),
            }).event,
          );
          sendJson(res, 200, { importedCount: imported.length, events: imported });
          return;
        }

        // Calendar Shares
        const calSharesMatch = /^\/v1\/calendars\/([^/]+)\/shares$/.exec(pathname);
        if (calSharesMatch) {
          const calId = decodeURIComponent(calSharesMatch[1]);
          const perm = store.getCalendarPermission(calId, user.id);
          if (perm !== "owner") {
            sendJson(res, perm ? 403 : 404, { error: perm ? "owner_required" : "calendar_not_found" });
            return;
          }
          if (method === "GET") {
            sendJson(res, 200, { shares: store.listCalendarShares(calId) });
            return;
          }
          if (method === "POST") {
            const payload = parseJsonBody<{
              username?: string;
              displayName?: string;
              permission?: "read" | "write";
            }>(rawBody);
            if (!payload?.username?.trim()) {
              sendJson(res, 400, { error: "username_required" });
              return;
            }
            const targetUser =
              store.getUserByUsername(payload.username.trim().toLowerCase()) ??
              store.createUser({
                username: payload.username.trim().toLowerCase(),
                displayName: payload.displayName?.trim() || payload.username.trim(),
                role: "friend",
              });
            const share = store.shareCalendar(
              calId,
              targetUser.id,
              payload.permission === "write" ? "write" : "read",
            );
            sendJson(res, 201, { share, user: targetUser });
            return;
          }
        }

        const calShareDelMatch = /^\/v1\/calendars\/([^/]+)\/shares\/([^/]+)$/.exec(pathname);
        if (method === "DELETE" && calShareDelMatch) {
          const calId = decodeURIComponent(calShareDelMatch[1]);
          if (store.getCalendarPermission(calId, user.id) !== "owner") {
            sendJson(res, 403, { error: "owner_required" });
            return;
          }
          const ok = store.removeCalendarShare(calId, decodeURIComponent(calShareDelMatch[2]));
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }

        // -- Events CRUD, Recurrence Expansion & ICS Invites --
        if (method === "GET" && pathname === "/v1/events") {
          const from = urlObj.searchParams.get("from") || new Date(Date.now() - 30 * 86400_000).toISOString();
          const to = urlObj.searchParams.get("to") || new Date(Date.now() + 60 * 86400_000).toISOString();
          const calendarIdFilter = urlObj.searchParams.get("calendarId");
          const includeBirthdays = urlObj.searchParams.get("includeBirthdays") !== "0";
          const includeTasks = urlObj.searchParams.get("includeTasks") !== "0";

          const calendars = store.listCalendarsForUser(user.id);
          const occurrences: ExpandedOccurrence[] = [];

          for (const cal of calendars) {
            if (calendarIdFilter && cal.id !== calendarIdFilter) continue;
            const events = store.listEventsByCalendar(cal.id);
            const readOnly = cal.permission === "read";
            for (const ev of events) {
              occurrences.push(
                ...expandEventOccurrences(ev, from, to, {
                  calendarName: cal.name,
                  calendarColor: cal.color,
                  source: "event",
                  readOnly,
                }),
              );
            }
          }

          if (includeBirthdays && (!calendarIdFilter || calendarIdFilter === "virtual-birthdays")) {
            for (const contact of store.listContactsForUser(user.id)) {
              const bdayEvent = buildBirthdayEventFromContact(contact);
              if (bdayEvent) {
                occurrences.push(
                  ...expandEventOccurrences(bdayEvent, from, to, {
                    calendarName: "Aniversários",
                    calendarColor: "#EC4899",
                    source: "birthday",
                    readOnly: true,
                  }),
                );
              }
            }
          }

          if (includeTasks && user.role === "owner" && (!calendarIdFilter || calendarIdFilter === "virtual-caderno")) {
            for (const task of store.listCadernoTasks()) {
              const taskEv = buildEventFromCadernoTask(task);
              occurrences.push(
                ...expandEventOccurrences(taskEv, from, to, {
                  calendarName: "Tarefas (Caderno)",
                  calendarColor: "#F59E0B",
                  source: "caderno",
                  readOnly: true,
                }),
              );
            }
          }

          occurrences.sort((a, b) => a.start.localeCompare(b.start));
          sendJson(res, 200, { from, to, occurrences });
          return;
        }

        if (method === "POST" && pathname === "/v1/events") {
          const payload = parseJsonBody<{
            calendarId?: string;
            uid?: string;
            summary?: string;
            description?: string;
            location?: string;
            dtstart?: string;
            dtend?: string;
            allDay?: boolean;
            timezone?: string;
            rrule?: string | null;
            exdates?: string[];
            alarms?: EventAlarm[];
            attendees?: EventAttendee[];
            status?: "CONFIRMED" | "TENTATIVE" | "CANCELLED";
          }>(rawBody);
          if (!payload?.calendarId || !payload?.summary?.trim() || !payload?.dtstart || !payload?.dtend) {
            sendJson(res, 400, { error: "calendarId_summary_dtstart_dtend_required" });
            return;
          }
          const perm = store.getCalendarPermission(payload.calendarId, user.id);
          if (!perm || perm === "read") {
            sendJson(res, perm ? 403 : 404, { error: perm ? "read_only_calendar" : "calendar_not_found" });
            return;
          }
          const uid = payload.uid || `${randomUUID()}@agenda.suite`;
          const eventInput = {
            calendarId: payload.calendarId,
            uid,
            summary: payload.summary.trim(),
            description: payload.description ?? "",
            location: payload.location ?? "",
            dtstart: new Date(payload.dtstart).toISOString(),
            dtend: new Date(payload.dtend).toISOString(),
            allDay: Boolean(payload.allDay),
            timezone: payload.timezone || "America/Sao_Paulo",
            rrule: payload.rrule?.trim() || null,
            exdates: payload.exdates ?? [],
            alarms: payload.alarms ?? [],
            attendees: payload.attendees ?? [],
            organizer: user.email,
            status: payload.status ?? "CONFIRMED",
          };
          const { event } = store.upsertEvent({
            ...eventInput,
            rawIcs: serializeEventToIcs(eventInput),
          });
          sendJson(res, 201, { event });
          return;
        }

        const eventInviteMatch = /^\/v1\/events\/([^/]+)\/invite\.ics$/.exec(pathname);
        if (method === "GET" && eventInviteMatch) {
          const ev = store.getEventById(decodeURIComponent(eventInviteMatch[1]));
          if (!ev || !store.getCalendarPermission(ev.calendarId, user.id)) {
            sendJson(res, 404, { error: "event_not_found" });
            return;
          }
          const methodParam = urlObj.searchParams.get("method")?.toUpperCase() === "CANCEL" ? "CANCEL" : "REQUEST";
          const inviteIcs = serializeEventToIcs(ev, { method: methodParam });
          const buf = Buffer.from(inviteIcs, "utf8");
          res.writeHead(200, {
            "Content-Type": `text/calendar; charset=utf-8; method=${methodParam}`,
            "Content-Disposition": `attachment; filename="invite-${ev.uid}.ics"`,
            "Content-Length": String(buf.length),
          });
          res.end(buf);
          return;
        }

        const eventIdMatch = /^\/v1\/events\/([^/]+)$/.exec(pathname);
        if (eventIdMatch) {
          const eventId = decodeURIComponent(eventIdMatch[1]);
          const existing = store.getEventById(eventId);
          if (!existing) {
            sendJson(res, 404, { error: "event_not_found" });
            return;
          }
          const perm = store.getCalendarPermission(existing.calendarId, user.id);
          if (!perm) {
            sendJson(res, 403, { error: "forbidden" });
            return;
          }
          if (method === "GET") {
            sendJson(res, 200, { event: existing });
            return;
          }
          if (perm === "read") {
            sendJson(res, 403, { error: "read_only_calendar" });
            return;
          }
          if (method === "PATCH") {
            const patch = parseJsonBody<Partial<typeof existing>>(rawBody);
            if (!patch) {
              sendJson(res, 400, { error: "invalid_json" });
              return;
            }
            const merged = {
              calendarId: existing.calendarId,
              uid: existing.uid,
              summary: patch.summary ?? existing.summary,
              description: patch.description ?? existing.description,
              location: patch.location ?? existing.location,
              dtstart: patch.dtstart ? new Date(patch.dtstart).toISOString() : existing.dtstart,
              dtend: patch.dtend ? new Date(patch.dtend).toISOString() : existing.dtend,
              allDay: patch.allDay ?? existing.allDay,
              timezone: patch.timezone ?? existing.timezone,
              rrule: patch.rrule !== undefined ? patch.rrule : existing.rrule,
              exdates: patch.exdates ?? existing.exdates,
              alarms: patch.alarms ?? existing.alarms,
              attendees: patch.attendees ?? existing.attendees,
              organizer: existing.organizer,
              status: patch.status ?? existing.status,
              sequence: existing.sequence + 1,
            };
            const { event } = store.upsertEvent({
              ...merged,
              rawIcs: serializeEventToIcs(merged),
            });
            sendJson(res, 200, { event });
            return;
          }
          if (method === "DELETE") {
            const ok = store.deleteEventById(existing.id);
            sendJson(res, ok ? 200 : 404, { ok });
            return;
          }
        }

        // -- Contacts CRUD & vCard .vcf Import/Export --
        if (method === "GET" && pathname === "/v1/contacts") {
          const q = (urlObj.searchParams.get("q") || "").trim().toLowerCase();
          const group = (urlObj.searchParams.get("group") || "").trim().toLowerCase();
          let contacts = store.listContactsForUser(user.id);
          if (q) {
            contacts = contacts.filter(
              (c) =>
                c.fullName.toLowerCase().includes(q) ||
                c.org.toLowerCase().includes(q) ||
                c.emails.some((e) => e.value.toLowerCase().includes(q)) ||
                c.phones.some((p) => p.value.toLowerCase().includes(q)),
            );
          }
          if (group) {
            contacts = contacts.filter((c) => c.groups.some((g) => g.toLowerCase() === group));
          }
          const groups = [...new Set(store.listContactsForUser(user.id).flatMap((c) => c.groups))].sort();
          sendJson(res, 200, { contacts, groups });
          return;
        }

        if (method === "POST" && pathname === "/v1/contacts") {
          const payload = parseJsonBody<{
            fullName?: string;
            givenName?: string;
            familyName?: string;
            nickname?: string;
            org?: string;
            title?: string;
            emails?: Array<{ type: string; value: string }>;
            phones?: Array<{ type: string; value: string }>;
            addresses?: Array<{
              type: string;
              street?: string;
              city?: string;
              region?: string;
              postalCode?: string;
              country?: string;
            }>;
            birthday?: string | null;
            groups?: string[];
            note?: string;
            photoDataUri?: string | null;
          }>(rawBody);
          if (!payload?.fullName?.trim()) {
            sendJson(res, 400, { error: "fullName_required" });
            return;
          }
          const book = store.listAddressBooksForUser(user.id)[0] ?? store.createAddressBook({ ownerId: user.id, name: "Contatos", isDefault: true });
          const uid = `${randomUUID()}@agenda.suite`;
          const contactInput = {
            addressBookId: book.id,
            uid,
            fullName: payload.fullName.trim(),
            givenName: payload.givenName ?? "",
            familyName: payload.familyName ?? "",
            nickname: payload.nickname ?? "",
            org: payload.org ?? "",
            title: payload.title ?? "",
            emails: payload.emails ?? [],
            phones: payload.phones ?? [],
            addresses: payload.addresses ?? [],
            birthday: payload.birthday ?? null,
            groups: payload.groups ?? [],
            note: payload.note ?? "",
            photoDataUri: payload.photoDataUri ?? null,
          };
          const { contact } = store.upsertContact({
            ...contactInput,
            rawVcf: serializeContactToVcf(contactInput),
          });
          sendJson(res, 201, { contact });
          return;
        }

        if (method === "GET" && pathname === "/v1/contacts/export.vcf") {
          const vcf = serializeContactsToVcf(store.listContactsForUser(user.id));
          const buf = Buffer.from(vcf, "utf8");
          res.writeHead(200, {
            "Content-Type": "text/vcard; charset=utf-8",
            "Content-Disposition": `attachment; filename="agenda-${user.username}-contacts.vcf"`,
            "Content-Length": String(buf.length),
          });
          res.end(buf);
          return;
        }

        if (method === "POST" && pathname === "/v1/contacts/import.vcf") {
          const cards = parseVcf(rawBody);
          if (cards.length === 0) {
            sendJson(res, 400, { error: "no_vcards_found" });
            return;
          }
          const book = store.listAddressBooksForUser(user.id)[0] ?? store.createAddressBook({ ownerId: user.id, name: "Contatos", isDefault: true });
          const imported = cards.map((card) =>
            store.upsertContact({
              addressBookId: book.id,
              ...card,
              rawVcf: serializeContactToVcf(card),
            }).contact,
          );
          sendJson(res, 200, { importedCount: imported.length, contacts: imported });
          return;
        }

        const contactIdMatch = /^\/v1\/contacts\/([^/]+)$/.exec(pathname);
        if (contactIdMatch) {
          const contactId = decodeURIComponent(contactIdMatch[1]);
          const existing = store.getContactById(contactId);
          if (!existing) {
            sendJson(res, 404, { error: "contact_not_found" });
            return;
          }
          const book = store.getAddressBookById(existing.addressBookId);
          if (!book || book.ownerId !== user.id) {
            sendJson(res, 403, { error: "forbidden" });
            return;
          }
          if (method === "GET") {
            sendJson(res, 200, { contact: existing });
            return;
          }
          if (method === "PATCH") {
            const patch = parseJsonBody<Partial<typeof existing>>(rawBody);
            if (!patch) {
              sendJson(res, 400, { error: "invalid_json" });
              return;
            }
            const merged = {
              addressBookId: existing.addressBookId,
              uid: existing.uid,
              fullName: patch.fullName ?? existing.fullName,
              givenName: patch.givenName ?? existing.givenName,
              familyName: patch.familyName ?? existing.familyName,
              nickname: patch.nickname ?? existing.nickname,
              org: patch.org ?? existing.org,
              title: patch.title ?? existing.title,
              emails: patch.emails ?? existing.emails,
              phones: patch.phones ?? existing.phones,
              addresses: patch.addresses ?? existing.addresses,
              birthday: patch.birthday !== undefined ? patch.birthday : existing.birthday,
              groups: patch.groups ?? existing.groups,
              note: patch.note ?? existing.note,
              photoDataUri: patch.photoDataUri !== undefined ? patch.photoDataUri : existing.photoDataUri,
            };
            const { contact } = store.upsertContact({
              ...merged,
              rawVcf: serializeContactToVcf(merged),
            });
            sendJson(res, 200, { contact });
            return;
          }
          if (method === "DELETE") {
            const ok = store.deleteContactById(existing.id);
            sendJson(res, ok ? 200 : 404, { ok });
            return;
          }
        }

        // -- Caderno Tasks Integration Feed --
        if (pathname === "/v1/integrations/caderno/tasks") {
          if (user.role !== "owner") {
            sendJson(res, 403, { error: "owner_required" });
            return;
          }
          if (method === "GET") {
            sendJson(res, 200, {
              configuredCadernoUrl: Boolean(config.cadernoUrl),
              tasks: store.listCadernoTasks(),
            });
            return;
          }
          if (method === "POST") {
            const payload = parseJsonBody<{
              tasks?: Array<{
                externalId: string;
                title: string;
                notes?: string;
                dueAt: string;
                completed?: boolean;
                priority?: "low" | "normal" | "high";
                sourceUrl?: string;
              }>;
            }>(rawBody);
            if (!payload?.tasks || !Array.isArray(payload.tasks)) {
              sendJson(res, 400, { error: "tasks_array_required" });
              return;
            }
            const synced = payload.tasks
              .filter((t) => t.externalId && t.title && t.dueAt)
              .map((t) => store.upsertCadernoTask(t));
            sendJson(res, 200, { syncedCount: synced.length, tasks: synced });
            return;
          }
        }

        if (method === "POST" && pathname === "/v1/integrations/caderno/sync") {
          if (user.role !== "owner") {
            sendJson(res, 403, { error: "owner_required" });
            return;
          }
          if (!config.cadernoUrl) {
            sendJson(res, 200, { ok: false, message: "CADERNO_URL not configured", tasks: store.listCadernoTasks() });
            return;
          }
          try {
            const resp = await fetch(`${config.cadernoUrl}/v1/tasks?due=all`, {
              headers: config.cadernoToken ? { Authorization: `Bearer ${config.cadernoToken}` } : {},
              signal: AbortSignal.timeout(10_000),
              redirect: "error",
            });
            if (!resp.ok) {
              sendJson(res, 502, { error: `caderno_upstream_${resp.status}` });
              return;
            }
            const data = (await resp.json()) as { tasks?: Array<Record<string, unknown>> };
            if (!Array.isArray(data.tasks)) {
              sendJson(res, 502, { error: "invalid_caderno_tasks" });
              return;
            }
            const synced = store.replaceCadernoTasks(data.tasks.flatMap((task) =>
              task && typeof task.id === "string" && typeof task.text === "string" &&
              typeof task.dueDate === "string" && Number.isFinite(Date.parse(task.dueDate))
                ? [{
                    externalId: task.id,
                    title: task.text,
                    notes: typeof task.noteTitle === "string" ? task.noteTitle : "",
                    dueAt: task.dueDate,
                    completed: task.completed === true,
                    priority: task.priority === "low" || task.priority === "high" ? task.priority : "normal",
                  }]
                : [],
            ));
            sendJson(res, 200, { ok: true, syncedCount: synced.length, tasks: synced });
          } catch (err) {
            sendJson(res, 502, { error: err instanceof Error ? err.message : "caderno_fetch_failed" });
          }
          return;
        }

        sendJson(res, 404, { error: "not_found" });
        return;
      }

      // 5. Static Web PWA hosting (if web/dist exists)
      if ((method === "GET" || method === "HEAD") && existsSync(config.webDistDir)) {
        const cleanRel = normalize(pathname === "/" ? "/index.html" : pathname).replace(/^(\.\.[/\\])+/, "");
        let filePath = join(config.webDistDir, cleanRel);
        if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
          filePath = join(config.webDistDir, "index.html");
        }
        if (existsSync(filePath)) {
          const ext = extname(filePath);
          const content = readFileSync(filePath);
          res.writeHead(200, {
            "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
            "Content-Length": String(content.length),
          });
          res.end(method === "HEAD" ? undefined : content);
          return;
        }
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : "internal_error" });
    }
  });

  return {
    server,
    store,
    pairing,
    config,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
