import { randomUUID } from "node:crypto";
import type { CadernoTaskRecord, ContactRecord, EventAlarm, EventAttendee, EventRecord } from "./db.ts";

export interface ParsedIcsEvent {
  uid: string;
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
  sequence: number;
}

export interface ExpandedOccurrence {
  eventId: string;
  calendarId: string;
  calendarName?: string;
  calendarColor?: string;
  uid: string;
  occurrenceId: string;
  summary: string;
  description: string;
  location: string;
  start: string;
  end: string;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
  alarms: EventAlarm[];
  attendees: EventAttendee[];
  organizer: string | null;
  status: "CONFIRMED" | "TENTATIVE" | "CANCELLED";
  source: "event" | "birthday" | "caderno";
  readOnly?: boolean;
}

export function unfoldLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const unfolded = normalized.replace(/\n[ \t]/g, "");
  return unfolded.split("\n").filter((l) => l.length > 0);
}

export function foldLine(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let start = 0;
  let limit = 75;
  while (start < line.length) {
    let end = start;
    let byteCount = 0;
    while (end < line.length) {
      const ch = line[end];
      const chBytes = Buffer.byteLength(ch, "utf8");
      if (byteCount + chBytes > limit && end > start) break;
      byteCount += chBytes;
      end += 1;
    }
    parts.push((parts.length > 0 ? " " : "") + line.slice(start, end));
    start = end;
    limit = 74;
  }
  return parts.join("\r\n");
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n/g, "\\n")
    .replace(/\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

export function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

interface ContentLine {
  name: string;
  params: Record<string, string>;
  value: string;
}

function parseContentLine(line: string): ContentLine | null {
  let inQuotes = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ":" && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx === -1) return null;
  const left = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const segments: string[] = [];
  let current = "";
  inQuotes = false;
  for (let i = 0; i < left.length; i++) {
    const ch = left[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ";" && !inQuotes) {
      segments.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  segments.push(current);

  const name = segments[0].toUpperCase();
  const params: Record<string, string> = {};
  for (let i = 1; i < segments.length; i++) {
    const eq = segments[i].indexOf("=");
    if (eq > 0) {
      const k = segments[i].slice(0, eq).trim().toUpperCase();
      const v = segments[i].slice(eq + 1).trim().replace(/^"|"$/g, "");
      params[k] = v;
    }
  }
  return { name, params, value };
}

function timezoneFormatter(timezone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

// Encode wall-clock fields as a UTC Date so calendar arithmetic is independent of host TZ.
function localFields(date: Date, formatter: Intl.DateTimeFormat): Date {
  const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  return new Date(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.000Z`);
}

function wallTimeToInstant(wall: Date, formatter: Intl.DateTimeFormat): Date {
  const target = wall.getTime();
  // Start from the offset before the candidate to resolve repeated times to the first occurrence.
  const before = new Date(target - 86400_000);
  const offset = localFields(before, formatter).getTime() - before.getTime();
  const candidate = new Date(target - offset);
  const difference = target - localFields(candidate, formatter).getTime();
  const adjusted = new Date(candidate.getTime() + difference);
  return difference === 0 || localFields(adjusted, formatter).getTime() !== target ? candidate : adjusted;
}

function parseIcsDateValue(raw: string, params: Record<string, string>): { iso: string; allDay: boolean; timezone: string } {
  const val = raw.trim();
  const isDate = params.VALUE?.toUpperCase() === "DATE" || /^\d{8}$/.test(val);
  if (isDate) {
    const y = val.slice(0, 4);
    const m = val.slice(4, 6);
    const d = val.slice(6, 8);
    return {
      iso: `${y}-${m}-${d}T00:00:00.000Z`,
      allDay: true,
      timezone: params.TZID || "UTC",
    };
  }

  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(val);
  if (!m) {
    const parsed = new Date(val);
    if (!Number.isNaN(parsed.getTime())) {
      return { iso: parsed.toISOString(), allDay: false, timezone: params.TZID || "UTC" };
    }
    throw new Error(`Invalid iCalendar date value: ${raw}`);
  }
  const [, yr, mo, da, hh, mm, ss, z] = m;
  const wall = new Date(`${yr}-${mo}-${da}T${hh}:${mm}:${ss}.000Z`);
  const timezone = z ? "UTC" : params.TZID || "UTC";
  return {
    iso: (timezone === "UTC" ? wall : wallTimeToInstant(wall, timezoneFormatter(timezone))).toISOString(),
    allDay: false,
    timezone,
  };
}

function formatIcsDateUtc(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

function formatIcsDateOnly(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
}

function parseTriggerMinutes(trigger: string): number {
  const t = trigger.trim().toUpperCase();
  const m = /^(-)?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(t);
  if (!m) return 15;
  const weeks = Number(m[2] ?? 0);
  const days = Number(m[3] ?? 0);
  const hours = Number(m[4] ?? 0);
  const mins = Number(m[5] ?? 0);
  const secs = Number(m[6] ?? 0);
  return Math.max(0, weeks * 7 * 1440 + days * 1440 + hours * 60 + mins + Math.round(secs / 60));
}

function formatTriggerMinutes(minutesBefore: number): string {
  if (minutesBefore <= 0) return "PT0M";
  if (minutesBefore % 1440 === 0) return `-P${minutesBefore / 1440}D`;
  if (minutesBefore % 60 === 0) return `-PT${minutesBefore / 60}H`;
  return `-PT${minutesBefore}M`;
}

function parseDurationMs(duration: string): number {
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(duration.trim());
  if (!m) return 3600_000;
  const weeks = Number(m[1] ?? 0);
  const days = Number(m[2] ?? 0);
  const hours = Number(m[3] ?? 0);
  const mins = Number(m[4] ?? 0);
  const secs = Number(m[5] ?? 0);
  return ((weeks * 7 + days) * 86400 + hours * 3600 + mins * 60 + secs) * 1000;
}

export function parseIcs(icsText: string): ParsedIcsEvent[] {
  const lines = unfoldLines(icsText);
  const events: ParsedIcsEvent[] = [];
  let inEvent = false;
  let inAlarm = false;

  let cur: Partial<ParsedIcsEvent> & { duration?: string } = {};
  let curAlarm: Partial<EventAlarm> = {};

  for (const rawLine of lines) {
    const upper = rawLine.trim().toUpperCase();
    if (upper === "BEGIN:VEVENT") {
      inEvent = true;
      inAlarm = false;
      cur = {
        exdates: [],
        alarms: [],
        attendees: [],
        status: "CONFIRMED",
        sequence: 0,
      };
      continue;
    }
    if (upper === "END:VEVENT") {
      inEvent = false;
      inAlarm = false;
      if (cur.dtstart) {
        const dtstart = cur.dtstart;
        let dtend = cur.dtend;
        if (!dtend) {
          const durMs = cur.duration
            ? parseDurationMs(cur.duration)
            : cur.allDay
              ? 86400_000
              : 3600_000;
          dtend = new Date(new Date(dtstart).getTime() + durMs).toISOString();
        }
        events.push({
          uid: cur.uid || `${randomUUID()}@agenda.suite`,
          summary: cur.summary || "(Sem título)",
          description: cur.description || "",
          location: cur.location || "",
          dtstart,
          dtend,
          allDay: Boolean(cur.allDay),
          timezone: cur.timezone || "UTC",
          rrule: cur.rrule ?? null,
          exdates: cur.exdates ?? [],
          alarms: cur.alarms ?? [],
          attendees: cur.attendees ?? [],
          organizer: cur.organizer ?? null,
          status: cur.status ?? "CONFIRMED",
          sequence: cur.sequence ?? 0,
        });
      }
      cur = {};
      continue;
    }

    if (!inEvent) continue;

    if (upper === "BEGIN:VALARM") {
      inAlarm = true;
      curAlarm = { action: "DISPLAY", triggerMinutesBefore: 15 };
      continue;
    }
    if (upper === "END:VALARM") {
      inAlarm = false;
      cur.alarms?.push({
        action: curAlarm.action ?? "DISPLAY",
        triggerMinutesBefore: curAlarm.triggerMinutesBefore ?? 15,
        description: curAlarm.description,
      });
      curAlarm = {};
      continue;
    }

    const parsed = parseContentLine(rawLine);
    if (!parsed) continue;

    if (inAlarm) {
      if (parsed.name === "ACTION") {
        curAlarm.action = parsed.value.toUpperCase() === "AUDIO" ? "AUDIO" : "DISPLAY";
      } else if (parsed.name === "TRIGGER") {
        curAlarm.triggerMinutesBefore = parseTriggerMinutes(parsed.value);
      } else if (parsed.name === "DESCRIPTION") {
        curAlarm.description = unescapeIcsText(parsed.value);
      }
      continue;
    }

    switch (parsed.name) {
      case "UID":
        cur.uid = parsed.value.trim();
        break;
      case "SUMMARY":
        cur.summary = unescapeIcsText(parsed.value);
        break;
      case "DESCRIPTION":
        cur.description = unescapeIcsText(parsed.value);
        break;
      case "LOCATION":
        cur.location = unescapeIcsText(parsed.value);
        break;
      case "DTSTART": {
        const d = parseIcsDateValue(parsed.value, parsed.params);
        cur.dtstart = d.iso;
        cur.allDay = d.allDay;
        cur.timezone = d.timezone;
        break;
      }
      case "DTEND": {
        const d = parseIcsDateValue(parsed.value, parsed.params);
        cur.dtend = d.iso;
        break;
      }
      case "DURATION":
        cur.duration = parsed.value.trim();
        break;
      case "RRULE":
        cur.rrule = parsed.value.trim();
        break;
      case "EXDATE": {
        for (const item of parsed.value.split(",")) {
          if (!item.trim()) continue;
          const d = parseIcsDateValue(item.trim(), parsed.params);
          cur.exdates?.push(d.iso);
        }
        break;
      }
      case "ORGANIZER":
        cur.organizer = parsed.value.replace(/^mailto:/i, "").trim();
        break;
      case "ATTENDEE": {
        const email = parsed.value.replace(/^mailto:/i, "").trim();
        cur.attendees?.push({
          email,
          name: parsed.params.CN,
          partstat: (parsed.params.PARTSTAT as EventAttendee["partstat"]) ?? "NEEDS-ACTION",
          role: (parsed.params.ROLE as EventAttendee["role"]) ?? "REQ-PARTICIPANT",
        });
        break;
      }
      case "STATUS": {
        const st = parsed.value.trim().toUpperCase();
        if (st === "CONFIRMED" || st === "TENTATIVE" || st === "CANCELLED") {
          cur.status = st;
        }
        break;
      }
      case "SEQUENCE":
        cur.sequence = Number.parseInt(parsed.value, 10) || 0;
        break;
    }
  }

  return events;
}

export function serializeVEventLines(
  ev: {
    uid: string;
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
    status?: "CONFIRMED" | "TENTATIVE" | "CANCELLED";
    sequence?: number;
  },
  dtstampIso = new Date().toISOString(),
): string[] {
  const lines: string[] = [
    "BEGIN:VEVENT",
    `UID:${ev.uid}`,
    `DTSTAMP:${formatIcsDateUtc(dtstampIso)}`,
  ];

  if (ev.allDay) {
    lines.push(`DTSTART;VALUE=DATE:${formatIcsDateOnly(ev.dtstart)}`);
    lines.push(`DTEND;VALUE=DATE:${formatIcsDateOnly(ev.dtend)}`);
  } else if (ev.timezone && ev.timezone !== "UTC") {
    const formatter = timezoneFormatter(ev.timezone);
    const localTime = (value: string) => formatIcsDateUtc(localFields(new Date(value), formatter).toISOString()).slice(0, -1);
    lines.push(`DTSTART;TZID=${ev.timezone}:${localTime(ev.dtstart)}`);
    lines.push(`DTEND;TZID=${ev.timezone}:${localTime(ev.dtend)}`);
  } else {
    lines.push(`DTSTART:${formatIcsDateUtc(ev.dtstart)}`);
    lines.push(`DTEND:${formatIcsDateUtc(ev.dtend)}`);
  }

  lines.push(`SUMMARY:${escapeIcsText(ev.summary)}`);
  if (ev.description) lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`);
  if (ev.location) lines.push(`LOCATION:${escapeIcsText(ev.location)}`);
  if (ev.rrule) lines.push(`RRULE:${ev.rrule}`);
  if (ev.exdates && ev.exdates.length > 0) {
    const formatted = ev.exdates.map((d) => (ev.allDay ? formatIcsDateOnly(d) : formatIcsDateUtc(d)));
    lines.push(ev.allDay ? `EXDATE;VALUE=DATE:${formatted.join(",")}` : `EXDATE:${formatted.join(",")}`);
  }
  if (ev.organizer) {
    lines.push(`ORGANIZER:mailto:${ev.organizer}`);
  }
  for (const att of ev.attendees ?? []) {
    const params: string[] = [];
    if (att.name) params.push(`CN="${att.name.replace(/"/g, "")}"`);
    if (att.role) params.push(`ROLE=${att.role}`);
    if (att.partstat) params.push(`PARTSTAT=${att.partstat}`);
    const paramStr = params.length > 0 ? `;${params.join(";")}` : "";
    lines.push(`ATTENDEE${paramStr}:mailto:${att.email}`);
  }
  lines.push(`STATUS:${ev.status ?? "CONFIRMED"}`);
  lines.push(`SEQUENCE:${ev.sequence ?? 0}`);

  for (const alarm of ev.alarms ?? []) {
    lines.push("BEGIN:VALARM");
    lines.push(`ACTION:${alarm.action ?? "DISPLAY"}`);
    lines.push(`TRIGGER:${formatTriggerMinutes(alarm.triggerMinutesBefore)}`);
    lines.push(`DESCRIPTION:${escapeIcsText(alarm.description || ev.summary)}`);
    lines.push("END:VALARM");
  }

  lines.push("END:VEVENT");
  return lines;
}

export function serializeEventToIcs(
  ev: Parameters<typeof serializeVEventLines>[0],
  opts: { method?: "PUBLISH" | "REQUEST" | "CANCEL"; calendarName?: string; dtstamp?: string } = {},
): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Barreto Personal Suite//Agenda 0.1.0//PT-BR",
    "CALSCALE:GREGORIAN",
  ];
  if (opts.method) lines.push(`METHOD:${opts.method}`);
  if (opts.calendarName) lines.push(`X-WR-CALNAME:${escapeIcsText(opts.calendarName)}`);
  lines.push(...serializeVEventLines(ev, opts.dtstamp));
  lines.push("END:VCALENDAR");
  return lines.map(foldLine).join("\r\n") + "\r\n";
}

export function serializeCalendarToIcs(calendarName: string, events: EventRecord[]): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Barreto Personal Suite//Agenda 0.1.0//PT-BR",
    "CALSCALE:GREGORIAN",
    `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
  ];
  for (const ev of events) {
    lines.push(...serializeVEventLines(ev));
  }
  lines.push("END:VCALENDAR");
  return lines.map(foldLine).join("\r\n") + "\r\n";
}

// ---- RFC 5545 RRULE Expansion ----

const WEEKDAY_MAP: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

interface ParsedRRule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count?: number;
  untilMs?: number;
  byDay?: Array<{ nth?: number; day: number }>;
  byMonthDay?: number[];
  byMonth?: number[];
}

export function parseRRule(rrule: string): ParsedRRule | null {
  const parts = rrule.trim().toUpperCase().split(";");
  const kv: Record<string, string> = {};
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq > 0) kv[part.slice(0, eq)] = part.slice(eq + 1);
  }
  const freq = kv.FREQ as ParsedRRule["freq"] | undefined;
  if (!freq || !["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq)) return null;

  const interval = Math.max(1, Number.parseInt(kv.INTERVAL ?? "1", 10) || 1);
  const count = kv.COUNT ? Math.max(1, Number.parseInt(kv.COUNT, 10) || 1) : undefined;
  let untilMs: number | undefined;
  if (kv.UNTIL) {
    const parsedUntil = parseIcsDateValue(kv.UNTIL, {});
    const d = new Date(parsedUntil.iso);
    if (parsedUntil.allDay) {
      d.setUTCHours(23, 59, 59, 999);
    }
    untilMs = d.getTime();
  }

  let byDay: ParsedRRule["byDay"];
  if (kv.BYDAY) {
    byDay = kv.BYDAY.split(",")
      .map((token) => {
        const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(token.trim());
        if (!m) return null;
        return {
          nth: m[1] ? Number.parseInt(m[1], 10) : undefined,
          day: WEEKDAY_MAP[m[2]],
        };
      })
      .filter((entry) => entry !== null);
  }

  const byMonthDay = kv.BYMONTHDAY
    ? kv.BYMONTHDAY.split(",")
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => Number.isInteger(n) && n !== 0)
    : undefined;

  const byMonth = kv.BYMONTH
    ? kv.BYMONTH.split(",")
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => n >= 1 && n <= 12)
    : undefined;

  return { freq, interval, count, untilMs, byDay, byMonthDay, byMonth };
}

function getNthWeekdayOfMonth(year: number, monthZero: number, weekday: number, nth: number): Date | null {
  if (nth > 0) {
    const firstOfMonth = new Date(Date.UTC(year, monthZero, 1));
    const offset = (weekday - firstOfMonth.getUTCDay() + 7) % 7;
    const day = 1 + offset + (nth - 1) * 7;
    const candidate = new Date(Date.UTC(year, monthZero, day));
    return candidate.getUTCMonth() === monthZero ? candidate : null;
  } else {
    const lastOfMonth = new Date(Date.UTC(year, monthZero + 1, 0));
    const offset = (lastOfMonth.getUTCDay() - weekday + 7) % 7;
    const day = lastOfMonth.getUTCDate() - offset + (nth + 1) * 7;
    if (day < 1) return null;
    return new Date(Date.UTC(year, monthZero, day));
  }
}

export function expandEventOccurrences(
  event: EventRecord,
  rangeStartIso: string,
  rangeEndIso: string,
  meta: { calendarName?: string; calendarColor?: string; source?: "event" | "birthday" | "caderno"; readOnly?: boolean } = {},
  maxOccurrences = 500,
): ExpandedOccurrence[] {
  const rangeStartMs = new Date(rangeStartIso).getTime();
  const rangeEndMs = new Date(rangeEndIso).getTime();
  const originalStart = new Date(event.dtstart);
  const baseEnd = new Date(event.dtend);
  const durationMs = Math.max(event.allDay ? 86400_000 : 60_000, baseEnd.getTime() - originalStart.getTime());

  const exdateKeys = new Set(
    event.exdates.map((ex) => (event.allDay ? ex.slice(0, 10) : new Date(ex).toISOString())),
  );
  const isExcluded = (d: Date) =>
    exdateKeys.has(event.allDay ? d.toISOString().slice(0, 10) : d.toISOString());

  const makeOcc = (startDate: Date): ExpandedOccurrence => {
    const startIso = startDate.toISOString();
    const endIso = new Date(startDate.getTime() + durationMs).toISOString();
    return {
      eventId: event.id,
      calendarId: event.calendarId,
      calendarName: meta.calendarName,
      calendarColor: meta.calendarColor,
      uid: event.uid,
      occurrenceId: `${event.uid}::${startIso}`,
      summary: event.summary,
      description: event.description,
      location: event.location,
      start: startIso,
      end: endIso,
      allDay: event.allDay,
      timezone: event.timezone,
      rrule: event.rrule,
      alarms: event.alarms,
      attendees: event.attendees,
      organizer: event.organizer,
      status: event.status,
      source: meta.source ?? "event",
      readOnly: meta.readOnly,
    };
  };

  if (!event.rrule) {
    const startMs = originalStart.getTime();
    const endMs = startMs + durationMs;
    if (endMs > rangeStartMs && startMs <= rangeEndMs && !isExcluded(originalStart)) {
      return [makeOcc(originalStart)];
    }
    return [];
  }

  const rule = parseRRule(event.rrule);
  if (!rule) {
    const startMs = originalStart.getTime();
    if (startMs + durationMs > rangeStartMs && startMs <= rangeEndMs) return [makeOcc(originalStart)];
    return [];
  }

  const formatter = !event.allDay && event.timezone !== "UTC" ? timezoneFormatter(event.timezone) : null;
  const baseStart = formatter ? localFields(originalStart, formatter) : originalStart;
  const results: ExpandedOccurrence[] = [];
  const effectiveEndMs = rule.untilMs !== undefined ? Math.min(rangeEndMs, rule.untilMs) : rangeEndMs;
  const baseH = baseStart.getUTCHours();
  const baseM = baseStart.getUTCMinutes();
  const baseS = baseStart.getUTCSeconds();

  let generatedCount = 0;
  let step = 0;
  const MAX_STEPS = 4000;

  const pushCandidate = (candidate: Date): boolean => {
    if (candidate.getTime() < baseStart.getTime()) return true;
    const occurrence = candidate.getTime() === baseStart.getTime() ? originalStart
      : formatter ? wallTimeToInstant(candidate, formatter) : candidate;
    const ms = occurrence.getTime();
    if (rule.untilMs !== undefined && ms > rule.untilMs) return false;
    generatedCount += 1;
    if (rule.count !== undefined && generatedCount > rule.count) return false;
    if (ms > effectiveEndMs) return false;
    if (ms + durationMs > rangeStartMs && ms <= rangeEndMs && !isExcluded(occurrence)) {
      results.push(makeOcc(occurrence));
      if (results.length >= maxOccurrences) return false;
    }
    return true;
  };

  while (step < MAX_STEPS) {
    if (rule.freq === "DAILY") {
      const candidate = new Date(baseStart.getTime() + step * rule.interval * 86400_000);
      if (candidate.getTime() > effectiveEndMs + 86400_000) break;
      if (rule.byDay && rule.byDay.length > 0 && !rule.byDay.some((b) => b.day === candidate.getUTCDay())) {
        step += 1;
        continue;
      }
      if (!pushCandidate(candidate)) break;
    } else if (rule.freq === "WEEKLY") {
      const weekStartMs =
        baseStart.getTime() - baseStart.getUTCDay() * 86400_000 + step * rule.interval * 7 * 86400_000;
      const days =
        rule.byDay && rule.byDay.length > 0
          ? [...new Set(rule.byDay.map((b) => b.day))].sort((a, b) => a - b)
          : [baseStart.getUTCDay()];
      let keepGoing = true;
      for (const wd of days) {
        const c = new Date(weekStartMs + wd * 86400_000);
        c.setUTCHours(baseH, baseM, baseS, 0);
        if (c.getTime() < baseStart.getTime()) continue;
        if (!pushCandidate(c)) {
          keepGoing = false;
          break;
        }
      }
      if (!keepGoing) break;
      if (weekStartMs > effectiveEndMs) break;
    } else if (rule.freq === "MONTHLY") {
      const totalMonths = baseStart.getUTCFullYear() * 12 + baseStart.getUTCMonth() + step * rule.interval;
      const yr = Math.floor(totalMonths / 12);
      const mo = totalMonths % 12;
      const monthProbe = new Date(Date.UTC(yr, mo, 1));
      if (monthProbe.getTime() > effectiveEndMs + 31 * 86400_000) break;

      const candidates: Date[] = [];
      if (rule.byDay && rule.byDay.length > 0) {
        for (const item of rule.byDay) {
          if (item.nth !== undefined) {
            const d = getNthWeekdayOfMonth(yr, mo, item.day, item.nth);
            if (d) {
              d.setUTCHours(baseH, baseM, baseS, 0);
              candidates.push(d);
            }
          } else {
            const daysInMonth = new Date(Date.UTC(yr, mo + 1, 0)).getUTCDate();
            for (let day = 1; day <= daysInMonth; day++) {
              const d = new Date(Date.UTC(yr, mo, day, baseH, baseM, baseS));
              if (d.getUTCDay() === item.day) candidates.push(d);
            }
          }
        }
      } else {
        const targetDays = rule.byMonthDay ?? [baseStart.getUTCDate()];
        const daysInMonth = new Date(Date.UTC(yr, mo + 1, 0)).getUTCDate();
        for (const td of targetDays) {
          const resolved = td < 0 ? daysInMonth + 1 + td : td;
          if (resolved >= 1 && resolved <= daysInMonth) {
            candidates.push(new Date(Date.UTC(yr, mo, resolved, baseH, baseM, baseS)));
          }
        }
      }
      candidates.sort((a, b) => a.getTime() - b.getTime());
      let keepGoing = true;
      for (const c of candidates) {
        if (!pushCandidate(c)) {
          keepGoing = false;
          break;
        }
      }
      if (!keepGoing) break;
    } else if (rule.freq === "YEARLY") {
      const yr = baseStart.getUTCFullYear() + step * rule.interval;
      const months = rule.byMonth ? rule.byMonth.map((m) => m - 1) : [baseStart.getUTCMonth()];
      const targetDays = rule.byMonthDay ?? [baseStart.getUTCDate()];
      if (Date.UTC(yr, 0, 1) > effectiveEndMs + 366 * 86400_000) break;

      let keepGoing = true;
      for (const mo of months) {
        const daysInMonth = new Date(Date.UTC(yr, mo + 1, 0)).getUTCDate();
        for (const td of targetDays) {
          const resolved = td < 0 ? daysInMonth + 1 + td : td;
          if (resolved >= 1 && resolved <= daysInMonth) {
            const c = new Date(Date.UTC(yr, mo, resolved, baseH, baseM, baseS));
            if (!pushCandidate(c)) {
              keepGoing = false;
              break;
            }
          }
        }
        if (!keepGoing) break;
      }
      if (!keepGoing) break;
    }
    step += 1;
  }

  return results;
}

/**
 * Converte a data de aniversário de um contato em um evento anual RFC 5545
 * para exibição automática no calendário virtual "Aniversários".
 */
export function buildBirthdayEventFromContact(contact: ContactRecord): EventRecord | null {
  if (!contact.birthday) return null;
  const mFull = /^(\d{4})-(\d{2})-(\d{2})$/.exec(contact.birthday);
  const mNoYear = /^--(\d{2})-(\d{2})$/.exec(contact.birthday);
  if (!mFull && !mNoYear) return null;

  const birthYear = mFull ? Number(mFull[1]) : 2000;
  const month = mFull ? mFull[2] : mNoYear![1];
  const day = mFull ? mFull[3] : mNoYear![2];

  const dtstart = `${String(birthYear).padStart(4, "0")}-${month}-${day}T00:00:00.000Z`;
  const dtend = new Date(new Date(dtstart).getTime() + 86400_000).toISOString();
  const uid = `birthday-${contact.uid}@agenda.suite`;
  const summary = `🎂 Aniversário de ${contact.fullName}`;
  const description = mFull ? `Nascimento: ${day}/${month}/${birthYear}` : `Aniversário: ${day}/${month}`;

  const rawIcs = serializeEventToIcs({
    uid,
    summary,
    description,
    dtstart,
    dtend,
    allDay: true,
    timezone: "UTC",
    rrule: "FREQ=YEARLY",
    alarms: [{ action: "DISPLAY", triggerMinutesBefore: 0, description: summary }],
    status: "CONFIRMED",
  }, { dtstamp: contact.updatedAt });

  return {
    id: `birthday-${contact.id}`,
    calendarId: "virtual-birthdays",
    uid,
    summary,
    description,
    location: "",
    dtstart,
    dtend,
    allDay: true,
    timezone: "UTC",
    rrule: "FREQ=YEARLY",
    exdates: [],
    alarms: [{ action: "DISPLAY", triggerMinutesBefore: 0, description: summary }],
    attendees: [],
    organizer: null,
    status: "CONFIRMED",
    rawIcs,
    etag: contact.etag,
    sequence: 0,
    createdAt: contact.createdAt,
    updatedAt: contact.updatedAt,
  };
}

/** Converte uma tarefa com prazo do Caderno em evento para o feed virtual. */
export function buildEventFromCadernoTask(task: CadernoTaskRecord): EventRecord {
  const startDate = new Date(task.dueAt);
  const allDay = /^\d{4}-\d{2}-\d{2}$/.test(task.dueAt);
  const dtstart = allDay ? `${task.dueAt}T00:00:00.000Z` : startDate.toISOString();
  const dtend = new Date(new Date(dtstart).getTime() + (allDay ? 86400_000 : 1800_000)).toISOString();
  const uid = `caderno-task-${task.externalId}@agenda.suite`;
  const prefix = task.completed ? "✅" : task.priority === "high" ? "🔴" : "☑️";
  const summary = `${prefix} [Caderno] ${task.title}`;
  const description = [task.notes, task.sourceUrl ? `Link: ${task.sourceUrl}` : ""].filter(Boolean).join("\n");

  const rawIcs = serializeEventToIcs({
    uid,
    summary,
    description,
    dtstart,
    dtend,
    allDay,
    timezone: "UTC",
    alarms: task.completed ? [] : [{ action: "DISPLAY", triggerMinutesBefore: 30, description: summary }],
    status: task.completed ? "CANCELLED" : "CONFIRMED",
  }, { dtstamp: task.updatedAt });

  return {
    id: `caderno-${task.id}`,
    calendarId: "virtual-caderno",
    uid,
    summary,
    description,
    location: "Caderno",
    dtstart,
    dtend,
    allDay,
    timezone: "UTC",
    rrule: null,
    exdates: [],
    alarms: task.completed ? [] : [{ action: "DISPLAY", triggerMinutesBefore: 30, description: summary }],
    attendees: [],
    organizer: null,
    status: task.completed ? "CANCELLED" : "CONFIRMED",
    rawIcs,
    etag: `"caderno-${task.updatedAt}"`,
    sequence: 0,
    createdAt: task.updatedAt,
    updatedAt: task.updatedAt,
  };
}
