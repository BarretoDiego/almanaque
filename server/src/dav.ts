import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgendaStore, CalendarRecord, ContactRecord, EventRecord, UserRecord } from "./db.ts";
import {
  buildBirthdayEventFromContact,
  buildEventFromCadernoTask,
  expandEventOccurrences,
  parseIcs,
  serializeEventToIcs,
} from "./ical.ts";
import { parseVcf, serializeContactToVcf } from "./vcard.ts";

function xmlEscape(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sendDavXml(res: ServerResponse, status: number, body: string, extraHeaders: Record<string, string> = {}): void {
  const buf = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, "utf8");
  res.writeHead(status, {
    "Content-Type": "application/xml; charset=utf-8",
    "Content-Length": String(buf.length),
    DAV: "1, 2, 3, access-control, calendar-access, addressbook",
    ...extraHeaders,
  });
  res.end(buf);
}

function sendUnauthorized(res: ServerResponse): void {
  res.writeHead(401, {
    "WWW-Authenticate": 'Basic realm="Agenda CalDAV/CardDAV", charset="UTF-8"',
    "Content-Type": "text/plain; charset=utf-8",
  });
  res.end("Authentication required");
}

function extractHrefsFromXml(xml: string): string[] {
  const matches: string[] = [];
  const re = /<(?:[a-z0-9_-]+:)?href[^>]*>([^<]+)<\/(?:[a-z0-9_-]+:)?href>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    matches.push(m[1].trim().replace(/&amp;/g, "&"));
  }
  return matches;
}

function davNameFromHref(href: string, collection: string, extension: string): string | null {
  try {
    const pathname = new URL(href, "https://dav.invalid").pathname;
    const file = pathname.slice(collection.length);
    if (!pathname.startsWith(collection) || !file.endsWith(extension) || file.includes("/")) return null;
    return decodeURIComponent(file.slice(0, -extension.length));
  } catch {
    return null;
  }
}

function matchesPreconditions(req: IncomingMessage, existing?: { etag: string } | null): boolean {
  const { "if-match": ifMatch, "if-none-match": ifNoneMatch } = req.headers;
  if (ifMatch && (!existing || !ifMatch.split(",").map((tag) => tag.trim()).some((tag) => tag === "*" || tag === existing.etag))) {
    return false;
  }
  return !ifNoneMatch || !existing ||
    !ifNoneMatch.split(",").map((tag) => tag.trim().replace(/^W\//, "")).some((tag) => tag === "*" || tag === existing.etag);
}

function extractTimeRangeFromXml(xml: string): { start?: string; end?: string } | null {
  const m = /<(?:[a-z0-9_-]+:)?time-range([^>]*)\/?>/i.exec(xml);
  if (!m) return null;
  const attrs = m[1];
  const startMatch = /start="([^"]+)"/i.exec(attrs);
  const endMatch = /end="([^"]+)"/i.exec(attrs);
  const parseCompact = (v?: string): string | undefined => {
    if (!v) return undefined;
    const p = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/i.exec(v.trim());
    if (!p) return undefined;
    return `${p[1]}-${p[2]}-${p[3]}T${p[4]}:${p[5]}:${p[6]}.000Z`;
  };
  return {
    start: parseCompact(startMatch?.[1]),
    end: parseCompact(endMatch?.[1]),
  };
}

function extractXmlTagText(xml: string, localTag: string): string | null {
  const re = new RegExp(`<(?:[a-z0-9_-]+:)?${localTag}[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?${localTag}>`, "i");
  const m = re.exec(xml);
  return m ? m[1].trim() : null;
}

function davPrivilegesXml(canWrite: boolean): string {
  if (canWrite) {
    return `<D:current-user-privilege-set><D:privilege><D:read/></D:privilege><D:privilege><D:write/></D:privilege><D:privilege><D:write-content/></D:privilege><D:privilege><D:bind/></D:privilege><D:privilege><D:unbind/></D:privilege></D:current-user-privilege-set>`;
  }
  return `<D:current-user-privilege-set><D:privilege><D:read/></D:privilege></D:current-user-privilege-set>`;
}

