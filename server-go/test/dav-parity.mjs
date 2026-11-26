import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgendaServer } from "../../server/src/server.ts";
import { computeVerificationCode } from "../../server/src/pairing.ts";

test("native DAV ports read legacy credentials, folders and sync snapshots and write compatible data", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "almanaque-go-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "agenda");
  execFileSync("go", ["build", "-o", bin, "./cmd/agenda"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    stdio: "inherit",
  });
  const old = createAgendaServer({ dataDir: dir, demoMode: false });
  old.server.listen(0, "127.0.0.1");
  await once(old.server, "listening");
  const original = `http://127.0.0.1:${old.server.address().port}`;
  const owner = old.store.getOwnerUser();
  const device = "e".repeat(64);
  old.store.registerDevice({ userId: owner.id, name: "Fixture", platform: "web", role: "owner", rawToken: device });
  const friend = old.store.createUser({ username: "friend", displayName: "Fixture Friend", role: "friend" });
  const friendKey = "d".repeat(64);
  old.store.registerDevice({ userId: friend.id, name: "Fixture Friend", platform: "web", role: "friend", rawToken: friendKey });
  const cal = old.store.listCalendarsForUser(owner.id)[0];
  old.store.shareCalendar(cal.id, friend.id, "read");

  const password = old.store.createDavAppPassword({ userId: owner.id, label: "Fixture", scopes: "caldav,carddav" });
  const scope = old.store.createDavAppPassword({ userId: owner.id, label: "Scope", scopes: "caldav" });
  const encode = ({ record, password }) => `Basic ${Buffer.from(`${record.username}:${password}`).toString("base64")}`;
  const auth = encode(password);
  const request = (base, path, { method = "GET", auth: supplied = auth, headers = {}, body } = {}) =>
    fetch(base + path, { method, headers: { Authorization: supplied, ...headers }, body, redirect: "manual" });
  const sync = (base, collection, syncToken) =>
    request(base, collection, { method: "REPORT", body: `<D:sync-collection xmlns:D="DAV:"><D:sync-token>${syncToken}</D:sync-token>
      <D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>` });
  const matchToken = (xml) => xml.match(/<D:sync-token>([^<]+)<\/D:sync-token>/)?.[1];
  const calPath = "/dav/calendars/owner/pessoal/";
  const eventPath = calPath + "Apple%20Calendar.ics";
  const bookPath = "/dav/addressbooks/owner/contatos/";
  const cardPath = bookPath + "iOS%20Contacts.vcf";
  const calendar = [
    "BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//Fixture//EN","BEGIN:VEVENT","UID:apple-test@example.org",
    "DTSTART;TZID=America/New_York:20260301T090000","DTEND;TZID=America/New_York:20260301T100000",
    "RRULE:FREQ=WEEKLY;COUNT=3","EXDATE;TZID=America/New_York:20260308T090000",
    "SUMMARY:Pesquisa & leitura","BEGIN:VALARM","ACTION:DISPLAY","TRIGGER:-PT30M",
    "DESCRIPTION:Alerta do evento","END:VALARM","END:VEVENT","END:VCALENDAR","",
  ].join("\r\n");
  const vcard = [
    "BEGIN:VCARD","VERSION:3.0","UID:contact-fixture@example.org","FN:Joana & Lima","N:Lima;Joana;;;",
    "item1.EMAIL;TYPE=INTERNET:joana@example.org","item1.X-ABLabel:Other","BDAY:20000105","END:VCARD","",
  ].join("\r\n");
  let oldETag, originalSyncToken;
  try {
    assert.equal((await request(original, eventPath, { method:"PUT", body:calendar })).status, 201);
    const card = await request(original, cardPath, { method:"PUT", body:vcard });
    assert.equal(card.status, 201);
    oldETag = card.headers.get("etag");
    originalSyncToken = matchToken(await (await sync(original, bookPath, "")).text());
    assert.ok(originalSyncToken);
  } finally {
    await old.close();
  }
  const run = async (callback, overrides = {}) => {
    const process = spawn(bin, [], { env: { ...globalThis.process.env, AGENDA_DATA_DIR: dir, AGENDA_PORT: "0", AGENDA_PUBLIC_URL: "https://agenda.fixture.example:8550", ...overrides } });
    const exit = once(process,"exit");
    try {
      const [line] = await Promise.race([
        once(process.stderr,"data"),
        exit.then(([code]) => { throw new Error(`Almanaque Go exited: ${code}`); }),
      ]);
      const base = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      assert.ok(base, String(line));
      await callback(base);
    } finally {
      process.kill("SIGTERM");
      await exit;
    }
  };
  const report = (base, path, start, end) => request(base,path,{
    method:"REPORT",
    body:`<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"><C:calendar-data/><C:time-range start="${start}" end="${end}"/></C:calendar-query>`,
  });
  const api = (base, path, method = "GET", data, token = device, headers = {}) => fetch(base + path, {
    method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  let revokedDevice, revokedDav;
  const moved = calendar.replace("Pesquisa & leitura","Evento editado com Go");
  const writtenCard = vcard.replace("contact-fixture@example.org","new-contact@example.org").replace("Joana & Lima","Contato Novo");
  await run(async (base) => {
    const manifest = await (await fetch(base + "/.well-known/suite-service.json")).json();
    assert.equal(manifest.suite, "selfstream");
    assert.equal(manifest.app, "almanaque");
    assert.equal((await fetch(base + manifest.healthPath)).status, 200);
    const blocked = await api(base, "/v1/admin/pair/start", "POST", {}, "", { Origin: "https://external.example" });
    assert.equal(blocked.status,403);
    const invitation = await (await api(base, "/v1/admin/pair/start", "POST")).json();
    assert.match(invitation.qrDataUrl,/^data:image\/png;base64,/);
    assert.equal(new URL(invitation.uri).searchParams.get("url"),"https://agenda.fixture.example:8550");
    const nonce = "0123456789abcdef";
    const first = await (await api(base, "/v1/pair/claim", "POST", { secret:invitation.secret, nonce, device:"Test first" })).json();
    assert.equal(first.code,computeVerificationCode(invitation.secret,nonce));
    const nextInvitation = await (await api(base,"/v1/admin/pair/start","POST")).json();
    const discarded = await (await api(base, "/v1/pair/claim", "POST", { secret:invitation.secret, nonce, device:"Test discarded" })).json();
    assert.equal((await api(base,"/v1/admin/pair/approve","POST",{requestId:first.requestId})).status,200);
    const delivery = (requestId,secret,method="GET",suffix="") => api(base,`/v1/pair/claim/${requestId}`+suffix,method,undefined,"",{"X-Pair-Secret":secret});
    assert.equal((await (await delivery(discarded.requestId,invitation.secret)).json()).status,"denied");
    assert.equal((await api(base, "/v1/pair/claim", "POST", { secret:nextInvitation.secret, nonce, device:"Other session" })).status,202);
    const issued = await (await delivery(first.requestId,invitation.secret)).json();
    assert.match(issued.token,/^[a-f0-9]{64}$/);
    assert.equal((await delivery(first.requestId,invitation.secret,"POST","/ack")).status,200);
    assert.equal((await delivery(first.requestId,invitation.secret)).status,404);
    assert.equal((await api(base,"/v1/pair","GET",undefined,issued.token)).status,200);
    const appPassword = await (await api(base,"/v1/dav/passwords","POST",{label:"Go Apple"},issued.token)).json();
    assert.equal(appPassword.record.deviceId,issued.deviceId);
    assert.equal((await request(base,"/dav/",{method:"PROPFIND",auth:encode(appPassword)})).status,207);
    const profile = await api(base,"/v1/dav/mobileconfig","POST",{baseUrl:"https://agenda.fixture.example:8550"},issued.token);
    assert.equal(profile.status,200);
    assert.match(profile.headers.get("content-type"),/application\/x-apple-aspen-config/);
    const plist = await profile.text();
    assert.match(plist,/com\.apple\.caldav\.account/);
    assert.match(plist,/com\.apple\.carddav\.account/);
    assert.match(plist,/<key>CalDAVPort<\/key><integer>8550<\/integer>/);
    const snapshot = join(dir,"devices.json");
    assert.equal(statSync(snapshot).mode & 0o777,0o600);
    const disk = readFileSync(snapshot,"utf8");
    assert.ok(!disk.includes(issued.token));
    assert.ok(disk.includes("tokenHashSha256"));
    assert.equal((await api(base,`/v1/admin/devices/${issued.deviceId}`,"DELETE")).status,200);
    revokedDevice = issued.token;
    revokedDav = encode(appPassword);
    assert.equal((await request(base,"/dav/",{method:"PROPFIND",auth:revokedDav})).status,401);
    assert.equal((await request(base,"/.well-known/caldav")).headers.get("location"),"/dav/");
    const unpaired = await request(base,"/dav/",{ method:"PROPFIND", auth:"" });
    assert.equal(unpaired.status,401);
    assert.match(unpaired.headers.get("www-authenticate"),/^Basic /);
    assert.equal((await request(base,bookPath,{ method:"PROPFIND", auth:encode(scope) })).status,403);
    assert.equal((await request(base,eventPath,{ auth:`Bearer ${device}` })).status,200);
    const records = await (await api(base,"/v1/calendars")).json();
    assert.equal(records.calendars[0].id,cal.id);
    assert.equal(records.calendars[0].permission,"owner");
    const createdCalendar = await (await api(base,"/v1/calendars","POST",{name:"Pesquisas Públicas"})).json();
    assert.equal(createdCalendar.calendar.slug,"pesquisas-publicas");
    const id = createdCalendar.calendar.id;
    const createdEvent = await (await api(base,"/v1/events","POST",{
      calendarId:id,summary:"Evento PWA",dtstart:"2026-11-25T10:00:00Z",dtend:"2026-11-25T11:00:00Z",
      timezone:"America/Sao_Paulo",alarms:[{action:"DISPLAY",triggerMinutesBefore:15}],rrule:"FREQ=DAILY;COUNT=3",
    })).json();
    assert.equal(createdEvent.event.calendarId,id);
    assert.match(createdEvent.event.rawIcs,/DTSTART;TZID=America\/Sao_Paulo:20261125T070000/);
    const occurrences = await (await api(base,`/v1/events?from=2026-11-25&to=2026-11-29&calendarId=${id}`)).json();
    assert.equal(occurrences.occurrences.length,3);
    const exported = await (await api(base,`/v1/calendars/${id}/export.ics`)).text();
    assert.match(exported,/Evento PWA/);
    const imported = await request(base,`/v1/calendars/${id}/import.ics`,{method:"POST",auth:`Bearer ${device}`,body:calendar});
    assert.equal((await imported.json()).importedCount,1);
    const edited = await (await api(base,`/v1/events/${createdEvent.event.id}`,"PATCH",{summary:"Evento PWA editado",rrule:null})).json();
    assert.equal(edited.event.rrule,null);
    assert.equal(edited.event.sequence,1);
    const invite = await (await api(base,`/v1/events/${edited.event.id}/invite.ics?method=CANCEL`)).text();
    assert.match(invite,/METHOD:CANCEL/);
    const shared = await (await api(base,`/v1/calendars/${id}/shares`,"POST",{username:"friend",permission:"read"})).json();
    assert.equal(shared.share.permission,"read");
    assert.equal((await api(base,`/v1/events/${edited.event.id}`,"PATCH",{summary:"Negado"},friendKey)).status,403);
    assert.equal((await api(base,`/v1/calendars/${id}/shares/${shared.share.id}`,"DELETE")).status,200);
    assert.equal((await api(base,`/v1/events/${edited.event.id}`,"DELETE")).status,200);
    const props = await request(base,"/dav/principals/owner/",{ method:"PROPFIND" });
    assert.match(await props.text(),/<C:calendar-home-set><D:href>\/dav\/calendars\/owner\/<\/D:href>/);
    const home = await request(base,"/dav/calendars/owner/",{ method:"PROPFIND" });
    assert.match(await home.text(),/_birthdays/);
    assert.equal(await (await request(base,cardPath)).text(),vcard);
    const added = await (await api(base,"/v1/contacts","POST",{fullName:"Pessoa PWA",groups:["Amigos"],birthday:"2000-11-25",
      emails:[{type:"home",value:"pwa@example.org"}]})).json();
    const queried = await (await api(base,"/v1/contacts?q=pwa%40example.org&group=amigos")).json();
    assert.equal(queried.contacts[0].id,added.contact.id);
    assert.ok(queried.groups.includes("Amigos"));
    assert.equal((await api(base,`/v1/contacts/${added.contact.id}`,"PATCH",{birthday:null},friendKey)).status,403);
    const updated = await (await api(base,`/v1/contacts/${added.contact.id}`,"PATCH",{birthday:null,fullName:"Pessoa Editada"})).json();
    assert.equal(updated.contact.birthday,null);
    assert.equal(updated.contact.fullName,"Pessoa Editada");
    assert.match(await (await api(base,"/v1/contacts/export.vcf")).text(),/FN:Pessoa Editada/);
    assert.equal((await api(base,`/v1/contacts/${added.contact.id}`,"DELETE")).status,200);
    const mixed = vcard + vcard.replace("contact-fixture@example.org","second-contact@example.org");
    const importing = await request(base,"/v1/contacts/import.vcf",{
      method:"POST",auth:`Bearer ${device}`,body:mixed,
    });
    const importedCards = await importing.json();
    assert.equal(importedCards.importedCount,2);
    assert.equal((await api(base,`/v1/contacts/${importedCards.contacts[1].id}`,"DELETE")).status,200);
    oldETag = (await request(base,cardPath)).headers.get("etag");
    assert.equal(await (await request(base,eventPath)).text(),calendar);
    assert.equal((await request(base,eventPath,{method:"HEAD"})).headers.get("content-length"),String(Buffer.byteLength(calendar)));
    const multiget = await request(base,calPath,{ method:"REPORT",
      body:`<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:">
        <D:href>${base+eventPath}</D:href><D:href>${calPath}missing.ics</D:href></C:calendar-multiget>`,
    });
    const xml = await multiget.text();
    assert.equal(multiget.status,207);
    assert.match(xml,/SUMMARY:Pesquisa &amp; leitura/);
    assert.match(xml,/HTTP\/1\.1 404 Not Found/);
    assert.doesNotMatch(await (await report(base,calPath,"20260308T125900Z","20260308T131000Z")).text(),/apple-test/);
    assert.match(await (await report(base,calPath,"20260315T125900Z","20260315T131000Z")).text(),/apple-test/);
    assert.doesNotMatch(await (await report(base,calPath,"20260315T140100Z","20260315T145900Z")).text(),/apple-test/);
    assert.equal((await request(base,eventPath,{method:"PUT",auth:`Bearer ${friendKey}`,body:moved})).status,403);
    assert.equal((await request(base,eventPath,{method:"PUT",headers:{"If-None-Match":"*"},body:moved})).status,412);
    assert.equal((await request(base,calPath+"another-name.ics",{method:"PUT",body:moved})).status,403);
    const etag = (await request(base,eventPath)).headers.get("etag");
    const updates = await Promise.all(Array.from({length:4},() => request(base,eventPath,{
      method:"PUT",headers:{"If-Match":etag},body:moved,
    })));
    assert.deepEqual(updates.map((r)=>r.status).sort(),[204,412,412,412]);
    const write = await request(base,bookPath+"new.vcf",{method:"PUT",body:writtenCard,headers:{"If-None-Match":"*"}});
    assert.equal(write.status,201);
    assert.equal((await request(base,cardPath,{method:"DELETE",headers:{"If-Match":"stale"}})).status,412);
    assert.equal((await request(base,cardPath,{method:"DELETE",headers:{"If-Match":oldETag}})).status,204);
  });

  await run(async (base) => {
    assert.equal((await api(base,"/v1/pair","GET",undefined,revokedDevice)).status,401);
    assert.equal((await request(base,"/dav/",{method:"PROPFIND",auth:revokedDav})).status,401);
    const change = await sync(base,bookPath,originalSyncToken);
    assert.equal(change.status,207);
    const xml = await change.text();
    assert.match(xml,/new\.vcf/);
    assert.match(xml,/iOS%20Contacts\.vcf<\/D:href><D:status>HTTP\/1\.1 404 Not Found/);
    assert.equal((await sync(base,bookPath,"invalid-token")).status,403);
    assert.equal(await (await request(base,eventPath)).text(),moved);
    assert.equal(await (await request(base,bookPath+"new.vcf")).text(),writtenCard);
  });

  let fixtures = [
    { id:"task-keep",text:"Checklist de teste",dueDate:"2026-12-01", noteTitle:"Nota origem",priority:"high",completed:false },
    { id:"task-remove",text:"Outro checklist",dueDate:"2026-12-01", completed:true },
    { id:"task-skip",text:"Sem data",dueDate:null },
  ];
  const seen = [];
  const upstream = createServer((req,res) => {
    seen.push([req.url,req.headers.authorization]);
    res.setHeader("Content-Type","application/json");
    res.end(JSON.stringify({tasks:fixtures}));
  });
  upstream.listen(0,"127.0.0.1");
  await once(upstream,"listening");
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  try {
    await run(async (base) => {
      const pulled = await (await api(base,"/v1/integrations/caderno/sync","POST")).json();
      assert.equal(pulled.syncedCount,2);
      assert.deepEqual(seen[0],["/v1/tasks?due=all","Bearer synthetic-integration-credential"]);
      assert.equal(pulled.tasks[0].notes,"Nota origem");
      fixtures = fixtures.slice(0,1);
      assert.equal((await (await api(base,"/v1/integrations/caderno/sync","POST")).json()).syncedCount,1);
      const remaining = await (await api(base,"/v1/integrations/caderno/tasks")).json();
      assert.deepEqual(remaining.tasks.map((task)=>task.externalId),["task-keep"]);
      const feed = await request(base,"/dav/calendars/owner/_caderno/",{method:"REPORT",
        body:'<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"><C:calendar-data/></C:calendar-query>',
      });
      assert.match(await feed.text(),/Checklist de teste/);
    },{CADERNO_URL:upstreamOrigin,CADERNO_TOKEN:"synthetic-integration-credential"});
  } finally {
    await new Promise((resolve,reject)=>upstream.close((err)=>err?reject(err):resolve()));
  }

  const demoDir = join(dir,"demo");
  let demoIDs;
  await run(async (base) => {
    const health = await (await fetch(base+"/healthz")).json();
    assert.equal(health.demoMode,true);
    const {calendars} = await (await api(base,"/v1/calendars","GET",undefined,"")).json();
    assert.deepEqual(calendars.map((c)=>c.slug).sort(),["familia","pessoal","trabalho"]);
    demoIDs = calendars.map((c)=>c.id).sort();
  },{DEMO_MODE:"1",AGENDA_DATA_DIR:demoDir});
  await run(async (base) => {
    const {calendars} = await (await api(base,"/v1/calendars","GET",undefined,"")).json();
    assert.deepEqual(calendars.map((c)=>c.id).sort(),demoIDs);
  },{DEMO_MODE:"1",AGENDA_DATA_DIR:demoDir});

  const reopened = createAgendaServer({ dataDir: dir, demoMode: false });
  try {
    const stored = reopened.store.getEventByCalendarAndUid(cal.id,"apple-test@example.org");
    assert.equal(stored.summary,"Evento editado com Go");
    assert.equal(stored.timezone,"America/New_York");
    assert.equal(stored.alarms[0].triggerMinutesBefore,30);
    assert.deepEqual(stored.exdates,["2026-03-08T13:00:00.000Z"]);
    assert.equal(reopened.store.listContactsForUser(owner.id)[0].fullName,"Contato Novo");
  } finally { await reopened.close(); }
});
