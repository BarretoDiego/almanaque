import type { AgendaStore } from "./db.ts";
import { serializeEventToIcs } from "./ical.ts";
import { serializeContactToVcf } from "./vcard.ts";

/** Popula dados realistas de demonstração quando DEMO_MODE=1. */
export function seedDemoData(store: AgendaStore): void {
  const owner = store.getOwnerUser();
  if (!owner) return;

  const existingCalendars = store.listCalendarsForUser(owner.id);
  const personalCal = existingCalendars[0];
  if (store.listEventsByCalendar(personalCal.id).length > 0) return;

  const workCal = store.createCalendar({
    ownerId: owner.id,
    slug: "trabalho",
    name: "Trabalho",
    description: "Reuniões, entregas e sprints",
    color: "#10B981",
    timezone: "America/Sao_Paulo",
  });

  const familyCal = store.createCalendar({
    ownerId: owner.id,
    slug: "familia",
    name: "Família (Compartilhado)",
    description: "Agenda compartilhada com família pela Tailscale",
    color: "#8B5CF6",
    timezone: "America/Sao_Paulo",
  });

  const today = new Date();
  const y = today.getUTCFullYear();
  const m = String(today.getUTCMonth() + 1).padStart(2, "0");
  const d = String(today.getUTCDate()).padStart(2, "0");

  const demoEvents = [
    {
      calendarId: workCal.id,
      uid: "demo-standup@agenda.suite",
      summary: "Daily da Engenharia",
      description: "Alinhamento rápido de prioridades do dia.",
      location: "Sala Jitsi Homelab",
      dtstart: `${y}-${m}-${d}T12:30:00.000Z`,
      dtend: `${y}-${m}-${d}T12:50:00.000Z`,
      allDay: false,
      timezone: "America/Sao_Paulo",
      rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
      alarms: [{ action: "DISPLAY" as const, triggerMinutesBefore: 10, description: "Daily em 10 min" }],
      attendees: [{ email: "equipe@example.org", name: "Equipe Dev", partstat: "ACCEPTED" as const }],
      organizer: owner.email,
    },
    {
      calendarId: personalCal.id,
      uid: "demo-academia@agenda.suite",
      summary: "Treino de Corrida",
      description: "5km ritmo leve no parque.",
      location: "Parque da Cidade",
      dtstart: `${y}-${m}-${d}T21:00:00.000Z`,
      dtend: `${y}-${m}-${d}T22:00:00.000Z`,
      allDay: false,
      timezone: "America/Sao_Paulo",
      rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR",
      alarms: [{ action: "DISPLAY" as const, triggerMinutesBefore: 30, description: "Separar tênis" }],
      attendees: [],
      organizer: owner.email,
    },
    {
      calendarId: familyCal.id,
      uid: "demo-almoco@agenda.suite",
      summary: "Almoço de Domingo em Família",
      description: "Levar sobremesa.",
      location: "Casa dos Pais",
      dtstart: `${y}-${m}-${d}T15:00:00.000Z`,
      dtend: `${y}-${m}-${d}T18:00:00.000Z`,
      allDay: false,
      timezone: "America/Sao_Paulo",
      rrule: "FREQ=WEEKLY;BYDAY=SU",
      alarms: [{ action: "DISPLAY" as const, triggerMinutesBefore: 60 }],
      attendees: [],
      organizer: owner.email,
    },
  ];

  for (const ev of demoEvents) {
    store.upsertEvent({
      ...ev,
      rawIcs: serializeEventToIcs(ev),
    });
  }

  const book = store.listAddressBooksForUser(owner.id)[0];
  if (book && store.listContactsByAddressBook(book.id).length === 0) {
    const demoContacts = [
      {
        uid: "demo-ana@agenda.suite",
        fullName: "Ana Clara Souza",
        givenName: "Ana Clara",
        familyName: "Souza",
        org: "Estúdio Horizonte",
        title: "Designer de Produto",
        emails: [{ type: "work", value: "ana.souza@example.org" }],
        phones: [{ type: "cell", value: "+55 11 99999-1001" }],
        addresses: [{ type: "home", city: "São Paulo", region: "SP", country: "Brasil" }],
        birthday: `1993-${m}-${d}`,
        groups: ["Família", "Favoritos"],
        note: "Contato de demonstração (aniversário hoje!).",
      },
      {
        uid: "demo-bruno@agenda.suite",
        fullName: "Bruno Mendes",
        givenName: "Bruno",
        familyName: "Mendes",
        org: "Homelab Guild",
        title: "SRE",
        emails: [{ type: "home", value: "bruno.mendes@example.org" }],
        phones: [{ type: "cell", value: "+55 21 98888-2002" }],
        addresses: [{ type: "work", city: "Rio de Janeiro", region: "RJ", country: "Brasil" }],
        birthday: "1990-07-18",
        groups: ["Amigos", "Trabalho"],
        note: "Compartilha agendas via Tailscale.",
      },
    ];
    for (const c of demoContacts) {
      store.upsertContact({
        addressBookId: book.id,
        ...c,
        rawVcf: serializeContactToVcf(c),
      });
    }
  }

  if (store.listCadernoTasks().length === 0) {
    store.upsertCadernoTask({
      externalId: "caderno-demo-1",
      title: "Revisar backup ZFS do Homelab",
      notes: "Verificar snapshots semanais e espaço livre.",
      dueAt: `${y}-${m}-${d}T20:00:00.000Z`,
      completed: false,
      priority: "high",
    });
    store.upsertCadernoTask({
      externalId: "caderno-demo-2",
      title: "Renovar certificado LAN da suite",
      notes: "Atualizar fingerprint SHA-256 se necessário.",
      dueAt: `${y}-${m}-${d}`,
      completed: false,
      priority: "normal",
    });
  }
}
