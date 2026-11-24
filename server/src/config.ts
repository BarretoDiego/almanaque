import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_VERSION = "0.1.0";

export interface AgendaConfig {
  host: string;
  port: number;
  dataDir: string;
  serverName: string;
  publicUrl: string | null;
  lanUrl: string | null;
  lanCertFp: string | null;
  ownerUsername: string;
  ownerName: string;
  ownerEmail: string;
  cadernoUrl: string | null;
  cadernoToken: string | null;
  demoMode: boolean;
  webDistDir: string;
}

export function loadConfig(overrides: Partial<AgendaConfig> = {}): AgendaConfig {
  const host = overrides.host ?? process.env.AGENDA_HOST ?? "127.0.0.1";
  const port = overrides.port ?? Number(process.env.AGENDA_PORT ?? "4550");
  const dataDir = resolve(overrides.dataDir ?? process.env.AGENDA_DATA_DIR ?? "./data");
  const serverName = (overrides.serverName ?? process.env.AGENDA_SERVER_NAME ?? "Agenda HomeLab").trim();
  const publicUrl = (overrides.publicUrl ?? process.env.AGENDA_PUBLIC_URL ?? "").trim().replace(/\/$/, "") || null;
  const lanUrl = (overrides.lanUrl ?? process.env.AGENDA_LAN_URL ?? "").trim().replace(/\/$/, "") || null;
  const lanCertFp = (overrides.lanCertFp ?? process.env.AGENDA_LAN_CERT_FP ?? "").trim().toLowerCase() || null;
  const ownerUsername = (overrides.ownerUsername ?? process.env.AGENDA_OWNER_USERNAME ?? "owner").trim().toLowerCase();
  const ownerName = (overrides.ownerName ?? process.env.AGENDA_OWNER_NAME ?? "Owner").trim();
  const ownerEmail = (overrides.ownerEmail ?? process.env.AGENDA_OWNER_EMAIL ?? "owner@agenda.local").trim();
  const cadernoUrl = (overrides.cadernoUrl ?? process.env.CADERNO_URL ?? "").trim().replace(/\/$/, "") || null;
  const cadernoToken = (overrides.cadernoToken ?? process.env.CADERNO_TOKEN ?? "").trim() || null;
  const demoMode = overrides.demoMode ?? (process.env.DEMO_MODE === "1" || process.env.DEMO_MODE === "true");
  const webDistDir = overrides.webDistDir ?? fileURLToPath(new URL("../../web/dist", import.meta.url));

  return {
    host,
    port,
    dataDir,
    serverName,
    publicUrl,
    lanUrl,
    lanCertFp,
    ownerUsername,
    ownerName,
    ownerEmail,
    cadernoUrl,
    cadernoToken,
    demoMode,
    webDistDir,
  };
}

export function buildSuiteManifest() {
  return {
    suite: "barreto-suite" as const,
    schemaVersion: 1 as const,
    app: "agenda" as const,
    displayName: "Agenda",
    version: APP_VERSION,
    pairing: {
      version: 2 as const,
      scheme: "agenda://pair",
      claimPath: "/v1/pair/claim",
    },
    capabilities: [
      "caldav",
      "carddav",
      "icalendar",
      "vcard",
      "recurrence",
      "reminders",
      "shared-calendars",
      "invites",
      "caderno-tasks-feed",
      "apple-mobileconfig",
    ],
    healthPath: "/healthz",
    license: "AGPL-3.0-or-later",
    minClientVersion: "0.1.0",
    links: {
      repository: "https://github.com/BarretoDiego/agenda",
    },
  };
}
