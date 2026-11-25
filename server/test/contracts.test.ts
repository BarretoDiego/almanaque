import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createAgendaServer, type AgendaServerHandle } from "../src/server.ts";

function fixture(t: TestContext, demoMode?: boolean) {
  const dataDir = mkdtempSync(join(tmpdir(), "agenda-contract-"));
  let handle: AgendaServerHandle | undefined;
  async function close() {
    await handle?.close();
    handle = undefined;
  }
  async function open() {
    handle = createAgendaServer({
      dataDir, demoMode, ownerUsername: "owner", ownerName: "Calendário & Contatos",
      ownerEmail: "owner@example.org", publicUrl: "https://agenda.example.org",
    });
    const server = handle.server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return { ...handle, base: `http://127.0.0.1:${address.port}` };
  }
  t.after(async () => {
    await close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, open, close };
}

async function bootstrap(base: string) {
  const json = { "content-type": "application/json" };
  const started = await fetch(`${base}/v1/admin/pair/start`, { method: "POST" });
  assert.equal(started.status, 201);
  const { secret } = await started.json();
  const claimed = await fetch(`${base}/v1/pair/claim`, {
    method: "POST", headers: json, body: JSON.stringify({ secret, device: "Fixture", nonce: "0123456789abcdef" }),
  });
  assert.equal(claimed.status, 202);
  const { requestId } = await claimed.json();
  const approved = await fetch(`${base}/v1/admin/pair/approve`, {
    method: "POST", headers: json, body: JSON.stringify({ requestId }),
  });
  assert.equal(approved.status, 200);
  const response = await fetch(`${base}/v1/pair/claim/${requestId}`, { headers: { "x-pair-secret": secret } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.match(result.token, /^[a-f0-9]{64}$/);
  return { token: result.token as string, deviceId: result.deviceId as string };
}

async function davPassword(base: string, token: string, scopes?: string) {
  const response = await fetch(`${base}/v1/dav/passwords`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ label: "Cliente DAV de teste", scopes }),
  });
  assert.equal(response.status, 201);
  const { record, password } = await response.json();
  return "Basic " + Buffer.from(`${record.username}:${password}`).toString("base64");
}

const eventIcs = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test Fixture//Calendar//EN",
  "BEGIN:VEVENT", "UID:event-fixture@example.org", "DTSTAMP:20261101T090000Z",
  "DTSTART;VALUE=DATE:20261125", "DTEND;VALUE=DATE:20261126",
  "SUMMARY:Pesquisa & leitura", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

const cardVcf = [
  "BEGIN:VCARD", "VERSION:3.0", "UID:contact-fixture@example.org", "FN:Joana & Lima",
  "N:Lima;Joana;;;", "item1.EMAIL;TYPE=INTERNET:joana@example.org",
  "item1.X-ABLabel:Other", "END:VCARD", "",
].join("\r\n");

test("o QR é de uso único e a segunda solicitação pendente é negada", async (t) => {
  const { pairing } = await fixture(t, false).open();
  const now = 1_000_000;
  const { secret } = pairing.startSession({ serverName: "Teste", urls: ["https://agenda.example.org"], nowMs: now });
  const payload = { secret, device: "Telemóvel", nonce: "0123456789abcdef" };
  const submit = (offset = 0) => pairing.claim("192.0.2.20", payload, now + offset);
  const winner = submit();
  const other = submit();
  assert.ok(winner.ok && other.ok);
  assert.equal(pairing.approveClaim(winner.body.requestId, {}, now + 1).ok, true);
  assert.deepEqual(submit(1), { ok: false, status: 410, error: "secret_used" });
  assert.deepEqual(pairing.pollClaim("192.0.2.20", other.body.requestId, secret, now + 1).body, { status: "denied" });
});

test("prazo do claim termina antes do convite e a entrega tolera polling tardio", async (t) => {
  const { pairing } = await fixture(t, false).open();
  const now = 1_000_000;
  const ip = "192.0.2.20";
  const { secret } = pairing.startSession({ serverName: "Teste", urls: ["https://agenda.example.org"], nowMs: now });
  const payload = { secret, device: "Telemóvel", nonce: "0123456789abcdef" };
  const first = pairing.claim(ip, payload, now);
  assert.ok(first.ok);
  assert.deepEqual(pairing.pollClaim(ip, first.body.requestId, secret, now + 119_999).body, { status: "pending" });
  assert.deepEqual(pairing.pollClaim(ip, first.body.requestId, secret, now + 120_001).body, { status: "expired" });
  const secondAt = now + 121_000;
  const second = pairing.claim(ip, payload, secondAt);
  assert.ok(second.ok);
  const id = second.body.requestId;
  assert.equal(pairing.approveClaim(id, {}, secondAt).ok, true);
  const deliveredAt = secondAt + 61_000;
  const delivery = pairing.pollClaim(ip, id, secret, deliveredAt).body;
  assert.equal(delivery.status, "approved");
  assert.match(String(delivery.token), /^[a-f0-9]{64}$/);
  assert.equal(pairing.pollClaim(ip, id, secret, deliveredAt + 60_000).body.token, delivery.token);
  assert.deepEqual(pairing.pollClaim(ip, id, secret, deliveredAt + 60_001).body, { status: "expired" });

  const unused = pairing.startSession({ serverName: "Teste", urls: ["https://agenda.example.org"], nowMs: now + 610_000 });
  assert.deepEqual(pairing.claim(ip, { ...payload, secret: unused.secret }, now + 1_210_001),
    { ok: false, status: 404, error: "invalid_or_expired_secret" });
});

