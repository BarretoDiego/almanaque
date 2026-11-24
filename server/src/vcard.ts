import { randomUUID } from "node:crypto";
import type { ContactAddress, ContactEmail, ContactPhone, ContactRecord } from "./db.ts";
import { escapeIcsText, foldLine, unescapeIcsText, unfoldLines } from "./ical.ts";

export interface ParsedVCard {
  uid: string;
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
}

function parseVCardLine(line: string): { name: string; params: Record<string, string[]>; value: string } | null {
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
  const parts = left.split(";");
  // Strip optional item group prefix (e.g. item1.EMAIL -> EMAIL)
  const rawName = parts[0].includes(".") ? parts[0].split(".").pop()! : parts[0];
  const name = rawName.trim().toUpperCase();
  const params: Record<string, string[]> = {};
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i].trim();
    if (!p) continue;
    const eq = p.indexOf("=");
    if (eq > 0) {
      const k = p.slice(0, eq).trim().toUpperCase();
      const vals = p
        .slice(eq + 1)
        .replace(/^"|"$/g, "")
        .split(",")
        .map((v) => v.trim());
      params[k] = [...(params[k] ?? []), ...vals];
    } else {
      // vCard 2.1/3.0 bare type like TEL;CELL:+55...
      params.TYPE = [...(params.TYPE ?? []), p];
    }
  }
  return { name, params, value };
}

function normalizeBirthday(raw: string): string | null {
  const cleaned = raw.trim();
  const isoFull = /^(\d{4})-(\d{2})-(\d{2})/.exec(cleaned);
  if (isoFull) return `${isoFull[1]}-${isoFull[2]}-${isoFull[3]}`;
  const compactFull = /^(\d{4})(\d{2})(\d{2})/.exec(cleaned);
  if (compactFull) return `${compactFull[1]}-${compactFull[2]}-${compactFull[3]}`;
  const noYearDashed = /^--(\d{2})-(\d{2})$/.exec(cleaned);
  if (noYearDashed) return `--${noYearDashed[1]}-${noYearDashed[2]}`;
  const noYearCompact = /^--(\d{2})(\d{2})$/.exec(cleaned);
  if (noYearCompact) return `--${noYearCompact[1]}-${noYearCompact[2]}`;
  return null;
}

export function parseVcf(vcfText: string): ParsedVCard[] {
  const lines = unfoldLines(vcfText);
  const cards: ParsedVCard[] = [];
  let inCard = false;
  let cur: ParsedVCard | null = null;

  for (const rawLine of lines) {
    const upper = rawLine.trim().toUpperCase();
    if (upper === "BEGIN:VCARD") {
      inCard = true;
      cur = {
        uid: "",
        fullName: "",
        givenName: "",
        familyName: "",
        nickname: "",
        org: "",
        title: "",
        emails: [],
        phones: [],
        addresses: [],
        birthday: null,
        groups: [],
        note: "",
        photoDataUri: null,
      };
      continue;
    }
    if (upper === "END:VCARD") {
      inCard = false;
      if (cur) {
        if (!cur.uid) cur.uid = `${randomUUID()}@agenda.suite`;
        if (!cur.fullName) {
          cur.fullName = [cur.givenName, cur.familyName].filter(Boolean).join(" ") || cur.emails[0]?.value || "Sem Nome";
        }
        cur.groups = [...new Set(cur.groups.filter(Boolean))];
        cards.push(cur);
      }
      cur = null;
      continue;
    }
    if (!inCard || !cur) continue;

    const parsed = parseVCardLine(rawLine);
    if (!parsed) continue;
    const typeLabel = (parsed.params.TYPE ?? []).map((t) => t.toLowerCase()).join(",") || "other";

    switch (parsed.name) {
      case "UID":
        cur.uid = parsed.value.replace(/^urn:uuid:/i, "").trim();
        break;
      case "FN":
        cur.fullName = unescapeIcsText(parsed.value).trim();
        break;
      case "N": {
        const segs = parsed.value.split(";");
        cur.familyName = unescapeIcsText(segs[0] ?? "").trim();
        cur.givenName = unescapeIcsText(segs[1] ?? "").trim();
        break;
      }
      case "NICKNAME":
        cur.nickname = unescapeIcsText(parsed.value).trim();
        break;
      case "ORG":
        cur.org = unescapeIcsText(parsed.value.split(";")[0] ?? "").trim();
        break;
      case "TITLE":
        cur.title = unescapeIcsText(parsed.value).trim();
        break;
      case "EMAIL":
        if (parsed.value.trim()) {
          cur.emails.push({ type: typeLabel === "other" ? "home" : typeLabel, value: parsed.value.trim() });
        }
        break;
      case "TEL":
        if (parsed.value.trim()) {
          cur.phones.push({
            type: typeLabel === "other" ? "cell" : typeLabel,
            value: parsed.value.replace(/^tel:/i, "").trim(),
          });
        }
        break;
      case "ADR": {
        const segs = parsed.value.split(";");
        cur.addresses.push({
          type: typeLabel === "other" ? "home" : typeLabel,
          street: unescapeIcsText(segs[2] ?? "").trim() || undefined,
          city: unescapeIcsText(segs[3] ?? "").trim() || undefined,
          region: unescapeIcsText(segs[4] ?? "").trim() || undefined,
          postalCode: unescapeIcsText(segs[5] ?? "").trim() || undefined,
          country: unescapeIcsText(segs[6] ?? "").trim() || undefined,
        });
        break;
      }
      case "BDAY":
        cur.birthday = normalizeBirthday(parsed.value);
        break;
      case "CATEGORIES":
        cur.groups.push(
          ...parsed.value
            .split(",")
            .map((g) => unescapeIcsText(g).trim())
            .filter(Boolean),
        );
        break;
      case "NOTE":
        cur.note = unescapeIcsText(parsed.value);
        break;
      case "PHOTO": {
        const val = parsed.value.trim();
        if (val.startsWith("data:")) {
          cur.photoDataUri = val;
        } else if (val && !val.startsWith("http")) {
          const mediaType = parsed.params.MEDIATYPE?.[0] || `image/${(parsed.params.TYPE?.[0] || "jpeg").toLowerCase()}`;
          cur.photoDataUri = `data:${mediaType};base64,${val}`;
        } else if (val) {
          cur.photoDataUri = val;
        }
        break;
      }
    }
  }

  return cards;
}

