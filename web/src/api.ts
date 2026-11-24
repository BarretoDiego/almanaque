import { webHttpsOrigin } from "./pairingClient";
import type {
  CalendarItem,
  CalendarShareItem,
  ConnectionConfig,
  ContactItem,
  DavPasswordItem,
  EventOccurrence,
  PairedDeviceItem,
  PendingPairClaim,
} from "./types";

const STORAGE_KEY = "agenda.connection.v1";

export function loadConnection(): ConnectionConfig | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const connection = JSON.parse(raw) as ConnectionConfig;
    if (connection.mode === "server" && !(
      !connection.token && connection.serverUrl === window.location.origin &&
      ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname)
    )) webHttpsOrigin(connection.serverUrl);
    return connection;
  } catch {
    return null;
  }
}

export function saveConnection(conn: ConnectionConfig | null): void {
  if (!conn) localStorage.removeItem(STORAGE_KEY);
  else localStorage.setItem(STORAGE_KEY, JSON.stringify(conn));
}

export class AgendaApiClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = !token && baseUrl === window.location.origin &&
      ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname)
      ? window.location.origin
      : webHttpsOrigin(baseUrl);
    this.token = token;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  private async reqJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const resp = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      redirect: "error",
      credentials: "omit",
      headers: this.headers({
        ...(init.body && typeof init.body === "string" ? { "Content-Type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      }),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      throw new Error(`HTTP ${resp.status}: ${txt}`);
    }
    return (await resp.json()) as T;
  }

  verifyPair() {
    return this.reqJson<{
      name: string;
      app: string;
      version: string;
      role: "owner" | "friend";
      user: { username: string; displayName: string; email: string };
    }>("/v1/pair");
  }

  listCalendars() {
    return this.reqJson<{ calendars: CalendarItem[] }>("/v1/calendars");
  }

  createCalendar(input: { name: string; color: string; description?: string }) {
    return this.reqJson<{ calendar: CalendarItem }>("/v1/calendars", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  listEvents(from: string, to: string, includeBirthdays = true, includeTasks = true) {
    const q = new URLSearchParams({
      from,
      to,
      includeBirthdays: includeBirthdays ? "1" : "0",
      includeTasks: includeTasks ? "1" : "0",
    });
    return this.reqJson<{ occurrences: EventOccurrence[] }>(`/v1/events?${q.toString()}`);
  }

  createEvent(input: {
    calendarId: string;
    summary: string;
    description?: string;
    location?: string;
    dtstart: string;
    dtend: string;
    allDay?: boolean;
    timezone?: string;
    rrule?: string | null;
    alarms?: Array<{ triggerMinutesBefore: number; action: "DISPLAY" | "AUDIO" }>;
    attendees?: Array<{ email: string; name?: string }>;
  }) {
    return this.reqJson<{ event: { id: string } }>("/v1/events", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  deleteEvent(eventId: string) {
    return this.reqJson<{ ok: boolean }>(`/v1/events/${encodeURIComponent(eventId)}`, { method: "DELETE" });
  }

  async downloadCalendarIcs(calendarId: string): Promise<string> {
    const resp = await fetch(`${this.baseUrl}/v1/calendars/${encodeURIComponent(calendarId)}/export.ics`, {
      headers: this.headers(),
    });
    if (!resp.ok) throw new Error(`Falha ao exportar .ics (${resp.status})`);
    return resp.text();
  }

  async importCalendarIcs(calendarId: string, icsText: string) {
    const resp = await fetch(`${this.baseUrl}/v1/calendars/${encodeURIComponent(calendarId)}/import.ics`, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: this.headers({ "Content-Type": "text/calendar; charset=utf-8" }),
      body: icsText,
    });
    if (!resp.ok) throw new Error(`Falha ao importar .ics (${resp.status})`);
    return (await resp.json()) as { importedCount: number };
  }

  async downloadEventInviteIcs(eventId: string): Promise<string> {
    const resp = await fetch(`${this.baseUrl}/v1/events/${encodeURIComponent(eventId)}/invite.ics`, {
      headers: this.headers(),
    });
    if (!resp.ok) throw new Error(`Falha ao gerar convite .ics (${resp.status})`);
    return resp.text();
  }

  listShares(calendarId: string) {
    return this.reqJson<{ shares: CalendarShareItem[] }>(`/v1/calendars/${encodeURIComponent(calendarId)}/shares`);
  }

  addShare(calendarId: string, input: { username: string; displayName?: string; permission: "read" | "write" }) {
    return this.reqJson<{ share: CalendarShareItem }>(`/v1/calendars/${encodeURIComponent(calendarId)}/shares`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  removeShare(calendarId: string, shareId: string) {
    return this.reqJson<{ ok: boolean }>(
      `/v1/calendars/${encodeURIComponent(calendarId)}/shares/${encodeURIComponent(shareId)}`,
      { method: "DELETE" },
    );
  }

  listContacts(q = "", group = "") {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (group) params.set("group", group);
    return this.reqJson<{ contacts: ContactItem[]; groups: string[] }>(`/v1/contacts?${params.toString()}`);
  }

  createContact(input: Partial<ContactItem> & { fullName: string }) {
    return this.reqJson<{ contact: ContactItem }>("/v1/contacts", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  updateContact(contactId: string, input: Partial<ContactItem>) {
    return this.reqJson<{ contact: ContactItem }>(`/v1/contacts/${encodeURIComponent(contactId)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }

  deleteContact(contactId: string) {
    return this.reqJson<{ ok: boolean }>(`/v1/contacts/${encodeURIComponent(contactId)}`, { method: "DELETE" });
  }

  async exportContactsVcf(): Promise<string> {
    const resp = await fetch(`${this.baseUrl}/v1/contacts/export.vcf`, { headers: this.headers(), redirect: "error", credentials: "omit" });
    if (!resp.ok) throw new Error(`Falha ao exportar .vcf (${resp.status})`);
    return resp.text();
  }

  async importContactsVcf(vcfText: string) {
    const resp = await fetch(`${this.baseUrl}/v1/contacts/import.vcf`, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: this.headers({ "Content-Type": "text/vcard; charset=utf-8" }),
      body: vcfText,
    });
    if (!resp.ok) throw new Error(`Falha ao importar .vcf (${resp.status})`);
    return (await resp.json()) as { importedCount: number };
  }

  listDavPasswords() {
    return this.reqJson<{
      passwords: DavPasswordItem[];
      davRootUrl: string;
      principalUrl: string;
      username: string;
    }>("/v1/dav/passwords");
  }

  createDavPassword(label: string) {
    return this.reqJson<{
      record: DavPasswordItem;
      password: string;
      davRootUrl: string;
      principalUrl: string;
    }>("/v1/dav/passwords", {
      method: "POST",
      body: JSON.stringify({ label }),
    });
  }

  revokeDavPassword(id: string) {
    return this.reqJson<{ ok: boolean }>(`/v1/dav/passwords/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async downloadAppleMobileConfig(label: string): Promise<string> {
    const resp = await fetch(`${this.baseUrl}/v1/dav/mobileconfig`, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ label }),
    });
    if (!resp.ok) throw new Error(`Falha ao gerar .mobileconfig (${resp.status})`);
    return resp.text();
  }

  startPairingSession() {
    return this.reqJson<{ secret: string; uri: string; qrDataUrl: string; expiresInSec: number }>(
      "/v1/admin/pair/start",
      { method: "POST", body: JSON.stringify({}) },
    );
  }

  listPendingClaims() {
    return this.reqJson<{ pending: PendingPairClaim[] }>("/v1/admin/pair/pending");
  }

  approveClaim(requestId: string, role: "owner" | "friend" = "owner") {
    return this.reqJson<{ ok: boolean }>("/v1/admin/pair/approve", {
      method: "POST",
      body: JSON.stringify({ requestId, role }),
    });
  }

  denyClaim(requestId: string) {
    return this.reqJson<{ ok: boolean }>("/v1/admin/pair/deny", {
      method: "POST",
      body: JSON.stringify({ requestId }),
    });
  }

  listDevices() {
    return this.reqJson<{ devices: PairedDeviceItem[] }>("/v1/admin/devices");
  }

  revokeDevice(deviceId: string) {
    return this.reqJson<{ ok: boolean }>(`/v1/admin/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
  }
}
