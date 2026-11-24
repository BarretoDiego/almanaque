import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { computeVerificationCodeWeb, parsePairingUriWeb, webHttpsOrigin } from "../../web/src/pairingClient.ts";
import { computeVerificationCode as computeMobileCode, parsePairingUri as parseMobileUri } from "../../mobile/src/pairing.ts";
import { requiresFingerprint } from "../src/tls-policy.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  buildPairingUri,
  computeVerificationCode,
  PAIRING_TEST_VECTOR,
  parsePairingUri,
} from "../src/pairing.ts";
import { expandEventOccurrences, parseIcs, serializeEventToIcs } from "../src/ical.ts";
import { parseVcf, serializeContactToVcf } from "../src/vcard.ts";
import { createAgendaServer, type AgendaServerHandle } from "../src/server.ts";

describe("Agenda E2E Suite", () => {
  let tmpDir: string;
  let handle: AgendaServerHandle;
  let baseUrl: string;
  let ownerToken: string;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "agenda-e2e-"));
    handle = createAgendaServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: tmpDir,
      serverName: "Test HomeLab",
      publicUrl: "https://agenda.mesh.example.org:8550",
      ownerUsername: "owner",
      ownerName: "Test Owner",
      ownerEmail: "owner@example.org",
      demoMode: false,
    });
    await new Promise<void>((resolve) => {
      handle.server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = handle.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await handle.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("validates Pairing v2 vector 625877 in hub, web and mobile, and applies TLS policy by route", async () => {
    const code = computeVerificationCode(PAIRING_TEST_VECTOR.secret, PAIRING_TEST_VECTOR.nonce);
    assert.equal(code, "625877");
    assert.equal(code, PAIRING_TEST_VECTOR.expectedCode);
    assert.equal(await computeVerificationCodeWeb(PAIRING_TEST_VECTOR.secret, PAIRING_TEST_VECTOR.nonce), code);
    assert.equal(computeMobileCode(PAIRING_TEST_VECTOR.secret, PAIRING_TEST_VECTOR.nonce), code);

    // A Headscale + Caddy hostname is accepted without a fingerprint.
    const uri = buildPairingUri({
      scheme: "agenda",
      version: 2,
      name: "Test HomeLab",
      pair: PAIRING_TEST_VECTOR.secret,
      urls: ["https://agenda.mesh.example.org:8550"],
    });
    const parsed = parsePairingUri(uri);
    assert.equal(parsed.scheme, "agenda");
    assert.equal(parsed.pair, PAIRING_TEST_VECTOR.secret);
    assert.deepEqual(parsePairingUriWeb(uri).urls, parsed.urls);
    assert.deepEqual(parseMobileUri(uri).urls, parsed.urls);
    assert.equal(webHttpsOrigin("https://agenda.any-domain.example"), "https://agenda.any-domain.example");
    assert.equal(requiresFingerprint("example.ts.net"), false);
    assert.equal(requiresFingerprint("100.127.4.55"), true);
    assert.equal(requiresFingerprint("100.128.4.55"), false);
    assert.equal(requiresFingerprint("[::ffff:c0a8:102]"), true);
    assert.equal(requiresFingerprint("[fd00::1]"), true);
    assert.throws(() => webHttpsOrigin("https://100.100.2.3"), /fingerprint/);
    assert.throws(() => webHttpsOrigin("http://agenda.any-domain.example"));

    // LAN URL without fp must fail
    assert.throws(() =>
      buildPairingUri({
        scheme: "agenda",
        version: 2,
        name: "Test HomeLab",
        pair: PAIRING_TEST_VECTOR.secret,
        urls: ["https://192.168.1.10:8550"],
      }),
    );

    // LAN URL with valid 64-hex fp succeeds
    const validFp = "a".repeat(64);
    const lanUri = buildPairingUri({
      scheme: "agenda",
      version: 2,
      name: "Test HomeLab",
      pair: PAIRING_TEST_VECTOR.secret,
      urls: ["https://192.168.1.10:8550"],
      fp: validFp,
    });
    assert.equal(parsePairingUri(lanUri).fp, validFp);
    assert.equal(parseMobileUri(lanUri).fp, validFp);
    assert.equal(parsePairingUriWeb(lanUri).fp, validFp);
    assert.throws(() => parseMobileUri(lanUri.replace(/&fp=.*/, "")));
    assert.throws(() => parsePairingUriWeb(uri.replace("agenda:", "outra-suite:")));
  });

  it("exposes /healthz and /.well-known/suite-service.json without secrets", async () => {
    const health = await fetch(`${baseUrl}/healthz`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.app, "agenda");

    const manifest = await fetch(`${baseUrl}/.well-known/suite-service.json`).then((r) => r.json());
    assert.equal(manifest.suite, "barreto-suite");
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.app, "agenda");
    assert.equal(manifest.pairing.version, 2);
    assert.equal(manifest.pairing.scheme, "agenda://pair");
    assert.equal(manifest.license, "AGPL-3.0-or-later");
    assert.ok(manifest.capabilities.includes("caldav"));
    assert.ok(manifest.capabilities.includes("carddav"));
    assert.ok(!JSON.stringify(manifest).includes("token"));
  });

  it("executes full Pairing v2 handshake (claim -> approve -> poll -> ack -> Bearer) and hashes token in devices.json", async () => {
    const startRes = await fetch(`${baseUrl}/v1/admin/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 201);
    const session = (await startRes.json()) as { secret: string; uri: string; qrDataUrl: string };
    assert.ok(session.uri.startsWith("agenda://pair?v=2"));
    assert.ok(session.qrDataUrl.startsWith("data:image/png;base64,"));

    const nonce = "0123456789abcdef";
    const expectedCode = computeVerificationCode(session.secret, nonce);

    const claimRes = await fetch(`${baseUrl}/v1/pair/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: session.secret,
        device: "Pixel 9 Test",
        platform: "android",
        nonce,
      }),
    });
    assert.equal(claimRes.status, 202);
    const claim = (await claimRes.json()) as { requestId: string; code: string; expiresInSec: number };
    assert.equal(claim.code, expectedCode);

    // Approve via admin
    const approveRes = await fetch(`${baseUrl}/v1/admin/pair/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: claim.requestId, role: "owner" }),
    });
    assert.equal(approveRes.status, 200);

    // Reusing secret after approval must return 410 secret_used
    const reuseRes = await fetch(`${baseUrl}/v1/pair/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: session.secret, device: "Late Device", platform: "ios", nonce }),
    });
    assert.equal(reuseRes.status, 410);

    // Poll retrieves token
    const pollRes = await fetch(`${baseUrl}/v1/pair/claim/${claim.requestId}`, {
      headers: { "X-Pair-Secret": session.secret },
    });
    assert.equal(pollRes.status, 200);
    const poll = (await pollRes.json()) as { status: string; token: string; deviceId: string; role: string };
    assert.equal(poll.status, "approved");
    assert.match(poll.token, /^[0-9a-f]{64}$/);
    ownerToken = poll.token;

    // Ack wipes in-memory token copy
    const ackRes = await fetch(`${baseUrl}/v1/pair/claim/${claim.requestId}/ack`, {
      method: "POST",
      headers: { "X-Pair-Secret": session.secret },
    });
    assert.equal(ackRes.status, 200);
    const pollAfterAck = await fetch(`${baseUrl}/v1/pair/claim/${claim.requestId}`, {
      headers: { "X-Pair-Secret": session.secret },
    });
    assert.equal(pollAfterAck.status, 404);

    // Verify Bearer /v1/pair works
    const verifyRes = await fetch(`${baseUrl}/v1/pair`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(verifyRes.status, 200);
    const verified = (await verifyRes.json()) as { app: string; role: string; deviceId: string };
    assert.equal(verified.app, "agenda");
    assert.equal(verified.role, "owner");

    // Verify devices.json does NOT contain raw token, only SHA-256 hash
    const devicesFile = readFileSync(join(tmpDir, "devices.json"), "utf8");
    assert.ok(!devicesFile.includes(ownerToken));
    assert.ok(devicesFile.includes(poll.deviceId));
  });

  it("parses, serializes, and expands RFC 5545 RRULE recurrences, EXDATE, VALARM, and .ics invites", () => {
    const ics = serializeEventToIcs({
      uid: "recur-test-1@agenda.suite",
      summary: "Reunião Semanal",
      description: "Linha 1\nLinha 2, com vírgula; e ponto e vírgula",
      location: "Sala 1",
      dtstart: "2026-11-02T14:00:00.000Z", // Monday
      dtend: "2026-11-02T15:00:00.000Z",
      allDay: false,
      timezone: "America/Sao_Paulo",
      rrule: "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4",
      exdates: ["2026-11-04T14:00:00.000Z"], // Skip first Wednesday
      alarms: [{ action: "DISPLAY", triggerMinutesBefore: 15, description: "Em 15 min" }],
      attendees: [{ email: "convidado@example.org", name: "Convidado", partstat: "NEEDS-ACTION" }],
      organizer: "owner@example.org",
    });

    const parsed = parseIcs(ics);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].summary, "Reunião Semanal");
    assert.equal(parsed[0].description, "Linha 1\nLinha 2, com vírgula; e ponto e vírgula");
    assert.equal(parsed[0].alarms.length, 1);
    assert.equal(parsed[0].alarms[0].triggerMinutesBefore, 15);
    assert.equal(parsed[0].attendees.length, 1);

    const occs = expandEventOccurrences(
      {
        ...parsed[0],
        id: "ev-1",
        calendarId: "cal-1",
        rawIcs: ics,
        etag: '"e1"',
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
      },
      "2026-11-01T00:00:00.000Z",
      "2026-11-30T23:59:59.000Z",
    );
    // 4 generated occurrences (Nov 2, Nov 4, Nov 9, Nov 11) minus 1 EXDATE (Nov 4) = 3
    assert.equal(occs.length, 3);
    assert.deepEqual(
      occs.map((o) => o.start.slice(0, 10)),
      ["2026-11-02", "2026-11-09", "2026-11-11"],
    );
  });

  it("keeps local event times across daylight-saving changes and round-trips named timezones", () => {
    const ics = serializeEventToIcs({
      uid: "dst-check", summary: "Reunião",
      dtstart: "2026-03-04T14:00:00.000Z", dtend: "2026-03-04T15:00:00.000Z",
      timezone: "America/New_York", rrule: "FREQ=WEEKLY;COUNT=3",
    });
    assert.match(ics, /DTSTART;TZID=America\/New_York:20260304T090000/);
    const [parsed] = parseIcs(ics);
    assert.equal(parsed.dtstart, "2026-03-04T14:00:00.000Z");
    const event = {
      ...parsed, id: "dst-check", calendarId: "example", rawIcs: ics,
      etag: '"dst"', createdAt: parsed.dtstart, updatedAt: parsed.dtstart,
    };
    assert.deepEqual(
      expandEventOccurrences(event, "2026-03-01T00:00:00Z", "2026-04-01T00:00:00Z").map((occurrence) => occurrence.start),
      ["2026-03-04T14:00:00.000Z", "2026-03-11T13:00:00.000Z", "2026-03-18T13:00:00.000Z"],
    );
  });

  it("parses and serializes vCard 4.0 .vcf and projects contact birthdays into calendar events", async () => {
    const vcf = serializeContactToVcf({
      uid: "contact-maria@agenda.suite",
      fullName: "Maria Silva",
      givenName: "Maria",
      familyName: "Silva",
      org: "Instituto Livre",
      emails: [{ type: "work", value: "maria@example.org" }],
      phones: [{ type: "cell", value: "+55 11 91234-5678" }],
      addresses: [{ type: "home", street: "Rua das Flores, 100", city: "Curitiba", region: "PR", country: "Brasil" }],
      birthday: "1992-11-24",
      groups: ["Família", "Amigos"],
      note: "Aniversariante",
    });

    const parsed = parseVcf(vcf);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].fullName, "Maria Silva");
    assert.equal(parsed[0].birthday, "1992-11-24");
    assert.deepEqual(parsed[0].groups, ["Família", "Amigos"]);
    assert.equal(parsed[0].addresses[0].city, "Curitiba");

    // Import via REST API
    const importRes = await fetch(`${baseUrl}/v1/contacts/import.vcf`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "text/vcard" },
      body: vcf,
    });
    assert.equal(importRes.status, 200);
    const imported = (await importRes.json()) as { importedCount: number };
    assert.equal(imported.importedCount, 1);

    // Export via REST API
    const exportVcf = await fetch(`${baseUrl}/v1/contacts/export.vcf`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.text());
    assert.ok(exportVcf.includes("VERSION:4.0"));
    assert.ok(exportVcf.includes("FN:Maria Silva"));

    // Verify birthday automatically appears in /v1/events for Nov 2026
    const evsRes = await fetch(
      `${baseUrl}/v1/events?from=2026-11-01T00:00:00.000Z&to=2026-11-30T23:59:59.000Z&includeBirthdays=1`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    ).then((r) => r.json());
    const bday = evsRes.occurrences.find((o: { source: string }) => o.source === "birthday");
    assert.ok(bday, "Expected birthday occurrence in calendar feed");
    assert.ok(bday.summary.includes("Maria Silva"));
    assert.equal(bday.start.slice(0, 10), "2026-11-24");
  });

  it("completes full CalDAV & CardDAV handshakes with revocable app password, ETag checks, and Apple .mobileconfig", async () => {
    // Well-known redirects
    const wkCal = await fetch(`${baseUrl}/.well-known/caldav`, { redirect: "manual" });
    assert.equal(wkCal.status, 301);
    assert.equal(wkCal.headers.get("location"), "/dav/");

    const wkCard = await fetch(`${baseUrl}/.well-known/carddav`, { redirect: "manual" });
    assert.equal(wkCard.status, 301);
    assert.equal(wkCard.headers.get("location"), "/dav/");

    // OPTIONS announces calendar-access & addressbook
    const optRes = await fetch(`${baseUrl}/dav/`, { method: "OPTIONS" });
    assert.equal(optRes.status, 200);
    assert.ok(optRes.headers.get("dav")?.includes("calendar-access"));
    assert.ok(optRes.headers.get("dav")?.includes("addressbook"));

    // Create revocable per-device DAV app password
    const passRes = await fetch(`${baseUrl}/v1/dav/passwords`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "iPhone CalDAV" }),
    });
    assert.equal(passRes.status, 201);
    const { record: passRec, password: davPassword } = (await passRes.json()) as {
      record: { id: string; username: string };
      password: string;
    };
    const basicAuth = "Basic " + Buffer.from(`${passRec.username}:${davPassword}`).toString("base64");

    // 1) PROPFIND /dav/ -> principal
    const propRoot = await fetch(`${baseUrl}/dav/`, {
      method: "PROPFIND",
      headers: { Authorization: basicAuth, Depth: "0" },
    });
    assert.equal(propRoot.status, 207);
    const rootXml = await propRoot.text();
    assert.ok(rootXml.includes("/dav/principals/owner/"));

    // 2) PROPFIND principal -> calendar-home-set & addressbook-home-set
    const propPrin = await fetch(`${baseUrl}/dav/principals/owner/`, {
      method: "PROPFIND",
      headers: { Authorization: basicAuth, Depth: "0" },
    });
    assert.equal(propPrin.status, 207);
    const prinXml = await propPrin.text();
    assert.ok(prinXml.includes("/dav/calendars/owner/"));
    assert.ok(prinXml.includes("/dav/addressbooks/owner/"));

    // 3) PUT event via CalDAV
    const calIcs = serializeEventToIcs({
      uid: "caldav-ev-1",
      summary: "Consulta Médica",
      dtstart: "2026-11-25T13:00:00.000Z",
      dtend: "2026-11-25T14:00:00.000Z",
      allDay: false,
      timezone: "America/Sao_Paulo",
    });
    const putEv = await fetch(`${baseUrl}/dav/calendars/owner/pessoal/apple-request-017.ics`, {
      method: "PUT",
      headers: { Authorization: basicAuth, "Content-Type": "text/calendar; charset=utf-8" },
      body: calIcs,
    });
    assert.equal(putEv.status, 201);
    const etag = putEv.headers.get("etag");
    assert.ok(etag);
    const getEvent = await fetch(`${baseUrl}/dav/calendars/owner/pessoal/apple-request-017.ics`, {
      headers: { Authorization: basicAuth },
    });
    assert.equal(getEvent.headers.get("etag"), etag);
    assert.equal(await getEvent.text(), calIcs);

    const invalidRestCredential = await fetch(`${baseUrl}/v1/calendar`, { headers: { Authorization: basicAuth } });
    assert.equal(invalidRestCredential.status, 401);

    // 4) Stale If-Match returns 412 Precondition Failed
    const badPut = await fetch(`${baseUrl}/dav/calendars/owner/pessoal/apple-request-017.ics`, {
      method: "PUT",
      headers: { Authorization: basicAuth, "If-Match": '"stale-etag"', "Content-Type": "text/calendar" },
      body: calIcs,
    });
    assert.equal(badPut.status, 412);

    // 5) REPORT calendar-query returns calendar-data
    const reportCal = await fetch(`${baseUrl}/dav/calendars/owner/pessoal/`, {
      method: "REPORT",
      headers: { Authorization: basicAuth, Depth: "1", "Content-Type": "application/xml" },
      body: `<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
        <D:prop><D:getetag/><C:calendar-data/></D:prop>
        <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">
          <C:time-range start="20261124T000000Z" end="20261126T235959Z"/>
        </C:comp-filter></C:comp-filter></C:filter>
      </C:calendar-query>`,
    });
    assert.equal(reportCal.status, 207);
    const reportXml = await reportCal.text();
    assert.ok(reportXml.includes("Consulta Médica"));
    assert.ok(reportXml.includes('<D:getetag>' + etag.replaceAll('"', "&quot;") + '</D:getetag>'));

    // 6) PUT & REPORT vCard via CardDAV
    const cardVcf = serializeContactToVcf({
      uid: "carddav-c-1",
      fullName: "Carlos Pereira",
      phones: [{ type: "cell", value: "+55 31 97777-0000" }],
    });
    const putCard = await fetch(`${baseUrl}/dav/addressbooks/owner/contatos/client-chosen%20contact.vcf`, {
      method: "PUT",
      headers: { Authorization: basicAuth, "Content-Type": "text/vcard; charset=utf-8" },
      body: cardVcf,
    });
    assert.equal(putCard.status, 201);

    const reportCard = await fetch(`${baseUrl}/dav/addressbooks/owner/contatos/`, {
      method: "REPORT",
      headers: { Authorization: basicAuth, Depth: "1", "Content-Type": "application/xml" },
      body: `<CR:addressbook-multiget xmlns:D="DAV:" xmlns:CR="urn:ietf:params:xml:ns:carddav">
        <D:prop><D:getetag/><CR:address-data/></D:prop>
        <D:href>/dav/addressbooks/owner/contatos/client-chosen%20contact.vcf</D:href>
      </CR:addressbook-multiget>`,
    });
    assert.equal(reportCard.status, 207);
    assert.ok((await reportCard.text()).includes("Carlos Pereira"));

    async function syncCalendar(token = "") {
      return fetch(`${baseUrl}/dav/calendars/owner/pessoal/`, {
        method: "REPORT",
        headers: { Authorization: basicAuth, "Content-Type": "application/xml" },
        body: `<D:sync-collection xmlns:D="DAV:"><D:sync-token>${token}</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`,
      });
    }
    const initialSync = await syncCalendar();
    assert.equal(initialSync.status, 207);
    const syncXml = await initialSync.text();
    assert.match(syncXml, /apple-request-017\.ics/);
    const syncToken = syncXml.match(/<D:sync-token>([^<]+)<\/D:sync-token>/)?.[1];
    assert.ok(syncToken);
    const unchanged = await syncCalendar(syncToken);
    assert.equal(unchanged.status, 207);
    assert.doesNotMatch(await unchanged.text(), /apple-request-017/);

    // 7) DELETE via CalDAV & CardDAV
    const delEv = await fetch(`${baseUrl}/dav/calendars/owner/pessoal/apple-request-017.ics`, {
      method: "DELETE",
      headers: { Authorization: basicAuth, "If-Match": etag! },
    });
    assert.equal(delEv.status, 204);
    const changed = await syncCalendar(syncToken);
    assert.equal(changed.status, 207);
    assert.match(await changed.text(), /apple-request-017\.ics<\/D:href><D:status>HTTP\/1\.1 404 Not Found/);
    assert.equal((await syncCalendar("urn:unknown")).status, 403);
    const deletedCard = await fetch(`${baseUrl}/dav/addressbooks/owner/contatos/client-chosen%20contact.vcf`, {
      method: "DELETE", headers: { Authorization: basicAuth, "If-Match": putCard.headers.get("etag")! },
    });
    assert.equal(deletedCard.status, 204);

    // 8) Generate Apple .mobileconfig
    const mcRes = await fetch(`${baseUrl}/v1/dav/mobileconfig`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "MacBook Pro" }),
    });
    assert.equal(mcRes.status, 200);
    const mcXml = await mcRes.text();
    assert.ok(mcXml.includes("com.apple.caldav.account"));
    assert.ok(mcXml.includes("com.apple.carddav.account"));
    assert.ok(mcXml.includes("agenda.mesh.example.org"));

    // 9) Revoke DAV app password and confirm immediate 401
    const revokeRes = await fetch(`${baseUrl}/v1/dav/passwords/${passRec.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await fetch(`${baseUrl}/dav/`, {
      method: "PROPFIND",
      headers: { Authorization: basicAuth, Depth: "0" },
    });
    assert.equal(afterRevoke.status, 401);
  });

  it("enforces shared calendar permissions (read vs write) and syncs Caderno tasks feed", async () => {
    // Owner creates two shared calendars: one read-only, one read+write
    const calReadRes = await fetch(`${baseUrl}/v1/calendars`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Feriados Família", color: "#10B981" }),
    }).then((r) => r.json());
    const calWriteRes = await fetch(`${baseUrl}/v1/calendars`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Viagem Grupo", color: "#8B5CF6" }),
    }).then((r) => r.json());

    // Share with friend "julia"
    const s1 = await fetch(`${baseUrl}/v1/calendars/${calReadRes.calendar.id}/shares`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ username: "julia", displayName: "Júlia", permission: "read" }),
    });
    assert.equal(s1.status, 201);
    const { user: juliaUser } = (await s1.json()) as { user: { id: string; username: string } };

    const s2 = await fetch(`${baseUrl}/v1/calendars/${calWriteRes.calendar.id}/shares`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ username: "julia", permission: "write" }),
    });
    assert.equal(s2.status, 201);

    // Pair a friend device for Júlia
    const friendRawToken = "f".repeat(64);
    handle.store.registerDevice({
      userId: juliaUser.id,
      name: "iPhone Júlia",
      platform: "ios",
      role: "friend",
      rawToken: friendRawToken,
    });

    // Júlia sees ONLY the two shared calendars (not owner's private "pessoal")
    const juliaCals = await fetch(`${baseUrl}/v1/calendars`, {
      headers: { Authorization: `Bearer ${friendRawToken}` },
    }).then((r) => r.json());
    const slugs = juliaCals.calendars.map((c: { slug: string }) => c.slug).sort();
    assert.deepEqual(slugs, ["feriados-familia", "viagem-grupo"]);

    // Júlia CANNOT write to read-only shared calendar
    const deniedWrite = await fetch(`${baseUrl}/v1/events`, {
      method: "POST",
      headers: { Authorization: `Bearer ${friendRawToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        calendarId: calReadRes.calendar.id,
        summary: "Não permitido",
        dtstart: "2026-12-01T10:00:00.000Z",
        dtend: "2026-12-01T11:00:00.000Z",
      }),
    });
    assert.equal(deniedWrite.status, 403);

    // Júlia CAN write to read+write shared calendar
    const allowedWrite = await fetch(`${baseUrl}/v1/events`, {
      method: "POST",
      headers: { Authorization: `Bearer ${friendRawToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        calendarId: calWriteRes.calendar.id,
        summary: "Voo para Floripa",
        dtstart: "2026-12-10T10:00:00.000Z",
        dtend: "2026-12-10T12:00:00.000Z",
      }),
    });
    assert.equal(allowedWrite.status, 201);
    const { event: createdEv } = (await allowedWrite.json()) as { event: { id: string } };

    // Download .ics invite for the event
    const inviteIcs = await fetch(`${baseUrl}/v1/events/${createdEv.id}/invite.ics`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.text());
    assert.ok(inviteIcs.includes("METHOD:REQUEST"));
    assert.ok(inviteIcs.includes("Voo para Floripa"));

    // Push Caderno task with deadline & verify it appears in owner's events feed
    const cadernoRes = await fetch(`${baseUrl}/v1/integrations/caderno/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        tasks: [
          {
            externalId: "task-42",
            title: "Entregar relatório mensal",
            dueAt: "2026-11-28T18:00:00.000Z",
            priority: "high",
          },
        ],
      }),
    });
    assert.equal(cadernoRes.status, 200);

    const ownerEvents = await fetch(
      `${baseUrl}/v1/events?from=2026-11-25T00:00:00.000Z&to=2026-11-30T23:59:59.000Z&includeTasks=1`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    ).then((r) => r.json());
    const cadernoEv = ownerEvents.occurrences.find((o: { source: string }) => o.source === "caderno");
    assert.ok(cadernoEv, "Expected Caderno task in owner event occurrences");
    assert.ok(cadernoEv.summary.includes("Entregar relatório mensal"));
  });
  it("protects the local bootstrap and advertises configured custom HTTPS without a fake hostname", async () => {
    const url = `${baseUrl}/v1/admin/pair/start`;
    const remote = await fetch(url, {
      method: "POST", headers: { "X-Forwarded-For": "100.64.0.17", "X-Forwarded-Proto": "https" },
    });
    assert.equal(remote.status, 403);
    const foreignOrigin = await fetch(url, { method: "POST", headers: { Origin: "https://unrelated.example" } });
    assert.equal(foreignOrigin.status, 403);
    const local = await fetch(url, { method: "POST" });
    assert.equal(local.status, 201);
    assert.deepEqual(parsePairingUri((await local.json()).uri).urls, ["https://agenda.mesh.example.org:8550"]);

    const originalUrl = handle.config.publicUrl;
    try {
      handle.config.publicUrl = null;
      const unconfigured = await fetch(url, { method: "POST" });
      assert.equal(unconfigured.status, 400);
      const [status, response] = await new Promise<[number | undefined, string]>((resolve, reject) => {
        const forwarded = request(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${ownerToken}`, "X-Forwarded-For": "100.64.0.17",
            "X-Forwarded-Proto": "https", Host: "agenda.caddy.example:8550" },
        }, (incoming) => {
          let body = "";
          incoming.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
          incoming.on("end", () => resolve([incoming.statusCode, body]));
          incoming.on("error", reject);
        });
        forwarded.on("error", reject);
        forwarded.end();
      });
      assert.equal(status, 201, response);
      assert.deepEqual(parsePairingUri(JSON.parse(response).uri).urls, ["https://agenda.caddy.example:8550"]);
    } finally {
      handle.config.publicUrl = originalUrl;
    }
  });

  it("pulls the Caderno task contract, filters undated tasks and reconciles deletions", async () => {
    const dueDate = "2026-11-27";
    let tasks = [
      { id: "note:1", text: "Conferir calendário", dueDate, completed: false, priority: "high" },
      { id: "note:2", text: "Sem prazo", dueDate: null },
    ];
    let observed: { url?: string; authorization?: string } = {};
    const upstream = createServer((req, res) => {
      observed = { url: req.url, authorization: req.headers.authorization };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ tasks }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const { port } = upstream.address() as AddressInfo;
    const oldUrl = handle.config.cadernoUrl;
    const oldToken = handle.config.cadernoToken;
    handle.config.cadernoUrl = `http://127.0.0.1:${port}`;
    handle.config.cadernoToken = "fixture-caderno";
    const sync = () => fetch(`${baseUrl}/v1/integrations/caderno/sync`, {
      method: "POST", headers: { Authorization: `Bearer ${ownerToken}` },
    });
    try {
      const first = await sync();
      assert.equal(first.status, 200);
      assert.equal((await first.json()).syncedCount, 1);
      assert.deepEqual(observed, { url: "/v1/tasks?due=all", authorization: "Bearer fixture-caderno" });
      assert.deepEqual(handle.store.listCadernoTasks().map((task) => [task.externalId, task.title, task.dueAt]), [
        ["note:1", "Conferir calendário", dueDate],
      ]);
      tasks = [];
      assert.equal((await sync()).status, 200);
      assert.deepEqual(handle.store.listCadernoTasks(), []);
    } finally {
      handle.config.cadernoUrl = oldUrl;
      handle.config.cadernoToken = oldToken;
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

});