export function serializeContactToVcf(contact: {
  uid: string;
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
  updatedAt?: string;
}): string {
  const rev = (contact.updatedAt ?? new Date().toISOString())
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");

  const lines: string[] = [
    "BEGIN:VCARD",
    "VERSION:4.0",
    "PRODID:-//Barreto Personal Suite//Agenda 0.1.0//PT-BR",
    `UID:${contact.uid}`,
    `FN:${escapeIcsText(contact.fullName)}`,
    `N:${escapeIcsText(contact.familyName ?? "")};${escapeIcsText(contact.givenName ?? "")};;;`,
  ];

  if (contact.nickname) lines.push(`NICKNAME:${escapeIcsText(contact.nickname)}`);
  if (contact.org) lines.push(`ORG:${escapeIcsText(contact.org)}`);
  if (contact.title) lines.push(`TITLE:${escapeIcsText(contact.title)}`);

  for (const email of contact.emails ?? []) {
    const t = (email.type || "home").toLowerCase();
    lines.push(`EMAIL;TYPE=${t}:${email.value}`);
  }
  for (const phone of contact.phones ?? []) {
    const t = (phone.type || "cell").toLowerCase();
    lines.push(`TEL;TYPE=${t}:${phone.value}`);
  }
  for (const adr of contact.addresses ?? []) {
    const t = (adr.type || "home").toLowerCase();
    lines.push(
      `ADR;TYPE=${t}:;;${escapeIcsText(adr.street ?? "")};${escapeIcsText(adr.city ?? "")};${escapeIcsText(adr.region ?? "")};${escapeIcsText(adr.postalCode ?? "")};${escapeIcsText(adr.country ?? "")}`,
    );
  }
  if (contact.birthday) {
    lines.push(`BDAY:${contact.birthday}`);
  }
  if (contact.groups && contact.groups.length > 0) {
    lines.push(`CATEGORIES:${contact.groups.map(escapeIcsText).join(",")}`);
  }
  if (contact.note) {
    lines.push(`NOTE:${escapeIcsText(contact.note)}`);
  }
  if (contact.photoDataUri) {
    lines.push(`PHOTO:${contact.photoDataUri}`);
  }
  lines.push(`REV:${rev}`);
  lines.push("END:VCARD");

  return lines.map(foldLine).join("\r\n") + "\r\n";
}

export function serializeContactsToVcf(contacts: ContactRecord[]): string {
  return contacts.map((c) => serializeContactToVcf(c)).join("");
}
