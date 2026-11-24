import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type UserRole = "owner" | "friend";
export type SharePermission = "read" | "write";

export interface UserRecord {
  id: string;
  username: string;
  displayName: string;
  email: string;
  role: UserRole;
  createdAt: string;
}

export interface DeviceRecord {
  id: string;
  userId: string;
  name: string;
  platform: string;
  role: UserRole;
  tokenHash: string;
  revokedAt: string | null;
  createdAt: string;
  lastSeenAt: string | null;
}

export interface DavAppPasswordRecord {
  id: string;
  userId: string;
  deviceId: string | null;
  label: string;
  username: string;
  secretHash: string;
  scopes: string;
  revokedAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface CalendarRecord {
  id: string;
  ownerId: string;
  ownerUsername?: string;
  slug: string;
  name: string;
  description: string;
  color: string;
  timezone: string;
  ctag: string;
  syncToken: string;
  isDefault: boolean;
  permission?: SharePermission | "owner";
  createdAt: string;
  updatedAt: string;
}

export interface CalendarShareRecord {
  id: string;
  calendarId: string;
  sharedWithUserId: string;
  sharedWithUsername?: string;
  sharedWithDisplayName?: string;
  permission: SharePermission;
  createdAt: string;
}

export interface EventAlarm {
  triggerMinutesBefore: number;
  action: "DISPLAY" | "AUDIO";
  description?: string;
}

export interface EventAttendee {
  email: string;
  name?: string;
  partstat?: "NEEDS-ACTION" | "ACCEPTED" | "DECLINED" | "TENTATIVE";
  role?: "REQ-PARTICIPANT" | "OPT-PARTICIPANT" | "CHAIR";
}

export interface EventRecord {
  id: string;
  calendarId: string;
  uid: string;
  davName?: string;
  summary: string;
  description: string;
  location: string;
  dtstart: string;
  dtend: string;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
  exdates: string[];
  alarms: EventAlarm[];
  attendees: EventAttendee[];
  organizer: string | null;
  status: "CONFIRMED" | "TENTATIVE" | "CANCELLED";
  rawIcs: string;
  etag: string;
  sequence: number;
  createdAt: string;
  updatedAt: string;
}

export interface AddressBookRecord {
  id: string;
  ownerId: string;
  ownerUsername?: string;
  slug: string;
  name: string;
  description: string;
  ctag: string;
  syncToken: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ContactEmail {
  type: string;
  value: string;
}

export interface ContactPhone {
  type: string;
  value: string;
}

export interface ContactAddress {
  type: string;
  street?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
}

export interface ContactRecord {
  id: string;
  addressBookId: string;
  uid: string;
  davName?: string;
  fullName: string;
  givenName: string;
  familyName: string;
  nickname: string;
  org: string;
  title: string;
  emails: ContactEmail[];
  phones: ContactPhone[];
  addresses: ContactAddress[];
  birthday: string | null;
  groups: string[];
  note: string;
  photoDataUri: string | null;
  rawVcf: string;
  etag: string;
  createdAt: string;
  updatedAt: string;
}

export interface CadernoTaskRecord {
  id: string;
  externalId: string;
  title: string;
  notes: string;
  dueAt: string;
  completed: boolean;
  priority: "low" | "normal" | "high";
  sourceUrl: string | null;
  updatedAt: string;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function constantTimeStringEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function makeEtag(payload: string): string {
  return `"${createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 24)}"`;
}

export function makeCtag(): string {
  return `${Date.now()}-${randomBytes(4).toString("hex")}`;
}

export function slugify(input: string, fallback = "default"): string {
  const cleaned = input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

export class AgendaStore {
  public readonly db: DatabaseSync;
  public readonly dataDir: string;
  public readonly devicesJsonPath: string;

  constructor(dataDir: string, ownerDefaults: { username: string; displayName: string; email: string }) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    this.devicesJsonPath = join(dataDir, "devices.json");
    const dbPath = join(dataDir, "agenda.db");
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
    this.ensureOwnerAndDefaults(ownerDefaults);
    this.syncDevicesJson();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        display_name TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'friend')),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'friend')),
        token_hash TEXT UNIQUE NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT
      );

      CREATE TABLE IF NOT EXISTS dav_app_passwords (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
        label TEXT NOT NULL,
        username TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        scopes TEXT NOT NULL DEFAULT 'caldav,carddav',
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );

      CREATE TABLE IF NOT EXISTS calendars (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#3B82F6',
        timezone TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
        ctag TEXT NOT NULL,
        sync_token TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_id, slug)
      );

      CREATE TABLE IF NOT EXISTS calendar_shares (
        id TEXT PRIMARY KEY,
        calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
        shared_with_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
        created_at TEXT NOT NULL,
        UNIQUE(calendar_id, shared_with_user_id)
      );

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
        uid TEXT NOT NULL,
        summary TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        location TEXT NOT NULL DEFAULT '',
        dtstart TEXT NOT NULL,
        dtend TEXT NOT NULL,
        all_day INTEGER NOT NULL DEFAULT 0,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        rrule TEXT,
        exdates_json TEXT NOT NULL DEFAULT '[]',
        alarms_json TEXT NOT NULL DEFAULT '[]',
        attendees_json TEXT NOT NULL DEFAULT '[]',
        organizer TEXT,
        status TEXT NOT NULL DEFAULT 'CONFIRMED',
        raw_ics TEXT NOT NULL,
        etag TEXT NOT NULL,
        sequence INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(calendar_id, uid)
      );

      CREATE INDEX IF NOT EXISTS idx_events_calendar_dtstart ON events(calendar_id, dtstart);

      CREATE TABLE IF NOT EXISTS addressbooks (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        ctag TEXT NOT NULL,
        sync_token TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_id, slug)
      );

      CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY,
        addressbook_id TEXT NOT NULL REFERENCES addressbooks(id) ON DELETE CASCADE,
        uid TEXT NOT NULL,
        full_name TEXT NOT NULL,
        given_name TEXT NOT NULL DEFAULT '',
        family_name TEXT NOT NULL DEFAULT '',
        nickname TEXT NOT NULL DEFAULT '',
        org TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        emails_json TEXT NOT NULL DEFAULT '[]',
        phones_json TEXT NOT NULL DEFAULT '[]',
        addresses_json TEXT NOT NULL DEFAULT '[]',
        birthday TEXT,
        groups_json TEXT NOT NULL DEFAULT '[]',
        note TEXT NOT NULL DEFAULT '',
        photo_data_uri TEXT,
        raw_vcf TEXT NOT NULL,
        etag TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(addressbook_id, uid)
      );

      CREATE INDEX IF NOT EXISTS idx_contacts_book_name ON contacts(addressbook_id, full_name);

      CREATE TABLE IF NOT EXISTS dav_sync_snapshots (
        id INTEGER PRIMARY KEY,
        collection_id TEXT NOT NULL,
        token TEXT NOT NULL,
        members_json TEXT NOT NULL,
        UNIQUE(collection_id, token)
      );

      CREATE TABLE IF NOT EXISTS caderno_tasks_cache (
        id TEXT PRIMARY KEY,
        external_id TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        due_at TEXT NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0,
        priority TEXT NOT NULL DEFAULT 'normal',
        source_url TEXT,
        updated_at TEXT NOT NULL
      );
    `);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of ["events", "contacts"]) {
        const columns = this.db.prepare("PRAGMA table_info(" + table + ")").all();
        if (!columns.some((column) => column.name === "dav_name")) {
          this.db.exec("ALTER TABLE " + table + " ADD COLUMN dav_name TEXT");
        }
      }
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_event_dav_name ON events(calendar_id, COALESCE(dav_name, uid));
        CREATE UNIQUE INDEX IF NOT EXISTS idx_contact_dav_name ON contacts(addressbook_id, COALESCE(dav_name, uid));
        COMMIT;
      `);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getDavSnapshot(collectionId: string, token: string): Array<[string, string]> | null {
    const row = this.db.prepare("SELECT members_json FROM dav_sync_snapshots WHERE collection_id = ? AND token = ?")
      .get(collectionId, token);
    return row ? JSON.parse(String(row.members_json)) as Array<[string, string]> : null;
  }

  saveDavSnapshot(collectionId: string, token: string, members: Array<[string, string]>): void {
    this.db.prepare("INSERT OR IGNORE INTO dav_sync_snapshots (collection_id, token, members_json) VALUES (?, ?, ?)")
      .run(collectionId, token, JSON.stringify(members));
    this.db.prepare(`
      DELETE FROM dav_sync_snapshots WHERE collection_id = ? AND id NOT IN (
        SELECT id FROM dav_sync_snapshots WHERE collection_id = ? ORDER BY id DESC LIMIT 16
      )
    `).run(collectionId, collectionId);
  }

  private ensureOwnerAndDefaults(ownerDefaults: { username: string; displayName: string; email: string }): void {
    const existing = this.getOwnerUser();
    if (!existing) {
      const owner = this.createUser({
        username: ownerDefaults.username,
        displayName: ownerDefaults.displayName,
        email: ownerDefaults.email,
        role: "owner",
      });
      this.createCalendar({
        ownerId: owner.id,
        slug: "pessoal",
        name: "Pessoal",
        description: "Calendário pessoal principal",
        color: "#2563EB",
        timezone: "America/Sao_Paulo",
        isDefault: true,
      });
      this.createAddressBook({
        ownerId: owner.id,
        slug: "contatos",
        name: "Contatos",
        description: "Agenda principal de contatos",
        isDefault: true,
      });
    }
  }

  /** Grava atomicamente devices.json (0600) contendo apenas hashes SHA-256 dos tokens. */
  syncDevicesJson(): void {
    const rows = this.db
      .prepare(
        `SELECT id, user_id, name, platform, role, token_hash, revoked_at, created_at, last_seen_at
         FROM devices ORDER BY created_at ASC`,
      )
      .all() as Record<string, unknown>[];

    const payload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      devices: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        name: r.name,
        platform: r.platform,
        role: r.role,
        tokenHashSha256: r.token_hash,
        revokedAt: r.revoked_at ?? null,
        createdAt: r.created_at,
        lastSeenAt: r.last_seen_at ?? null,
      })),
    };

    const tmpPath = `${this.devicesJsonPath}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore on filesystems that don't support chmod
    }
    renameSync(tmpPath, this.devicesJsonPath);
  }

  // ---- Users ----

  private mapUser(row: Record<string, unknown>): UserRecord {
    return {
      id: String(row.id),
      username: String(row.username),
      displayName: String(row.display_name),
      email: String(row.email),
      role: row.role as UserRole,
      createdAt: String(row.created_at),
    };
  }

  getOwnerUser(): UserRecord | null {
    const row = this.db.prepare(`SELECT * FROM users WHERE role = 'owner' ORDER BY created_at ASC LIMIT 1`).get() as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapUser(row) : null;
  }

  getUserById(id: string): UserRecord | null {
    const row = this.db.prepare(`SELECT * FROM users WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapUser(row) : null;
  }

  getUserByUsername(username: string): UserRecord | null {
    const row = this.db.prepare(`SELECT * FROM users WHERE username = ?`).get(username.toLowerCase()) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapUser(row) : null;
  }

  listUsers(): UserRecord[] {
    const rows = this.db.prepare(`SELECT * FROM users ORDER BY role DESC, created_at ASC`).all() as Record<
      string,
      unknown
    >[];
    return rows.map((r) => this.mapUser(r));
  }

  createUser(input: { username: string; displayName: string; email?: string; role: UserRole }): UserRecord {
    const id = randomUUID();
    const username = slugify(input.username, `user-${id.slice(0, 6)}`);
    const now = new Date().toISOString();
    const email = input.email?.trim() || `${username}@agenda.local`;
    this.db
      .prepare(`INSERT INTO users (id, username, display_name, email, role, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, username, input.displayName.trim() || username, email, input.role, now);
    if (input.role === "friend") {
      // Give friend a default personal addressbook so CardDAV clients don't 404
      this.createAddressBook({
        ownerId: id,
        slug: "contatos",
        name: "Contatos",
        description: "Agenda de contatos",
        isDefault: true,
      });
    }
    return this.getUserById(id)!;
  }

  // ---- Devices & Tokens ----

  private mapDevice(row: Record<string, unknown>): DeviceRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      name: String(row.name),
      platform: String(row.platform),
      role: row.role as UserRole,
      tokenHash: String(row.token_hash),
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      createdAt: String(row.created_at),
      lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
    };
  }

  registerDevice(input: { userId: string; name: string; platform: string; role: UserRole; rawToken: string }): DeviceRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    const tokenHash = sha256Hex(input.rawToken);
    this.db
      .prepare(
        `INSERT INTO devices (id, user_id, name, platform, role, token_hash, revoked_at, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(id, input.userId, input.name, input.platform, input.role, tokenHash, now, now);
    this.syncDevicesJson();
    return this.getDeviceById(id)!;
  }

  getDeviceById(id: string): DeviceRecord | null {
    const row = this.db.prepare(`SELECT * FROM devices WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapDevice(row) : null;
  }

  authenticateBearerToken(rawToken: string): { device: DeviceRecord; user: UserRecord } | null {
    const tokenHash = sha256Hex(rawToken);
    const row = this.db
      .prepare(`SELECT * FROM devices WHERE token_hash = ? AND revoked_at IS NULL`)
      .get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) return null;
    const device = this.mapDevice(row);
    if (!constantTimeStringEquals(device.tokenHash, tokenHash)) return null;
    const user = this.getUserById(device.userId);
    if (!user) return null;
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE devices SET last_seen_at = ? WHERE id = ?`).run(now, device.id);
    return { device: { ...device, lastSeenAt: now }, user };
  }

  listDevices(): Array<Omit<DeviceRecord, "tokenHash"> & { username: string }> {
    const rows = this.db
      .prepare(
        `SELECT d.*, u.username FROM devices d JOIN users u ON u.id = d.user_id ORDER BY d.created_at DESC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      userId: String(r.user_id),
      username: String(r.username),
      name: String(r.name),
      platform: String(r.platform),
      role: r.role as UserRole,
      revokedAt: r.revoked_at ? String(r.revoked_at) : null,
      createdAt: String(r.created_at),
      lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
    }));
  }

  revokeDevice(deviceId: string): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(`UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(now, deviceId);
    if (res.changes > 0) {
      // Also revoke any DAV app passwords bound to this device
      this.db
        .prepare(`UPDATE dav_app_passwords SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`)
        .run(now, deviceId);
      this.syncDevicesJson();
      return true;
    }
    return false;
  }

  // ---- Revocable Per-Device CalDAV / CardDAV App Passwords ----

  private mapDavPassword(row: Record<string, unknown>): DavAppPasswordRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      deviceId: row.device_id ? String(row.device_id) : null,
      label: String(row.label),
      username: String(row.username),
      secretHash: String(row.secret_hash),
      scopes: String(row.scopes),
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      createdAt: String(row.created_at),
      lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    };
  }

  createDavAppPassword(input: {
    userId: string;
    deviceId?: string | null;
    label: string;
    scopes?: string;
  }): { record: Omit<DavAppPasswordRecord, "secretHash">; password: string } {
    const user = this.getUserById(input.userId);
    if (!user) throw new Error("User not found");
    const id = randomUUID();
    const rawHex = randomBytes(16).toString("hex");
    // Human-readable grouped app password (128 bits of entropy)
    const password = `agd-${rawHex.slice(0, 8)}-${rawHex.slice(8, 16)}-${rawHex.slice(16, 24)}-${rawHex.slice(24, 32)}`;
    const secretHash = sha256Hex(password);
    const now = new Date().toISOString();
    const scopes = input.scopes ?? "caldav,carddav";
    this.db
      .prepare(
        `INSERT INTO dav_app_passwords (id, user_id, device_id, label, username, secret_hash, scopes, revoked_at, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      )
      .run(id, user.id, input.deviceId ?? null, input.label.trim() || "CalDAV/CardDAV Device", user.username, secretHash, scopes, now);
    const rec = this.getDavAppPasswordById(id)!;
    const { secretHash: _hidden, ...safe } = rec;
    return { record: safe, password };
  }

  getDavAppPasswordById(id: string): DavAppPasswordRecord | null {
    const row = this.db.prepare(`SELECT * FROM dav_app_passwords WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDavPassword(row) : null;
  }

  listDavAppPasswords(userId?: string): Array<Omit<DavAppPasswordRecord, "secretHash">> {
    const rows = (
      userId
        ? this.db
            .prepare(`SELECT * FROM dav_app_passwords WHERE user_id = ? ORDER BY created_at DESC`)
            .all(userId)
        : this.db.prepare(`SELECT * FROM dav_app_passwords ORDER BY created_at DESC`).all()
    ) as Record<string, unknown>[];
    return rows.map((r) => {
      const { secretHash: _hidden, ...safe } = this.mapDavPassword(r);
      return safe;
    });
  }

  revokeDavAppPassword(id: string, userId?: string): boolean {
    const now = new Date().toISOString();
    const res = userId
      ? this.db
          .prepare(`UPDATE dav_app_passwords SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL`)
          .run(now, id, userId)
      : this.db
          .prepare(`UPDATE dav_app_passwords SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
          .run(now, id);
    return Number(res.changes) > 0;
  }

  authenticateDavBasic(username: string, password: string): { user: UserRecord; appPassword: DavAppPasswordRecord } | null {
    const rows = this.db
      .prepare(`SELECT * FROM dav_app_passwords WHERE username = ? AND revoked_at IS NULL`)
      .all(username.toLowerCase()) as Record<string, unknown>[];
    const candidateHash = sha256Hex(password);
    for (const row of rows) {
      const rec = this.mapDavPassword(row);
      if (constantTimeStringEquals(rec.secretHash, candidateHash)) {
        const user = this.getUserById(rec.userId);
        if (!user) return null;
        const now = new Date().toISOString();
        this.db.prepare(`UPDATE dav_app_passwords SET last_used_at = ? WHERE id = ?`).run(now, rec.id);
        return { user, appPassword: { ...rec, lastUsedAt: now } };
      }
    }
    return null;
  }

  // ---- Calendars & Shares ----

  private mapCalendar(row: Record<string, unknown>): CalendarRecord {
    return {
      id: String(row.id),
      ownerId: String(row.owner_id),
      ownerUsername: row.owner_username ? String(row.owner_username) : undefined,
      slug: String(row.slug),
      name: String(row.name),
      description: String(row.description ?? ""),
      color: String(row.color ?? "#2563EB"),
      timezone: String(row.timezone ?? "America/Sao_Paulo"),
      ctag: String(row.ctag),
      syncToken: String(row.sync_token),
      isDefault: Boolean(row.is_default),
      permission: row.permission ? (row.permission as SharePermission | "owner") : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createCalendar(input: {
    ownerId: string;
    name: string;
    slug?: string;
    description?: string;
    color?: string;
    timezone?: string;
    isDefault?: boolean;
  }): CalendarRecord {
    const id = randomUUID();
    const baseSlug = slugify(input.slug ?? input.name, "calendario");
    let slug = baseSlug;
    let attempt = 1;
    while (
      this.db
        .prepare(`SELECT 1 FROM calendars WHERE owner_id = ? AND slug = ?`)
        .get(input.ownerId, slug)
    ) {
      attempt += 1;
      slug = `${baseSlug}-${attempt}`;
    }
    const now = new Date().toISOString();
    const ctag = makeCtag();
    const syncToken = `https://agenda.suite/sync/${ctag}`;
    this.db
      .prepare(
        `INSERT INTO calendars (id, owner_id, slug, name, description, color, timezone, ctag, sync_token, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
        slug,
        input.name.trim(),
        input.description ?? "",
        input.color ?? "#2563EB",
        input.timezone ?? "America/Sao_Paulo",
        ctag,
        syncToken,
        input.isDefault ? 1 : 0,
        now,
        now,
      );
    return this.getCalendarById(id)!;
  }

  getCalendarById(id: string): CalendarRecord | null {
    const row = this.db
      .prepare(`SELECT c.*, u.username AS owner_username FROM calendars c JOIN users u ON u.id = c.owner_id WHERE c.id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapCalendar(row) : null;
  }

  getCalendarByOwnerAndSlug(ownerId: string, slug: string): CalendarRecord | null {
    const row = this.db
      .prepare(
        `SELECT c.*, u.username AS owner_username FROM calendars c JOIN users u ON u.id = c.owner_id WHERE c.owner_id = ? AND c.slug = ?`,
      )
      .get(ownerId, slug) as Record<string, unknown> | undefined;
    return row ? this.mapCalendar(row) : null;
  }

  listCalendarsForUser(userId: string): CalendarRecord[] {
    const ownRows = this.db
      .prepare(
        `SELECT c.*, u.username AS owner_username, 'owner' AS permission
         FROM calendars c JOIN users u ON u.id = c.owner_id
         WHERE c.owner_id = ? ORDER BY c.is_default DESC, c.created_at ASC`,
      )
      .all(userId) as Record<string, unknown>[];

    const sharedRows = this.db
      .prepare(
        `SELECT c.*, u.username AS owner_username, s.permission AS permission
         FROM calendar_shares s
         JOIN calendars c ON c.id = s.calendar_id
         JOIN users u ON u.id = c.owner_id
         WHERE s.shared_with_user_id = ? ORDER BY c.name ASC`,
      )
      .all(userId) as Record<string, unknown>[];

    return [...ownRows, ...sharedRows].map((r) => this.mapCalendar(r));
  }

  getCalendarPermission(calendarId: string, userId: string): "owner" | "write" | "read" | null {
    const cal = this.getCalendarById(calendarId);
    if (!cal) return null;
    if (cal.ownerId === userId) return "owner";
    const share = this.db
      .prepare(`SELECT permission FROM calendar_shares WHERE calendar_id = ? AND shared_with_user_id = ?`)
      .get(calendarId, userId) as { permission?: SharePermission } | undefined;
    return share?.permission ?? null;
  }

  updateCalendar(
    id: string,
    patch: Partial<{ name: string; description: string; color: string; timezone: string }>,
  ): CalendarRecord | null {
    const existing = this.getCalendarById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const ctag = makeCtag();
    this.db
      .prepare(
        `UPDATE calendars SET name = ?, description = ?, color = ?, timezone = ?, ctag = ?, sync_token = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.description ?? existing.description,
        patch.color ?? existing.color,
        patch.timezone ?? existing.timezone,
        ctag,
        `https://agenda.suite/sync/${ctag}`,
        now,
        id,
      );
    return this.getCalendarById(id);
  }

  touchCalendarCtag(calendarId: string): void {
    const now = new Date().toISOString();
    const ctag = makeCtag();
    this.db
      .prepare(`UPDATE calendars SET ctag = ?, sync_token = ?, updated_at = ? WHERE id = ?`)
      .run(ctag, `https://agenda.suite/sync/${ctag}`, now, calendarId);
  }

  deleteCalendar(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM calendars WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  shareCalendar(calendarId: string, sharedWithUserId: string, permission: SharePermission): CalendarShareRecord {
    const existing = this.db
      .prepare(`SELECT id FROM calendar_shares WHERE calendar_id = ? AND shared_with_user_id = ?`)
      .get(calendarId, sharedWithUserId) as { id?: string } | undefined;
    const now = new Date().toISOString();
    if (existing?.id) {
      this.db
        .prepare(`UPDATE calendar_shares SET permission = ? WHERE id = ?`)
        .run(permission, existing.id);
      return this.listCalendarShares(calendarId).find((s) => s.id === existing.id)!;
    }
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO calendar_shares (id, calendar_id, shared_with_user_id, permission, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, calendarId, sharedWithUserId, permission, now);
    return this.listCalendarShares(calendarId).find((s) => s.id === id)!;
  }

  listCalendarShares(calendarId: string): CalendarShareRecord[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, u.username AS shared_username, u.display_name AS shared_display_name
         FROM calendar_shares s JOIN users u ON u.id = s.shared_with_user_id
         WHERE s.calendar_id = ? ORDER BY s.created_at ASC`,
      )
      .all(calendarId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      calendarId: String(r.calendar_id),
      sharedWithUserId: String(r.shared_with_user_id),
      sharedWithUsername: String(r.shared_username),
      sharedWithDisplayName: String(r.shared_display_name),
      permission: r.permission as SharePermission,
      createdAt: String(r.created_at),
    }));
  }

  removeCalendarShare(calendarId: string, shareId: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM calendar_shares WHERE calendar_id = ? AND id = ?`)
      .run(calendarId, shareId);
    return Number(res.changes) > 0;
  }

  // ---- Events ----

  private mapEvent(row: Record<string, unknown>): EventRecord {
    return {
      id: String(row.id),
      calendarId: String(row.calendar_id),
      uid: String(row.uid),
      davName: row.dav_name == null ? undefined : String(row.dav_name),
      summary: String(row.summary),
      description: String(row.description ?? ""),
      location: String(row.location ?? ""),
      dtstart: String(row.dtstart),
      dtend: String(row.dtend),
      allDay: Boolean(row.all_day),
      timezone: String(row.timezone ?? "UTC"),
      rrule: row.rrule ? String(row.rrule) : null,
      exdates: JSON.parse(String(row.exdates_json ?? "[]")),
      alarms: JSON.parse(String(row.alarms_json ?? "[]")),
      attendees: JSON.parse(String(row.attendees_json ?? "[]")),
      organizer: row.organizer ? String(row.organizer) : null,
      status: (row.status as EventRecord["status"]) ?? "CONFIRMED",
      rawIcs: String(row.raw_ics),
      etag: String(row.etag),
      sequence: Number(row.sequence ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  upsertEvent(input: {
    calendarId: string;
    uid: string;
    davName?: string;
    summary: string;
    description?: string;
    location?: string;
    dtstart: string;
    dtend: string;
    allDay?: boolean;
    timezone?: string;
    rrule?: string | null;
    exdates?: string[];
    alarms?: EventAlarm[];
    attendees?: EventAttendee[];
    organizer?: string | null;
    status?: EventRecord["status"];
    rawIcs: string;
    sequence?: number;
  }): { event: EventRecord; created: boolean } {
    const existing = this.getEventByCalendarAndUid(input.calendarId, input.uid);
    const now = new Date().toISOString();
    const etag = makeEtag(`${input.uid}:${input.rawIcs}:${now}`);

    if (existing) {
      const nextSeq = input.sequence ?? existing.sequence + 1;
      this.db
        .prepare(
          `UPDATE events SET
            summary = ?, description = ?, location = ?, dtstart = ?, dtend = ?,
            all_day = ?, timezone = ?, rrule = ?, exdates_json = ?, alarms_json = ?,
            attendees_json = ?, organizer = ?, status = ?, raw_ics = ?, etag = ?,
            sequence = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.summary,
          input.description ?? "",
          input.location ?? "",
          input.dtstart,
          input.dtend,
          input.allDay ? 1 : 0,
          input.timezone ?? "UTC",
          input.rrule ?? null,
          JSON.stringify(input.exdates ?? []),
          JSON.stringify(input.alarms ?? []),
          JSON.stringify(input.attendees ?? []),
          input.organizer ?? null,
          input.status ?? "CONFIRMED",
          input.rawIcs,
          etag,
          nextSeq,
          now,
          existing.id,
        );
      this.touchCalendarCtag(input.calendarId);
      return { event: this.getEventById(existing.id)!, created: false };
    }

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO events (
          id, calendar_id, uid, dav_name, summary, description, location, dtstart, dtend,
          all_day, timezone, rrule, exdates_json, alarms_json, attendees_json,
          organizer, status, raw_ics, etag, sequence, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.calendarId,
        input.uid,
        input.davName ?? null,
        input.summary,
        input.description ?? "",
        input.location ?? "",
        input.dtstart,
        input.dtend,
        input.allDay ? 1 : 0,
        input.timezone ?? "UTC",
        input.rrule ?? null,
        JSON.stringify(input.exdates ?? []),
        JSON.stringify(input.alarms ?? []),
        JSON.stringify(input.attendees ?? []),
        input.organizer ?? null,
        input.status ?? "CONFIRMED",
        input.rawIcs,
        etag,
        input.sequence ?? 0,
        now,
        now,
      );
    this.touchCalendarCtag(input.calendarId);
    return { event: this.getEventById(id)!, created: true };
  }

  getEventById(id: string): EventRecord | null {
    const row = this.db.prepare(`SELECT * FROM events WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapEvent(row) : null;
  }

  getEventByCalendarAndUid(calendarId: string, uid: string): EventRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM events WHERE calendar_id = ? AND uid = ?`)
      .get(calendarId, uid) as Record<string, unknown> | undefined;
    return row ? this.mapEvent(row) : null;
  }

  listEventsByCalendar(calendarId: string): EventRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM events WHERE calendar_id = ? ORDER BY dtstart ASC`)
      .all(calendarId) as Record<string, unknown>[];
    return rows.map((r) => this.mapEvent(r));
  }

  deleteEventById(id: string): boolean {
    const existing = this.getEventById(id);
    if (!existing) return false;
    const res = this.db.prepare(`DELETE FROM events WHERE id = ?`).run(id);
    if (Number(res.changes) > 0) {
      this.touchCalendarCtag(existing.calendarId);
      return true;
    }
    return false;
  }

  deleteEventByCalendarAndUid(calendarId: string, uid: string): boolean {
    const res = this.db.prepare(`DELETE FROM events WHERE calendar_id = ? AND uid = ?`).run(calendarId, uid);
    if (Number(res.changes) > 0) {
      this.touchCalendarCtag(calendarId);
      return true;
    }
    return false;
  }

  // ---- AddressBooks & Contacts ----

  private mapAddressBook(row: Record<string, unknown>): AddressBookRecord {
    return {
      id: String(row.id),
      ownerId: String(row.owner_id),
      ownerUsername: row.owner_username ? String(row.owner_username) : undefined,
      slug: String(row.slug),
      name: String(row.name),
      description: String(row.description ?? ""),
      ctag: String(row.ctag),
      syncToken: String(row.sync_token),
      isDefault: Boolean(row.is_default),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createAddressBook(input: {
    ownerId: string;
    name: string;
    slug?: string;
    description?: string;
    isDefault?: boolean;
  }): AddressBookRecord {
    const id = randomUUID();
    const slug = slugify(input.slug ?? input.name, "contatos");
    const now = new Date().toISOString();
    const ctag = makeCtag();
    this.db
      .prepare(
        `INSERT INTO addressbooks (id, owner_id, slug, name, description, ctag, sync_token, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.ownerId, slug, input.name, input.description ?? "", ctag, `https://agenda.suite/sync/${ctag}`, input.isDefault ? 1 : 0, now, now);
    return this.getAddressBookById(id)!;
  }

  getAddressBookById(id: string): AddressBookRecord | null {
    const row = this.db
      .prepare(`SELECT a.*, u.username AS owner_username FROM addressbooks a JOIN users u ON u.id = a.owner_id WHERE a.id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapAddressBook(row) : null;
  }

  getAddressBookByOwnerAndSlug(ownerId: string, slug: string): AddressBookRecord | null {
    const row = this.db
      .prepare(
        `SELECT a.*, u.username AS owner_username FROM addressbooks a JOIN users u ON u.id = a.owner_id WHERE a.owner_id = ? AND a.slug = ?`,
      )
      .get(ownerId, slug) as Record<string, unknown> | undefined;
    return row ? this.mapAddressBook(row) : null;
  }

  listAddressBooksForUser(userId: string): AddressBookRecord[] {
    const rows = this.db
      .prepare(
        `SELECT a.*, u.username AS owner_username FROM addressbooks a JOIN users u ON u.id = a.owner_id WHERE a.owner_id = ? ORDER BY a.is_default DESC, a.created_at ASC`,
      )
      .all(userId) as Record<string, unknown>[];
    return rows.map((r) => this.mapAddressBook(r));
  }

  touchAddressBookCtag(addressBookId: string): void {
    const now = new Date().toISOString();
    const ctag = makeCtag();
    this.db
      .prepare(`UPDATE addressbooks SET ctag = ?, sync_token = ?, updated_at = ? WHERE id = ?`)
      .run(ctag, `https://agenda.suite/sync/${ctag}`, now, addressBookId);
  }

  private mapContact(row: Record<string, unknown>): ContactRecord {
    return {
      id: String(row.id),
      addressBookId: String(row.addressbook_id),
      uid: String(row.uid),
      davName: row.dav_name == null ? undefined : String(row.dav_name),
      fullName: String(row.full_name),
      givenName: String(row.given_name ?? ""),
      familyName: String(row.family_name ?? ""),
      nickname: String(row.nickname ?? ""),
      org: String(row.org ?? ""),
      title: String(row.title ?? ""),
      emails: JSON.parse(String(row.emails_json ?? "[]")),
      phones: JSON.parse(String(row.phones_json ?? "[]")),
      addresses: JSON.parse(String(row.addresses_json ?? "[]")),
      birthday: row.birthday ? String(row.birthday) : null,
      groups: JSON.parse(String(row.groups_json ?? "[]")),
      note: String(row.note ?? ""),
      photoDataUri: row.photo_data_uri ? String(row.photo_data_uri) : null,
      rawVcf: String(row.raw_vcf),
      etag: String(row.etag),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  upsertContact(input: {
    addressBookId: string;
    uid: string;
    davName?: string;
    fullName: string;
    givenName?: string;
    familyName?: string;
    nickname?: string;
    org?: string;
    title?: string;
    emails?: ContactEmail[];
    phones?: ContactPhone[];
    addresses?: ContactAddress[];
    birthday?: string | null;
    groups?: string[];
    note?: string;
    photoDataUri?: string | null;
    rawVcf: string;
  }): { contact: ContactRecord; created: boolean } {
    const existing = this.getContactByBookAndUid(input.addressBookId, input.uid);
    const now = new Date().toISOString();
    const etag = makeEtag(`${input.uid}:${input.rawVcf}:${now}`);

    if (existing) {
      this.db
        .prepare(
          `UPDATE contacts SET
            full_name = ?, given_name = ?, family_name = ?, nickname = ?, org = ?, title = ?,
            emails_json = ?, phones_json = ?, addresses_json = ?, birthday = ?, groups_json = ?,
            note = ?, photo_data_uri = ?, raw_vcf = ?, etag = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.fullName,
          input.givenName ?? "",
          input.familyName ?? "",
          input.nickname ?? "",
          input.org ?? "",
          input.title ?? "",
          JSON.stringify(input.emails ?? []),
          JSON.stringify(input.phones ?? []),
          JSON.stringify(input.addresses ?? []),
          input.birthday ?? null,
          JSON.stringify(input.groups ?? []),
          input.note ?? "",
          input.photoDataUri ?? null,
          input.rawVcf,
          etag,
          now,
          existing.id,
        );
      this.touchAddressBookCtag(input.addressBookId);
      return { contact: this.getContactById(existing.id)!, created: false };
    }

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO contacts (
          id, addressbook_id, uid, dav_name, full_name, given_name, family_name, nickname, org, title,
          emails_json, phones_json, addresses_json, birthday, groups_json, note, photo_data_uri,
          raw_vcf, etag, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.addressBookId,
        input.uid,
        input.davName ?? null,
        input.fullName,
        input.givenName ?? "",
        input.familyName ?? "",
        input.nickname ?? "",
        input.org ?? "",
        input.title ?? "",
        JSON.stringify(input.emails ?? []),
        JSON.stringify(input.phones ?? []),
        JSON.stringify(input.addresses ?? []),
        input.birthday ?? null,
        JSON.stringify(input.groups ?? []),
        input.note ?? "",
        input.photoDataUri ?? null,
        input.rawVcf,
        etag,
        now,
        now,
      );
    this.touchAddressBookCtag(input.addressBookId);
    return { contact: this.getContactById(id)!, created: true };
  }

  getContactById(id: string): ContactRecord | null {
    const row = this.db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapContact(row) : null;
  }

  getContactByDavName(addressBookId: string, name: string): ContactRecord | null {
    const row = this.db.prepare("SELECT * FROM contacts WHERE addressbook_id = ? AND COALESCE(dav_name, uid) = ?")
      .get(addressBookId, name) as Record<string, unknown> | undefined;
    return row ? this.mapContact(row) : null;
  }

  getContactByBookAndUid(addressBookId: string, uid: string): ContactRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM contacts WHERE addressbook_id = ? AND uid = ?`)
      .get(addressBookId, uid) as Record<string, unknown> | undefined;
    return row ? this.mapContact(row) : null;
  }

  listContactsByAddressBook(addressBookId: string): ContactRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM contacts WHERE addressbook_id = ? ORDER BY full_name COLLATE NOCASE ASC`)
      .all(addressBookId) as Record<string, unknown>[];
    return rows.map((r) => this.mapContact(r));
  }

  listContactsForUser(userId: string): ContactRecord[] {
    const rows = this.db
      .prepare(
        `SELECT c.* FROM contacts c JOIN addressbooks a ON a.id = c.addressbook_id
         WHERE a.owner_id = ? ORDER BY c.full_name COLLATE NOCASE ASC`,
      )
      .all(userId) as Record<string, unknown>[];
    return rows.map((r) => this.mapContact(r));
  }

  deleteContactById(id: string): boolean {
    const existing = this.getContactById(id);
    if (!existing) return false;
    const res = this.db.prepare(`DELETE FROM contacts WHERE id = ?`).run(id);
    if (Number(res.changes) > 0) {
      this.touchAddressBookCtag(existing.addressBookId);
      return true;
    }
    return false;
  }

  deleteContactByBookAndUid(addressBookId: string, uid: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM contacts WHERE addressbook_id = ? AND uid = ?`)
      .run(addressBookId, uid);
    if (Number(res.changes) > 0) {
      this.touchAddressBookCtag(addressBookId);
      return true;
    }
    return false;
  }

  // ---- Caderno Tasks Feed ----

  private mapCadernoTask(row: Record<string, unknown>): CadernoTaskRecord {
    return {
      id: String(row.id),
      externalId: String(row.external_id),
      title: String(row.title),
      notes: String(row.notes ?? ""),
      dueAt: String(row.due_at),
      completed: Boolean(row.completed),
      priority: (row.priority as CadernoTaskRecord["priority"]) ?? "normal",
      sourceUrl: row.source_url ? String(row.source_url) : null,
      updatedAt: String(row.updated_at),
    };
  }

  upsertCadernoTask(input: {
    externalId: string;
    title: string;
    notes?: string;
    dueAt: string;
    completed?: boolean;
    priority?: "low" | "normal" | "high";
    sourceUrl?: string | null;
  }): CadernoTaskRecord {
    const existing = this.db
      .prepare(`SELECT id FROM caderno_tasks_cache WHERE external_id = ?`)
      .get(input.externalId) as { id?: string } | undefined;
    const now = new Date().toISOString();
    if (existing?.id) {
      this.db
        .prepare(
          `UPDATE caderno_tasks_cache SET title = ?, notes = ?, due_at = ?, completed = ?, priority = ?, source_url = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          input.title,
          input.notes ?? "",
          input.dueAt,
          input.completed ? 1 : 0,
          input.priority ?? "normal",
          input.sourceUrl ?? null,
          now,
          existing.id,
        );
      return this.mapCadernoTask(
        this.db.prepare(`SELECT * FROM caderno_tasks_cache WHERE id = ?`).get(existing.id) as Record<string, unknown>,
      );
    }
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO caderno_tasks_cache (id, external_id, title, notes, due_at, completed, priority, source_url, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.externalId,
        input.title,
        input.notes ?? "",
        input.dueAt,
        input.completed ? 1 : 0,
        input.priority ?? "normal",
        input.sourceUrl ?? null,
        now,
      );
    return this.mapCadernoTask(
      this.db.prepare(`SELECT * FROM caderno_tasks_cache WHERE id = ?`).get(id) as Record<string, unknown>,
    );
  }

  replaceCadernoTasks(tasks: Array<Parameters<AgendaStore["upsertCadernoTask"]>[0]>): CadernoTaskRecord[] {
    const ids = new Set(tasks.map((task) => task.externalId));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const remove = this.db.prepare("DELETE FROM caderno_tasks_cache WHERE external_id = ?");
      for (const cached of this.listCadernoTasks()) {
        if (!ids.has(cached.externalId)) remove.run(cached.externalId);
      }
      const synced = tasks.map((task) => this.upsertCadernoTask(task));
      this.db.exec("COMMIT");
      return synced;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listCadernoTasks(): CadernoTaskRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM caderno_tasks_cache ORDER BY due_at ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapCadernoTask(r));
  }
}