test("revogar um dispositivo invalida seu Bearer e a senha DAV vinculada após reinício", async (t) => {
  const runtime = fixture(t, false);
  const { base } = await runtime.open();
  const device = await bootstrap(base);
  const fallback = await bootstrap(base);
  assert.notEqual(device.token, fallback.token);
  assert.notEqual(device.deviceId, fallback.deviceId);
  const basic = await davPassword(base, device.token);
  const dav = (url: string) => fetch(`${url}/dav/`, { method: "PROPFIND", headers: { authorization: basic } });
  assert.equal((await dav(base)).status, 207);
  const persisted = readFileSync(join(runtime.dataDir, "devices.json"), "utf8");
  assert.ok(!persisted.includes(device.token) && !persisted.includes(fallback.token));
  assert.match(persisted, new RegExp(createHash("sha256").update(device.token).digest("hex")));
  const revoked = await fetch(`${base}/v1/admin/devices/${device.deviceId}`, {
    method: "DELETE", headers: { authorization: `Bearer ${fallback.token}` },
  });
  assert.equal(revoked.status, 200);
  await runtime.close();

  const { base: reopened } = await runtime.open();
  assert.equal((await fetch(`${reopened}/v1/calendars`, { headers: { authorization: `Bearer ${device.token}` } })).status, 401);
  assert.equal((await fetch(`${reopened}/v1/calendars`, { headers: { authorization: `Bearer ${fallback.token}` } })).status, 200);
  const denied = await dav(reopened);
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("www-authenticate") ?? "", /^Basic /);
});

test("CalDAV multiget resolve caminhos de cliente e sinaliza recursos ausentes individualmente", async (t) => {
  const { base } = await fixture(t, false).open();
  const { token } = await bootstrap(base);
  const authorization = await davPassword(base, token);
  const collection = "/dav/calendars/owner/pessoal/";
  const recorded = collection + "Apple%20Cal%20Fixture.ics";
  const missing = collection + "DAVx5-removed.ics";
  const put = await fetch(base + recorded, {
    method: "PUT", headers: { authorization, "content-type": "text/calendar", "if-none-match": "*" }, body: eventIcs,
  });
  assert.equal(put.status, 201);
  const response = await fetch(base + collection, {
    method: "REPORT",
    headers: { authorization, depth: "1", "content-type": "application/xml" },
    body: `<cal:calendar-multiget xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
      <d:prop><d:getetag/><cal:calendar-data/></d:prop>
      <d:href>${base + recorded}</d:href><d:href>${missing}</d:href>
    </cal:calendar-multiget>`,
  });
  assert.equal(response.status, 207);
  const xml = await response.text();
  assert.ok(xml.includes(`<D:href>${recorded}</D:href>`));
  assert.match(xml, /UID:event-fixture@example\.org/);
  assert.match(xml, /DTSTART;VALUE=DATE:20261125/);
  assert.match(xml, /SUMMARY:Pesquisa &amp; leitura/);
  assert.ok(xml.includes(`<D:href>${missing}</D:href><D:status>HTTP/1.1 404 Not Found`));
});

test("CardDAV vCard 3.0 mantém campos Apple e delta de remoção após reinício", async (t) => {
  const runtime = fixture(t, false);
  const { base } = await runtime.open();
  const { token } = await bootstrap(base);
  const authorization = await davPassword(base, token);
  const collection = "/dav/addressbooks/owner/contatos/";
  const resource = collection + "iOS%20Contacts.vcf";
  const put = await fetch(base + resource, {
    method: "PUT", headers: { authorization, "content-type": "text/vcard", "if-none-match": "*" }, body: cardVcf,
  });
  assert.equal(put.status, 201);
  const etag = put.headers.get("etag");
  assert.ok(etag);
  const download = await fetch(base + resource, { headers: { authorization } });
  assert.equal(await download.text(), cardVcf);

  const sync = (origin: string, syncToken: string) => fetch(origin + collection, {
    method: "REPORT", headers: { authorization, "content-type": "application/xml" },
    body: `<sync-collection xmlns="DAV:"><sync-token>${syncToken}</sync-token>
      <sync-level>1</sync-level><prop><getetag/></prop></sync-collection>`,
  });
  const initial = await sync(base, "");
  assert.equal(initial.status, 207);
  const initialXml = await initial.text();
  assert.ok(initialXml.includes(resource));
  const revision = initialXml.match(/<D:sync-token>([^<]+)<\/D:sync-token>/)?.[1];
  assert.ok(revision);

  await runtime.close();
  const { base: reopened } = await runtime.open();
  const remove = (tag: string) => fetch(reopened + resource, { method: "DELETE", headers: { authorization, "if-match": tag } });
  assert.equal((await remove('"outdated"')).status, 412);
  assert.equal((await remove(etag)).status, 204);
  const delta = await sync(reopened, revision);
  assert.equal(delta.status, 207);
  assert.ok((await delta.text()).includes(`<D:href>${resource}</D:href><D:status>HTTP/1.1 404 Not Found`));
});