function authenticateDavRequest(
  req: IncomingMessage,
  store: AgendaStore,
): { user: UserRecord; scopes: string[] | null } | null {
  const auth = req.headers.authorization;
  if (!auth) return null;

  if (auth.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    const match = store.authenticateBearerToken(token);
    return match ? { user: match.user, scopes: null } : null;
  }

  if (auth.startsWith("Basic ")) {
    const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep < 0) return null;
    const username = decoded.slice(0, sep);
    const password = decoded.slice(sep + 1);
    const match = store.authenticateDavBasic(username, password);
    return match
      ? { user: match.user, scopes: match.appPassword.scopes.split(",").map((scope) => scope.trim().toLowerCase()) }
      : null;
  }

  return null;
}

function calendarCollectionResponseXml(
  href: string,
  cal: { name: string; description: string; color: string; ctag: string; syncToken: string; canWrite: boolean },
): string {
  return `<D:response>
  <D:href>${xmlEscape(href)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>
      <D:displayname>${xmlEscape(cal.name)}</D:displayname>
      <C:calendar-description>${xmlEscape(cal.description)}</C:calendar-description>
      <A:calendar-color>${xmlEscape(cal.color)}</A:calendar-color>
      <CS:getctag>${xmlEscape(cal.ctag)}</CS:getctag>
      <D:sync-token>${xmlEscape(cal.syncToken)}</D:sync-token>
      <D:supported-report-set>
        <D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>
        <D:supported-report><D:report><C:calendar-query/></D:report></D:supported-report>
        <D:supported-report><D:report><C:calendar-multiget/></D:report></D:supported-report>
      </D:supported-report-set>
      <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
      ${davPrivilegesXml(cal.canWrite)}
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`;
}

function eventResourceResponseXml(href: string, event: EventRecord, includeData: boolean): string {
  const dataTag = includeData
    ? `\n      <C:calendar-data>${xmlEscape(event.rawIcs)}</C:calendar-data>`
    : "";
  return `<D:response>
  <D:href>${xmlEscape(href)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype/>
      <D:getetag>${xmlEscape(event.etag)}</D:getetag>
      <D:getcontenttype>text/calendar; charset=utf-8; component=vevent</D:getcontenttype>${dataTag}
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`;
}

function contactResourceResponseXml(href: string, contact: ContactRecord, includeData: boolean): string {
  const dataTag = includeData
    ? `\n      <CR:address-data>${xmlEscape(contact.rawVcf)}</CR:address-data>`
    : "";
  return `<D:response>
  <D:href>${xmlEscape(href)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype/>
      <D:getetag>${xmlEscape(contact.etag)}</D:getetag>
      <D:getcontenttype>text/vcard; charset=utf-8</D:getcontenttype>${dataTag}
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`;
}

function wrapMultistatus(responses: string[], syncToken?: string): string {
  const tokenXml = syncToken ? `\n  <D:sync-token>${xmlEscape(syncToken)}</D:sync-token>` : "";
  return `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CR="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/" xmlns:A="http://apple.com/ns/ical/">
${responses.join("\n")}${tokenXml}
</D:multistatus>`;
}

function collectionRevision(collectionId: string, events: EventRecord[]) {
  const revision = createHash("sha256")
    .update(JSON.stringify(events.map(({ uid, etag }) => [uid, etag])))
    .digest("hex");
  return { ctag: revision, syncToken: `urn:agenda:sync:${collectionId}:${revision}` };
}

function reportCollectionSync<T extends { etag: string }>(
  res: ServerResponse, store: AgendaStore, collectionId: string, syncToken: string, body: string, records: T[],
  hrefFor: (item: T) => string, render: (href: string, item: T) => string,
) {
  const requestedToken = extractXmlTagText(body, "sync-token");
  const previous = requestedToken ? store.getDavSnapshot(collectionId, requestedToken) : [];
  if (previous === null && requestedToken !== syncToken) {
    sendDavXml(res, 403, '<D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>');
    return;
  }
  const current = new Map(records.map((item) => [hrefFor(item), item]));
  const known = new Map(previous ?? Array.from(current, ([href, item]) => [href, item.etag]));
  const responses = Array.from(current).flatMap(([href, item]) =>
    known.get(href) === item.etag ? [] : [render(href, item)]);
  for (const href of known.keys()) {
    if (!current.has(href)) {
      responses.push(`<D:response><D:href>${xmlEscape(href)}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`);
    }
  }
  store.saveDavSnapshot(collectionId, syncToken, Array.from(current, ([href, item]) => [href, item.etag]));
  sendDavXml(res, 207, wrapMultistatus(responses, syncToken));
}

