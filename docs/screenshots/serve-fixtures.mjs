import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializeEventToIcs } from "../../server/dist/ical.js";
import { createAgendaServer } from "../../server/dist/server.js";
import { serializeContactToVcf } from "../../server/dist/vcard.js";

const dataDir = await mkdtemp(join(tmpdir(), "agenda-screenshots-"));
const handle = createAgendaServer({
  dataDir,
  ownerUsername: "demo",
  ownerName: "Agenda de demonstração",
  ownerEmail: "demo@example.org",
  serverName: "Agenda de demonstração",
  publicUrl: "",
  lanUrl: "",
  lanCertFp: "",
  cadernoUrl: "",
  cadernoToken: "",
  demoMode: false,
});

const store = handle.store;
const owner = store.getOwnerUser();
const [personal] = store.listCalendarsForUser(owner.id);
const work = store.createCalendar({ ownerId: owner.id, name: "Trabalho", color: "#0fbd8f" });
const study = store.createCalendar({ ownerId: owner.id, name: "Estudos", color: "#a78bfa" });
const addressBook = store.listAddressBooksForUser(owner.id)[0];

const now = new Date();
const anchor = new Date(process.env.AGENDA_FIXTURE_DATE ?? new Date(Date.UTC(
  now.getFullYear(), now.getMonth(), now.getDate(),
)).toISOString().slice(0, 10));
if (!Number.isFinite(anchor.getTime())) throw new Error("AGENDA_FIXTURE_DATE deve ser AAAA-MM-DD.");

function timeOf(date, hour) {
  const value = new Date(date);
  value.setUTCHours(hour, 0, 0, 0);
  return value;
}

const slots = [
  [4, "Organizar a semana", personal, 13],
  [7, "Leitura guiada", study, 18],
  [10, "Revisão do projeto Aurora", work, 14],
  [13, "Encontro do clube de leitura", study, 19],
  [16, "Reserva da biblioteca", personal, 16],
  [19, "Planejamento do próximo ciclo", work, 15],
  [22, "Oficina de escrita", study, 17],
  [anchor.getUTCDate(), "Planejamento semanal da equipe", work, 12],
  [anchor.getUTCDate(), "Pausa para leitura", personal, 20],
  [27, "Entrega do relatório Aurora", work, 0],
];

for (const [index, [day, summary, calendar, hour]] of slots.entries()) {
  const date = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), day));
  const start = timeOf(date, hour);
  const allDay = hour === 0;
  const recurring = summary === "Planejamento semanal da equipe";
  const event = {
    calendarId: calendar.id,
    uid: `captura-evento-${index}@example.org`,
    summary,
    description: recurring ? "Revisar prioridades e organizar as próximas entregas do projeto Aurora." : "",
    location: recurring ? "Sala Aurora" : "",
    dtstart: start.toISOString(),
    dtend: new Date(start.getTime() + (allDay ? 86_400_000 : 3_600_000)).toISOString(),
    allDay,
    timezone: allDay ? "UTC" : "America/Sao_Paulo",
    rrule: recurring ? "FREQ=WEEKLY;COUNT=6" : null,
    alarms: recurring ? [{ action: "DISPLAY", triggerMinutesBefore: 15 }] : [],
    organizer: owner.email,
  };
  store.upsertEvent({ ...event, rawIcs: serializeEventToIcs(event) });
}

for (const [index, [fullName, org, email, groups, birthday]] of [
  ["Clara Exemplo", "Estúdio Aurora", "clara@example.org", ["Trabalho", "Favoritos"], null],
  ["Davi Exemplo", "Clube de Leitura", "davi@example.org", ["Estudos"], null],
  ["Lia Exemplo", "Biblioteca Modelo", "lia@example.org", ["Estudos", "Favoritos"], null],
  ["Rui Exemplo", "Oficina Horizonte", "rui@example.org", ["Trabalho"], null],
  ["Vera Exemplo", "Grupo de Caminhada", "vera@example.org", ["Amigos"], `2000-${anchor.toISOString().slice(5, 10)}`],
].entries()) {
  const contact = {
    addressBookId: addressBook.id,
    uid: `captura-contato-${index}@example.org`,
    fullName,
    org,
    emails: [{ type: "work", value: email }],
    addresses: [{ type: "work", city: "Cidade Exemplo" }],
    groups,
    birthday,
  };
  store.upsertContact({ ...contact, rawVcf: serializeContactToVcf(contact) });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    await handle.close();
    await rm(dataDir, { recursive: true, force: true });
  });
}

handle.server.listen(Number(process.env.AGENDA_FIXTURE_PORT ?? 0), "127.0.0.1", () => {
  console.log(`Agenda com fixtures em http://127.0.0.1:${handle.server.address().port}`);
});