test("DEMO_MODE=1 cria dados locais idempotentes e o manifesto aponta para a saúde real", async (t) => {
  const previous = process.env.DEMO_MODE;
  process.env.DEMO_MODE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.DEMO_MODE;
    else process.env.DEMO_MODE = previous;
  });
  const runtime = fixture(t);
  const { base, store } = await runtime.open();
  const manifestResponse = await fetch(base + "/.well-known/suite-service.json");
  assert.equal(manifestResponse.status, 200);
  const manifest = await manifestResponse.json();
  const health = await fetch(base + manifest.healthPath);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).demoMode, true);
  const owner = store.getOwnerUser();
  assert.ok(owner);
  const calendars = store.listCalendarsForUser(owner.id);
  assert.deepEqual(calendars.map(({ slug }) => slug).sort(), ["familia", "pessoal", "trabalho"]);
  const events = calendars.flatMap(({ id }) => store.listEventsByCalendar(id).map(({ uid }) => uid)).sort();
  assert.deepEqual(events, ["demo-academia@agenda.suite", "demo-almoco@agenda.suite", "demo-standup@agenda.suite"]);

  await runtime.close();
  const reopened = await runtime.open();
  const reopenedCalendars = reopened.store.listCalendarsForUser(owner.id);
  assert.deepEqual(reopenedCalendars.map(({ id }) => id).sort(), calendars.map(({ id }) => id).sort());
  assert.deepEqual(reopenedCalendars.flatMap(({ id }) => reopened.store.listEventsByCalendar(id).map(({ uid }) => uid)).sort(), events);
});

test("a migração conserva eventos e contatos criados antes da coluna dav_name", async (t) => {
  const runtime = fixture(t, false);
  const { base, store } = await runtime.open();
  const { token } = await bootstrap(base);
  const authorization = await davPassword(base, token);
  const calendar = "/dav/calendars/owner/pessoal/";
  const addressbook = "/dav/addressbooks/owner/contatos/";
  const upload = (resource: string, contentType: string, body: string) => fetch(base + resource, {
    method: "PUT", headers: { authorization, "content-type": contentType }, body,
  });
  assert.equal((await upload(calendar + "old-event.ics", "text/calendar", eventIcs)).status, 201);
  assert.equal((await upload(addressbook + "old-contact.vcf", "text/vcard", cardVcf)).status, 201);
  const owner = store.getOwnerUser();
  assert.ok(owner);
  await runtime.close();
  const legacy = new DatabaseSync(join(runtime.dataDir, "agenda.db"));
  try {
    legacy.exec(`
      DROP INDEX idx_event_dav_name;
      DROP INDEX idx_contact_dav_name;
      ALTER TABLE events DROP COLUMN dav_name;
      ALTER TABLE contacts DROP COLUMN dav_name;
    `);
  } finally {
    legacy.close();
  }
  const { base: reopened } = await runtime.open();
  const storedEvent = await fetch(reopened + calendar + "event-fixture%40example.org.ics", { headers: { authorization } });
  const storedContact = await fetch(reopened + addressbook + "contact-fixture%40example.org.vcf", { headers: { authorization } });
  assert.equal(storedEvent.status, 200);
  assert.equal(storedContact.status, 200);
  assert.equal(await storedEvent.text(), eventIcs);
  assert.equal(await storedContact.text(), cardVcf);
});

test("senhas CalDAV e CardDAV respeitam o escopo concedido", async (t) => {
  const { base } = await fixture(t, false).open();
  const { token } = await bootstrap(base);
  const calendar = "/dav/calendars/owner/pessoal/";
  const addressbook = "/dav/addressbooks/owner/contatos/";
  const propfind = (resource: string, authorization: string) => fetch(base + resource, {
    method: "PROPFIND", headers: { authorization, depth: "0" },
  });
  const calOnly = await davPassword(base, token, "caldav");
  const cardOnly = await davPassword(base, token, "carddav");
  assert.equal((await propfind("/dav/", calOnly)).status, 207);
  assert.equal((await propfind(calendar, calOnly)).status, 207);
  assert.equal((await propfind(addressbook, calOnly)).status, 403);
  assert.equal((await propfind(addressbook, cardOnly)).status, 207);
  assert.equal((await propfind(calendar, cardOnly)).status, 403);
});