/**
 * Manipulador unificado CalDAV (RFC 4791) e CardDAV (RFC 6352) compatível com
 * Apple Calendar/Contacts (macOS/iOS) e DAVx⁵ (Android).
 */
export async function handleDavRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  bodyText: string,
  store: AgendaStore,
): Promise<boolean> {
  if (pathname === "/.well-known/caldav" || pathname === "/.well-known/carddav") {
    res.writeHead(301, { Location: "/dav/" });
    res.end();
    return true;
  }

  if (!pathname.startsWith("/dav")) return false;

  const method = (req.method || "GET").toUpperCase();
  if (method === "OPTIONS") {
    res.writeHead(200, {
      Allow: "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCALENDAR, MKCOL",
      DAV: "1, 2, 3, access-control, calendar-access, addressbook",
      "Content-Length": "0",
    });
    res.end();
    return true;
  }

  const authenticated = authenticateDavRequest(req, store);
  if (!authenticated) {
    sendUnauthorized(res);
    return true;
  }
  const { user, scopes } = authenticated;
  const namespace = pathname.toLowerCase().split("/")[2];
  if (scopes && (
    (namespace === "calendars" && !scopes.includes("caldav")) ||
    (namespace === "addressbooks" && !scopes.includes("carddav"))
  )) {
    res.writeHead(403).end("Insufficient DAV scope");
    return true;
  }

  const depth = String(req.headers.depth ?? "1").toLowerCase();
  const normalizedPath = pathname === "/dav" ? "/dav/" : pathname;
  const principalHref = `/dav/principals/${encodeURIComponent(user.username)}/`;
  const calHomeHref = `/dav/calendars/${encodeURIComponent(user.username)}/`;
  const cardHomeHref = `/dav/addressbooks/${encodeURIComponent(user.username)}/`;

  // 1. Root /dav/ -> current-user-principal discovery
  if (normalizedPath === "/dav/") {
    if (method === "PROPFIND") {
      const xml = wrapMultistatus([
        `<D:response>
  <D:href>/dav/</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype><D:collection/></D:resourcetype>
      <D:current-user-principal><D:href>${xmlEscape(principalHref)}</D:href></D:current-user-principal>
      <D:principal-URL><D:href>${xmlEscape(principalHref)}</D:href></D:principal-URL>
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`,
      ]);
      sendDavXml(res, 207, xml);
      return true;
    }
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Agenda CalDAV/CardDAV endpoint");
    return true;
  }

  // 2. Principal /dav/principals/<username>/
  const principalMatch = /^\/dav\/principals\/([^/]+)\/?$/.exec(normalizedPath);
  if (principalMatch) {
    const requestedUser = decodeURIComponent(principalMatch[1]).toLowerCase();
    if (requestedUser !== user.username) {
      res.writeHead(403).end("Forbidden");
      return true;
    }
    if (method === "PROPFIND") {
      const xml = wrapMultistatus([
        `<D:response>
  <D:href>${xmlEscape(principalHref)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype><D:principal/></D:resourcetype>
      <D:displayname>${xmlEscape(user.displayName)}</D:displayname>
      <D:current-user-principal><D:href>${xmlEscape(principalHref)}</D:href></D:current-user-principal>
      <D:principal-URL><D:href>${xmlEscape(principalHref)}</D:href></D:principal-URL>
      <C:calendar-home-set><D:href>${xmlEscape(calHomeHref)}</D:href></C:calendar-home-set>
      <CR:addressbook-home-set><D:href>${xmlEscape(cardHomeHref)}</D:href></CR:addressbook-home-set>
      <C:calendar-user-address-set><D:href>mailto:${xmlEscape(user.email)}</D:href></C:calendar-user-address-set>
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`,
      ]);
      sendDavXml(res, 207, xml);
      return true;
    }
    res.writeHead(405).end();
    return true;
  }

  // 3. Calendar Home Set: /dav/calendars/<username>/
  const calHomeMatch = /^\/dav\/calendars\/([^/]+)\/?$/.exec(normalizedPath);
  if (calHomeMatch) {
    const requestedUser = decodeURIComponent(calHomeMatch[1]).toLowerCase();
    if (requestedUser !== user.username) {
      res.writeHead(403).end("Forbidden");
      return true;
    }
    if (method === "PROPFIND") {
      const responses: string[] = [
        `<D:response>
  <D:href>${xmlEscape(calHomeHref)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype><D:collection/></D:resourcetype>
      <D:displayname>Calendários de ${xmlEscape(user.displayName)}</D:displayname>
      <D:current-user-principal><D:href>${xmlEscape(principalHref)}</D:href></D:current-user-principal>
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`,
      ];

      if (depth !== "0") {
        const calendars = store.listCalendarsForUser(user.id);
        for (const cal of calendars) {
          const ownerU = cal.ownerUsername ?? user.username;
          const href = `/dav/calendars/${encodeURIComponent(ownerU)}/${encodeURIComponent(cal.slug)}/`;
          responses.push(
            calendarCollectionResponseXml(href, {
              name: cal.name,
              description: cal.description,
              color: cal.color,
              ctag: cal.ctag,
              syncToken: cal.syncToken,
              canWrite: cal.permission === "owner" || cal.permission === "write",
            }),
          );
        }

        for (const slug of user.role === "owner" ? ["_birthdays", "_caderno"] : ["_birthdays"]) {
          const collection = resolveCalendarCollection(user.username, slug);
          if (collection?.virtual) {
            responses.push(calendarCollectionResponseXml(`${calHomeHref}${slug}/`, collection));
          }
        }
      }

      sendDavXml(res, 207, wrapMultistatus(responses));
      return true;
    }
    res.writeHead(405).end();
    return true;
  }

  // Helper to resolve calendar + permissions + events (including virtual calendars)
  function resolveCalendarCollection(
    ownerUsername: string,
    slug: string,
  ):
    | {
        virtual: false;
        calendar: CalendarRecord;
        canWrite: boolean;
        events: EventRecord[];
      }
    | {
        virtual: true;
        name: string;
        description: string;
        color: string;
        ctag: string;
        syncToken: string;
        canWrite: false;
        events: EventRecord[];
      }
    | null {
    if (slug === "_birthdays" && ownerUsername === user.username) {
      const contacts = store.listContactsForUser(user.id);
      const events = contacts
        .map((c) => buildBirthdayEventFromContact(c))
        .filter((e): e is EventRecord => e !== null);
      return {
        virtual: true,
        name: "Aniversários",
        description: "Aniversários dos contatos",
        color: "#EC4899",
        ...collectionRevision(user.id + ":birthdays", events),
        canWrite: false,
        events,
      };
    }
    if (slug === "_caderno" && ownerUsername === user.username && user.role === "owner") {
      const events = store.listCadernoTasks().map((t) => buildEventFromCadernoTask(t));
      return {
        virtual: true,
        name: "Tarefas (Caderno)",
        description: "Tarefas com prazo vindas do Caderno",
        color: "#F59E0B",
        ...collectionRevision(user.id + ":caderno", events),
        canWrite: false,
        events,
      };
    }

    const owner = store.getUserByUsername(ownerUsername);
    if (!owner) return null;
    const cal = store.getCalendarByOwnerAndSlug(owner.id, slug);
    if (!cal) return null;
    const perm = store.getCalendarPermission(cal.id, user.id);
    if (!perm) return null;
    return {
      virtual: false,
      calendar: cal,
      canWrite: perm === "owner" || perm === "write",
      events: store.listEventsByCalendar(cal.id),
    };
  }

  // 4. Calendar Collection: /dav/calendars/<owner>/<slug>/
  const calCollMatch = /^\/dav\/calendars\/([^/]+)\/([^/]+)\/?$/.exec(normalizedPath);
  if (calCollMatch) {
    const ownerUsername = decodeURIComponent(calCollMatch[1]).toLowerCase();
    const slug = decodeURIComponent(calCollMatch[2]);
    const collHref = `/dav/calendars/${encodeURIComponent(ownerUsername)}/${encodeURIComponent(slug)}/`;

    if (method === "MKCALENDAR" || method === "MKCOL") {
      if (ownerUsername !== user.username) {
        res.writeHead(403).end("Forbidden");
        return true;
      }
      const displayName = extractXmlTagText(bodyText, "displayname") || slug;
      const color = extractXmlTagText(bodyText, "calendar-color") || "#2563EB";
      const description = extractXmlTagText(bodyText, "calendar-description") || "";
      store.createCalendar({ ownerId: user.id, slug, name: displayName, color, description });
      res.writeHead(201).end();
      return true;
    }

    const resolved = resolveCalendarCollection(ownerUsername, slug);
    if (!resolved) {
      res.writeHead(404).end("Calendar not found");
      return true;
    }

    if (method === "PROPPATCH") {
      if (resolved.virtual || !resolved.canWrite) {
        res.writeHead(403).end("Read-only calendar");
        return true;
      }
      const displayName = extractXmlTagText(bodyText, "displayname") ?? undefined;
      const color = extractXmlTagText(bodyText, "calendar-color") ?? undefined;
      const description = extractXmlTagText(bodyText, "calendar-description") ?? undefined;
      store.updateCalendar(resolved.calendar.id, { name: displayName, color, description });
      sendDavXml(
        res,
        207,
        wrapMultistatus([
          `<D:response><D:href>${xmlEscape(collHref)}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
        ]),
      );
      return true;
    }

    if (method === "PROPFIND") {
      const meta = resolved.virtual
        ? resolved
        : {
            name: resolved.calendar.name,
            description: resolved.calendar.description,
            color: resolved.calendar.color,
            ctag: resolved.calendar.ctag,
            syncToken: resolved.calendar.syncToken,
            canWrite: resolved.canWrite,
          };
      const responses = [calendarCollectionResponseXml(collHref, meta)];
      if (depth !== "0") {
        for (const ev of resolved.events) {
          const evHref = `${collHref}${encodeURIComponent(ev.davName ?? ev.uid)}.ics`;
          responses.push(eventResourceResponseXml(evHref, ev, false));
        }
      }
      sendDavXml(res, 207, wrapMultistatus(responses));
      return true;
    }

    if (method === "REPORT") {
      const isMultiget = /calendar-multiget/i.test(bodyText);
      const isSync = /sync-collection/i.test(bodyText);
      const wantsData = /calendar-data/i.test(bodyText) || isMultiget;
      if (isSync) {
        const collectionId = resolved.virtual ? `virtual:${user.id}:${slug}` : resolved.calendar.id;
        const token = resolved.virtual ? resolved.syncToken : resolved.calendar.syncToken;
        reportCollectionSync(res, store, collectionId, token, bodyText, resolved.events,
          (event) => `${collHref}${encodeURIComponent(event.davName ?? event.uid)}.ics`,
          (href, event) => eventResourceResponseXml(href, event, wantsData));
        return true;
      }

      if (isMultiget) {
        const requestedHrefs = extractHrefsFromXml(bodyText);
        const byUid = new Map(resolved.events.map((e) => [e.davName ?? e.uid, e]));
        const responses: string[] = [];
        for (const href of requestedHrefs) {
          const name = davNameFromHref(href, collHref, ".ics");
          const ev = name === null ? undefined : byUid.get(name);
          if (ev) {
            responses.push(eventResourceResponseXml(`${collHref}${encodeURIComponent(ev.davName ?? ev.uid)}.ics`, ev, true));
          } else {
            responses.push(
              `<D:response><D:href>${xmlEscape(href)}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`,
            );
          }
        }
        sendDavXml(res, 207, wrapMultistatus(responses));
        return true;
      }

      const range = extractTimeRangeFromXml(bodyText);
      let filtered = resolved.events;
      if (range?.start || range?.end) {
        const startIso = range.start ?? "1970-01-01T00:00:00.000Z";
        const endIso = range.end ?? "2100-01-01T00:00:00.000Z";
        filtered = resolved.events.filter((ev) => expandEventOccurrences(ev, startIso, endIso, {}, 1).length > 0);
      }

      const responses = filtered.map((ev) =>
        eventResourceResponseXml(`${collHref}${encodeURIComponent(ev.davName ?? ev.uid)}.ics`, ev, wantsData),
      );
      sendDavXml(res, 207, wrapMultistatus(responses));
      return true;
    }

    res.writeHead(405).end();
    return true;
  }

  // 5. Event Resource: /dav/calendars/<owner>/<slug>/<uid>.ics
  const eventMatch = /^\/dav\/calendars\/([^/]+)\/([^/]+)\/([^/]+)\.ics$/i.exec(normalizedPath);
  if (eventMatch) {
    const ownerUsername = decodeURIComponent(eventMatch[1]).toLowerCase();
    const slug = decodeURIComponent(eventMatch[2]);
    const urlUid = decodeURIComponent(eventMatch[3]);

    const resolved = resolveCalendarCollection(ownerUsername, slug);
    if (!resolved) {
      res.writeHead(404).end("Calendar not found");
      return true;
    }

    const existing = resolved.events.find((e) => (e.davName ?? e.uid) === urlUid);

    if (method === "GET" || method === "HEAD") {
      if (!existing) {
        res.writeHead(404).end("Event not found");
        return true;
      }
      const buf = Buffer.from(existing.rawIcs, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/calendar; charset=utf-8; component=vevent",
        ETag: existing.etag,
        "Content-Length": String(buf.length),
      });
      res.end(method === "HEAD" ? undefined : buf);
      return true;
    }

    if (method === "PUT") {
      if (resolved.virtual || !resolved.canWrite) {
        res.writeHead(403).end("Read-only calendar");
        return true;
      }
      if (!matchesPreconditions(req, existing)) {
        res.writeHead(412).end("ETag mismatch");
        return true;
      }

      const parsedEvents = parseIcs(bodyText);
      if (parsedEvents.length === 0) {
        res.writeHead(400).end("Invalid iCalendar payload: no VEVENT found");
        return true;
      }
      const parsed = parsedEvents[0];
      const uid = parsed.uid || urlUid;
      if ((existing && existing.uid !== uid) || (!existing && store.getEventByCalendarAndUid(resolved.calendar.id, uid))) {
        res.writeHead(403).end("Calendar UID conflict");
        return true;
      }
      const canonicalIcs = bodyText.includes("BEGIN:VCALENDAR")
        ? bodyText
        : serializeEventToIcs({ ...parsed, uid });
      const { event, created } = store.upsertEvent({
        calendarId: resolved.calendar.id,
        uid,
        davName: urlUid,
        summary: parsed.summary,
        description: parsed.description,
        location: parsed.location,
        dtstart: parsed.dtstart,
        dtend: parsed.dtend,
        allDay: parsed.allDay,
        timezone: parsed.timezone,
        rrule: parsed.rrule,
        exdates: parsed.exdates,
        alarms: parsed.alarms,
        attendees: parsed.attendees,
        organizer: parsed.organizer,
        status: parsed.status,
        rawIcs: canonicalIcs,
        sequence: parsed.sequence,
      });
      res.writeHead(created ? 201 : 204, { ETag: event.etag });
      res.end();
      return true;
    }

    if (method === "DELETE") {
      if (resolved.virtual || !resolved.canWrite) {
        res.writeHead(403).end("Read-only calendar");
        return true;
      }
      if (!existing) {
        res.writeHead(404).end("Event not found");
        return true;
      }
      if (!matchesPreconditions(req, existing)) {
        res.writeHead(412).end("ETag mismatch");
        return true;
      }
      store.deleteEventByCalendarAndUid(resolved.calendar.id, existing.uid);
      res.writeHead(204).end();
      return true;
    }

    res.writeHead(405).end();
    return true;
  }

  // 6. AddressBook Home Set: /dav/addressbooks/<username>/
  const cardHomeMatch = /^\/dav\/addressbooks\/([^/]+)\/?$/.exec(normalizedPath);
  if (cardHomeMatch) {
    const requestedUser = decodeURIComponent(cardHomeMatch[1]).toLowerCase();
    if (requestedUser !== user.username) {
      res.writeHead(403).end("Forbidden");
      return true;
    }
    if (method === "PROPFIND") {
      const responses: string[] = [
        `<D:response>
  <D:href>${xmlEscape(cardHomeHref)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype><D:collection/></D:resourcetype>
      <D:displayname>Contatos de ${xmlEscape(user.displayName)}</D:displayname>
      <D:current-user-principal><D:href>${xmlEscape(principalHref)}</D:href></D:current-user-principal>
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`,
      ];
      if (depth !== "0") {
        for (const book of store.listAddressBooksForUser(user.id)) {
          const href = `${cardHomeHref}${encodeURIComponent(book.slug)}/`;
          responses.push(`<D:response>
  <D:href>${xmlEscape(href)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype><D:collection/><CR:addressbook/></D:resourcetype>
      <D:displayname>${xmlEscape(book.name)}</D:displayname>
      <CR:addressbook-description>${xmlEscape(book.description)}</CR:addressbook-description>
      <CS:getctag>${xmlEscape(book.ctag)}</CS:getctag>
      <D:sync-token>${xmlEscape(book.syncToken)}</D:sync-token>
      <D:supported-report-set>
        <D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>
        <D:supported-report><D:report><CR:addressbook-query/></D:report></D:supported-report>
        <D:supported-report><D:report><CR:addressbook-multiget/></D:report></D:supported-report>
      </D:supported-report-set>
      <CR:supported-address-data><CR:address-data-type content-type="text/vcard" version="4.0"/><CR:address-data-type content-type="text/vcard" version="3.0"/></CR:supported-address-data>
      ${davPrivilegesXml(true)}
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`);
        }
      }
      sendDavXml(res, 207, wrapMultistatus(responses));
      return true;
    }
    res.writeHead(405).end();
    return true;
  }

  // 7. AddressBook Collection: /dav/addressbooks/<username>/<slug>/
  const cardCollMatch = /^\/dav\/addressbooks\/([^/]+)\/([^/]+)\/?$/.exec(normalizedPath);
  if (cardCollMatch) {
    const ownerUsername = decodeURIComponent(cardCollMatch[1]).toLowerCase();
    const slug = decodeURIComponent(cardCollMatch[2]);
    if (ownerUsername !== user.username) {
      res.writeHead(403).end("Forbidden");
      return true;
    }
    const book = store.getAddressBookByOwnerAndSlug(user.id, slug);
    if (!book) {
      res.writeHead(404).end("Addressbook not found");
      return true;
    }
    const collHref = `${cardHomeHref}${encodeURIComponent(book.slug)}/`;
    const contacts = store.listContactsByAddressBook(book.id);

    if (method === "PROPFIND") {
      const responses: string[] = [
        `<D:response>
  <D:href>${xmlEscape(collHref)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype><D:collection/><CR:addressbook/></D:resourcetype>
      <D:displayname>${xmlEscape(book.name)}</D:displayname>
      <CS:getctag>${xmlEscape(book.ctag)}</CS:getctag>
      <D:sync-token>${xmlEscape(book.syncToken)}</D:sync-token>
      <D:supported-report-set>
        <D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>
        <D:supported-report><D:report><CR:addressbook-query/></D:report></D:supported-report>
        <D:supported-report><D:report><CR:addressbook-multiget/></D:report></D:supported-report>
      </D:supported-report-set>
      ${davPrivilegesXml(true)}
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`,
      ];
      if (depth !== "0") {
        for (const contact of contacts) {
          responses.push(contactResourceResponseXml(`${collHref}${encodeURIComponent(contact.davName ?? contact.uid)}.vcf`, contact, false));
        }
      }
      sendDavXml(res, 207, wrapMultistatus(responses));
      return true;
    }

    if (method === "REPORT") {
      const isMultiget = /addressbook-multiget/i.test(bodyText);
      const isSync = /sync-collection/i.test(bodyText);
      const wantsData = /address-data/i.test(bodyText) || isMultiget;

      if (isSync) {
        reportCollectionSync(res, store, book.id, book.syncToken, bodyText, contacts,
          (contact) => `${collHref}${encodeURIComponent(contact.davName ?? contact.uid)}.vcf`,
          (href, contact) => contactResourceResponseXml(href, contact, wantsData));
        return true;
      }

      if (isMultiget) {
        const hrefs = extractHrefsFromXml(bodyText);
        const byUid = new Map(contacts.map((c) => [c.davName ?? c.uid, c]));
        const responses: string[] = [];
        for (const href of hrefs) {
          const name = davNameFromHref(href, collHref, ".vcf");
          const contact = name === null ? undefined : byUid.get(name);
          if (contact) {
            responses.push(contactResourceResponseXml(`${collHref}${encodeURIComponent(contact.davName ?? contact.uid)}.vcf`, contact, true));
          } else {
            responses.push(
              `<D:response><D:href>${xmlEscape(href)}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`,
            );
          }
        }
        sendDavXml(res, 207, wrapMultistatus(responses));
        return true;
      }

      const responses = contacts.map((c) =>
        contactResourceResponseXml(`${collHref}${encodeURIComponent(c.davName ?? c.uid)}.vcf`, c, wantsData),
      );
      sendDavXml(res, 207, wrapMultistatus(responses));
      return true;
    }

    res.writeHead(405).end();
    return true;
  }

  // 8. Contact Resource: /dav/addressbooks/<username>/<slug>/<uid>.vcf
  const contactMatch = /^\/dav\/addressbooks\/([^/]+)\/([^/]+)\/([^/]+)\.vcf$/i.exec(normalizedPath);
  if (contactMatch) {
    const ownerUsername = decodeURIComponent(contactMatch[1]).toLowerCase();
    const slug = decodeURIComponent(contactMatch[2]);
    const urlUid = decodeURIComponent(contactMatch[3]);
    if (ownerUsername !== user.username) {
      res.writeHead(403).end("Forbidden");
      return true;
    }
    const book = store.getAddressBookByOwnerAndSlug(user.id, slug);
    if (!book) {
      res.writeHead(404).end("Addressbook not found");
      return true;
    }
    const existing = store.getContactByDavName(book.id, urlUid);

    if (method === "GET" || method === "HEAD") {
      if (!existing) {
        res.writeHead(404).end("Contact not found");
        return true;
      }
      const buf = Buffer.from(existing.rawVcf, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/vcard; charset=utf-8",
        ETag: existing.etag,
        "Content-Length": String(buf.length),
      });
      res.end(method === "HEAD" ? undefined : buf);
      return true;
    }

    if (method === "PUT") {
      if (!matchesPreconditions(req, existing)) {
        res.writeHead(412).end("ETag mismatch");
        return true;
      }
      const parsedCards = parseVcf(bodyText);
      if (parsedCards.length === 0) {
        res.writeHead(400).end("Invalid vCard payload");
        return true;
      }
      const card = parsedCards[0];
      const uid = card.uid || urlUid;
      if ((existing && existing.uid !== uid) || (!existing && store.getContactByBookAndUid(book.id, uid))) {
        res.writeHead(403).end("Address book UID conflict");
        return true;
      }
      const rawVcf = bodyText.includes("BEGIN:VCARD") ? bodyText : serializeContactToVcf({ ...card, uid });
      const { contact, created } = store.upsertContact({
        addressBookId: book.id,
        uid,
        davName: urlUid,
        fullName: card.fullName,
        givenName: card.givenName,
        familyName: card.familyName,
        nickname: card.nickname,
        org: card.org,
        title: card.title,
        emails: card.emails,
        phones: card.phones,
        addresses: card.addresses,
        birthday: card.birthday,
        groups: card.groups,
        note: card.note,
        photoDataUri: card.photoDataUri,
        rawVcf,
      });
      res.writeHead(created ? 201 : 204, { ETag: contact.etag });
      res.end();
      return true;
    }

    if (method === "DELETE") {
      if (!existing) {
        res.writeHead(404).end("Contact not found");
        return true;
      }
      if (!matchesPreconditions(req, existing)) {
        res.writeHead(412).end("ETag mismatch");
        return true;
      }
      store.deleteContactByBookAndUid(book.id, existing.uid);
      res.writeHead(204).end();
      return true;
    }

    res.writeHead(405).end();
    return true;
  }

  res.writeHead(404).end("DAV path not found");
  return true;
}
