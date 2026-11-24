export interface MobileEvent {
  id: string;
  summary: string;
  calendarName: string;
  color: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  rrule?: string | null;
}

export interface MobileContact {
  id: string;
  fullName: string;
  org?: string;
  phone?: string;
  phones?: Array<{ type: string; value: string }>;
  email?: string;
  emails?: Array<{ type: string; value: string }>;
  birthday?: string | null;
  groups: string[];
}

export const MOBILE_DEMO_EVENTS: MobileEvent[] = [
  {
    id: "m-1",
    summary: "Daily de Produto & Homelab",
    calendarName: "Trabalho",
    color: "#10B981",
    start: new Date().toISOString(),
    end: new Date(Date.now() + 1800_000).toISOString(),
    allDay: false,
    location: "Jitsi Privado",
    rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
  },
  {
    id: "m-2",
    summary: "🎂 Aniversário de Ana Clara Souza",
    calendarName: "Aniversários",
    color: "#EC4899",
    start: new Date().toISOString().slice(0, 10) + "T00:00:00.000Z",
    end: new Date(Date.now() + 86400_000).toISOString().slice(0, 10) + "T00:00:00.000Z",
    allDay: true,
    rrule: "FREQ=YEARLY",
  },
  {
    id: "m-3",
    summary: "🔴 [Caderno] Conferir backup ZFS",
    calendarName: "Tarefas (Caderno)",
    color: "#F59E0B",
    start: new Date(Date.now() + 7200_000).toISOString(),
    end: new Date(Date.now() + 9000_000).toISOString(),
    allDay: false,
    location: "Caderno",
  },
];

export const MOBILE_DEMO_CONTACTS: MobileContact[] = [
  {
    id: "mc-1",
    fullName: "Ana Clara Souza",
    org: "Estúdio Horizonte",
    phone: "+55 11 99999-1001",
    email: "ana.souza@example.org",
    birthday: "1993-11-24",
    groups: ["Família", "Favoritos"],
  },
  {
    id: "mc-2",
    fullName: "Bruno Mendes",
    org: "Homelab Guild",
    phone: "+55 21 98888-2002",
    email: "bruno.mendes@example.org",
    birthday: "1990-07-18",
    groups: ["Amigos", "Trabalho"],
  },
];
