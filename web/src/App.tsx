import React, { useEffect, useMemo, useState } from "react";
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Download,
  Info,
  KeyRound,
  LogOut,
  Plus,
  QrCode,
  RefreshCw,
  Share2,
  Smartphone,
  Trash2,
  Upload,
  Users,
} from "lucide-react";
import { AgendaApiClient, loadConnection, saveConnection } from "./api";
import { buildDemoOccurrences, DEMO_CALENDARS, DEMO_CONTACTS } from "./demoData";
import { computeVerificationCodeWeb, findWebPairingRoute, formatCode, generateNonceHex, parsePairingUriWeb, readPairingQr, webHttpsOrigin } from "./pairingClient";
import type {
  CalendarItem,
  CalendarShareItem,
  CalendarViewMode,
  ConnectionConfig,
  ContactItem,
  DavPasswordItem,
  EventOccurrence,
  MainTab,
  PairedDeviceItem,
  PendingPairClaim,
} from "./types";

const WEEKDAYS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];

function triggerDownload(filename: string, content: string, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function getMonthRange(anchor: Date) {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const start = new Date(first);
  start.setDate(start.getDate() - start.getDay());
  const end = new Date(start);
  end.setDate(end.getDate() + 42);
  return { start, end };
}

function getWeekDays(anchor: Date): Date[] {
  const start = new Date(anchor);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - start.getDay());
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    return d;
  });
}

function dayKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((value) => String(value).padStart(2, "0")).join("-");
}

function occursOn(event: EventOccurrence, day: Date): boolean {
  if (event.allDay) {
    const key = dayKey(day);
    return event.start.slice(0, 10) <= key && event.end.slice(0, 10) > key;
  }
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  return new Date(event.start) < end && new Date(event.end) > start;
}

function formatEventDate(ev: EventOccurrence, options?: Intl.DateTimeFormatOptions): string {
  return new Date(ev.start).toLocaleDateString(
    "pt-BR",
    ev.allDay ? { ...options, timeZone: "UTC" } : options,
  );
}

function formatTimeRange(ev: EventOccurrence): string {
  if (ev.allDay) return "Dia inteiro";
  const s = new Date(ev.start);
  const e = new Date(ev.end);
  const fmt = (d: Date) => d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  return `${fmt(s)} – ${fmt(e)}`;
}

export function App() {
  const [conn, setConn] = useState<ConnectionConfig | null>(() => {
    const saved = loadConnection();
    if (saved) return saved;
    if (import.meta.env.VITE_DEMO_MODE === "1") {
      return {
        mode: "demo",
        serverUrl: "",
        token: "",
        serverName: "Modo Demonstração",
        username: "demo",
        role: "owner",
      };
    }
    return null;
  });

  // Pairing v2 onboarding state
  const [pairUriInput, setPairUriInput] = useState("");
  const [pairDeviceName, setPairDeviceName] = useState("Navegador Web");
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [pairStatus, setPairStatus] = useState<string | null>(null);
  const [manualUrl, setManualUrl] = useState("");
  const [manualToken, setManualToken] = useState("");
  const [pairBusy, setPairBusy] = useState(false);

  // Main app state
  const [tab, setTab] = useState<MainTab>("calendar");
  const [viewMode, setViewMode] = useState<CalendarViewMode>("month");
  const [anchorDate, setAnchorDate] = useState<Date>(() => new Date());
  const [calendars, setCalendars] = useState<CalendarItem[]>([]);
  const [enabledCalIds, setEnabledCalIds] = useState<Set<string>>(new Set());
  const [showBirthdays, setShowBirthdays] = useState(true);
  const [showCaderno, setShowCaderno] = useState(true);
  const [occurrences, setOccurrences] = useState<EventOccurrence[]>([]);
  const [contacts, setContacts] = useState<ContactItem[]>([]);
  const [contactGroups, setContactGroups] = useState<string[]>([]);
  const [contactSearch, setContactSearch] = useState("");
  const [activeGroup, setActiveGroup] = useState("");
  const [selectedEvent, setSelectedEvent] = useState<EventOccurrence | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Sync / Wizard state
  const [davPasswords, setDavPasswords] = useState<DavPasswordItem[]>([]);
  const [davRootUrl, setDavRootUrl] = useState("");
  const [principalUrl, setPrincipalUrl] = useState("");
  const [newDavLabel, setNewDavLabel] = useState("Android DAVx5");
  const [freshDavSecret, setFreshDavSecret] = useState<{ username: string; password: string; url: string } | null>(null);
  const [devices, setDevices] = useState<PairedDeviceItem[]>([]);
  const [pendingClaims, setPendingClaims] = useState<PendingPairClaim[]>([]);
  const [pairQr, setPairQr] = useState<{ uri: string; qrDataUrl: string } | null>(null);

  // Modals
  const [showEventModal, setShowEventModal] = useState(false);
  const [evSummary, setEvSummary] = useState("");
  const [evCalId, setEvCalId] = useState("");
  const [evStart, setEvStart] = useState(() => new Date().toISOString().slice(0, 16));
  const [evEnd, setEvEnd] = useState(() => new Date(Date.now() + 3600_000).toISOString().slice(0, 16));
  const [evAllDay, setEvAllDay] = useState(false);
  const [evLocation, setEvLocation] = useState("");
  const [evDesc, setEvDesc] = useState("");
  const [evRrule, setEvRrule] = useState("");
  const [evAlarmMin, setEvAlarmMin] = useState("15");
  const [evAttendee, setEvAttendee] = useState("");

  const [showCalModal, setShowCalModal] = useState(false);
  const [newCalName, setNewCalName] = useState("");
  const [newCalColor, setNewCalColor] = useState("#0EA5E9");

  const [shareCal, setShareCal] = useState<CalendarItem | null>(null);
  const [shares, setShares] = useState<CalendarShareItem[]>([]);
  const [shareUsername, setShareUsername] = useState("");
  const [sharePerm, setSharePerm] = useState<"read" | "write">("read");

  const [showContactModal, setShowContactModal] = useState(false);
  const [editingContact, setEditingContact] = useState<ContactItem | null>(null);
  const [cStreet, setCStreet] = useState("");
  const [cPhoto, setCPhoto] = useState<string | null>(null);
  const [cName, setCName] = useState("");
  const [cEmail, setCEmail] = useState("");
  const [cPhone, setCPhone] = useState("");
  const [cOrg, setCOrg] = useState("");
  const [cBirthday, setCBirthday] = useState("");
  const [cGroups, setCGroups] = useState("Amigos");
  const [cCity, setCCity] = useState("");
  const [cNote, setCNote] = useState("");

  const api = useMemo(
    () => (conn && conn.mode === "server" ? new AgendaApiClient(conn.serverUrl, conn.token) : null),
    [conn],
  );

  // Load initial data
  const refreshAll = async () => {
    if (!conn) return;
    if (conn.mode === "demo") {
      setCalendars((prev) => (prev.length > 0 ? prev : DEMO_CALENDARS));
      setEnabledCalIds((prev) => (prev.size > 0 ? prev : new Set(DEMO_CALENDARS.map((c) => c.id))));
      setOccurrences((prev) => (prev.length > 0 ? prev : buildDemoOccurrences()));
      setContacts((prev) => (prev.length > 0 ? prev : DEMO_CONTACTS));
      setContactGroups(["Amigos", "Família", "Favoritos", "Saúde", "Trabalho"]);
      setDavRootUrl("https://agenda.mesh.example.org:8550/dav/");
      setPrincipalUrl("https://agenda.mesh.example.org:8550/dav/principals/demo/");
      return;
    }
    if (!api) return;
    try {
      const { start, end } = getMonthRange(anchorDate);
      const [calsRes, evsRes, contactsRes] = await Promise.all([
        api.listCalendars(),
        api.listEvents(start.toISOString(), end.toISOString(), showBirthdays, showCaderno),
        api.listContacts(contactSearch, activeGroup),
      ]);
      setCalendars(calsRes.calendars);
      setEnabledCalIds((prev) => (prev.size > 0 ? prev : new Set(calsRes.calendars.map((c) => c.id))));
      if (!evCalId && calsRes.calendars[0]) setEvCalId(calsRes.calendars[0].id);
      setOccurrences(evsRes.occurrences);
      setContacts(contactsRes.contacts);
      setContactGroups(contactsRes.groups);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Erro ao sincronizar");
    }
  };

  const refreshSyncTab = async () => {
    if (!api) return;
    try {
      const [pwRes, devRes, pendRes] = await Promise.all([
        api.listDavPasswords(),
        api.listDevices().catch(() => ({ devices: [] })),
        api.listPendingClaims().catch(() => ({ pending: [] })),
      ]);
      setDavPasswords(pwRes.passwords);
      setDavRootUrl(pwRes.davRootUrl);
      setPrincipalUrl(pwRes.principalUrl);
      setDevices(devRes.devices);
      setPendingClaims(pendRes.pending);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Erro ao carregar sync");
    }
  };

  useEffect(() => {
    void refreshAll();
  }, [conn, anchorDate, showBirthdays, showCaderno, contactSearch, activeGroup]);

  useEffect(() => {
    if (tab !== "sync" || conn?.mode !== "server" || !api) return;
    void refreshSyncTab();
    if (conn.role !== "owner") return;
    let current = true;
    const timer = window.setInterval(() => {
      void api.listPendingClaims().then(({ pending }) => {
        if (current) setPendingClaims(pending);
      }).catch(() => undefined);
    }, 1500);
    return () => { current = false; window.clearInterval(timer); };
  }, [tab, conn, api]);

  const enterDemoMode = () => {
    const demo: ConnectionConfig = {
      mode: "demo",
      serverUrl: "",
      token: "",
      serverName: "Modo Demonstração",
      username: "demo",
      role: "owner",
    };
    saveConnection(demo);
    setConn(demo);
  };

  const connectSameOrigin = async () => {
    try {
      const client = new AgendaApiClient(window.location.origin, "");
      const info = await client.listCalendars();
      if (info.calendars) {
        const next: ConnectionConfig = {
          mode: "server",
          serverUrl: window.location.origin,
          token: "",
          serverName: "Agenda Local",
          username: "owner",
          role: "owner",
        };
        saveConnection(next);
        setConn(next);
      }
    } catch (err) {
      setPairStatus(err instanceof Error ? err.message : "Servidor local indisponível");
    }
  };

  const handlePairWithUri = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pairBusy) return;
    setPairBusy(true);
    setPairStatus(null);
    setPairCode(null);
    try {
      const parsed = parsePairingUriWeb(pairUriInput);
      const targetUrl = await findWebPairingRoute(parsed.urls);
      const nonce = generateNonceHex();
      const expectedCode = await computeVerificationCodeWeb(parsed.pair, nonce);

      const claimResp = await fetch(`${targetUrl}/v1/pair/claim`, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: parsed.pair,
          device: pairDeviceName.trim() || "Agenda Web PWA",
          platform: "web",
          nonce,
        }),
      });
      if (!claimResp.ok) throw new Error(`Claim recusado (${claimResp.status})`);
      const claim = (await claimResp.json()) as { requestId: string; code: string; expiresInSec: number };
      if (claim.code !== expectedCode) {
        throw new Error("Código de verificação divergiu do servidor! Pareamento abortado por segurança.");
      }
      setPairCode(formatCode(claim.code));
      setPairStatus(`Aprove "${pairDeviceName}" no servidor "${parsed.name}" confirmando o código acima...`);

      const deadline = Date.now() + claim.expiresInSec * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        const pollResp = await fetch(`${targetUrl}/v1/pair/claim/${claim.requestId}`, {
          redirect: "error",
          credentials: "omit",
          headers: { "X-Pair-Secret": parsed.pair },
        });
        const poll = (await pollResp.json()) as {
          status: string;
          token?: string;
          role?: "owner" | "friend";
          user?: { username: string };
        };
        if (poll.status === "approved" && poll.token) {
          const next: ConnectionConfig = {
            mode: "server",
            serverUrl: targetUrl,
            token: poll.token,
            serverName: parsed.name,
            username: poll.user?.username || "owner",
            role: poll.role || "owner",
          };
          saveConnection(next);
          await fetch(`${targetUrl}/v1/pair/claim/${claim.requestId}/ack`, {
            method: "POST",
            redirect: "error",
            credentials: "omit",
            headers: { "X-Pair-Secret": parsed.pair },
          }).catch(() => undefined);
          setConn(next);
          return;
        }
        if (poll.status === "denied" || poll.status === "expired") {
          throw new Error(`Pareamento ${poll.status === "denied" ? "recusado" : "expirado"}.`);
        }
      }
      throw new Error("Tempo esgotado aguardando aprovação.");
    } catch (err) {
      setPairStatus(err instanceof Error ? err.message : "Erro no pareamento");
    } finally {
      setPairBusy(false);
    }
  };

  const handleManualConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const url = webHttpsOrigin(manualUrl.trim());
      const client = new AgendaApiClient(url, manualToken.trim());
      let serverName = "Agenda Server";
      let username = "owner";
      let role: "owner" | "friend" = "owner";
      if (manualToken.trim()) {
        const info = await client.verifyPair();
        serverName = info.name;
        username = info.user.username;
        role = info.role;
      } else {
        await client.listCalendars();
      }
      const next: ConnectionConfig = {
        mode: "server",
        serverUrl: url,
        token: manualToken.trim(),
        serverName,
        username,
        role,
      };
      saveConnection(next);
      setConn(next);
    } catch (err) {
      setPairStatus(err instanceof Error ? err.message : "Falha na conexão manual");
    }
  };

  const handleCreateEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!evSummary.trim()) return;
    const calId = evCalId || calendars[0]?.id || "demo-pessoal";
    const startIso = new Date(evAllDay ? evStart.slice(0, 10) + "T00:00:00Z" : evStart).toISOString();
    const release = new Date(evAllDay ? evEnd.slice(0, 10) + "T00:00:00Z" : evEnd);
    if (evAllDay) release.setUTCDate(release.getUTCDate() + 1);
    const endIso = release.toISOString();
    if (endIso <= startIso) {
      setStatusMsg("A data de término deve vir depois do início.");
      return;
    }
    const timezone = evAllDay ? "UTC" : Intl.DateTimeFormat().resolvedOptions().timeZone;
    const alarmMin = Number.parseInt(evAlarmMin, 10);
    const alarms = Number.isFinite(alarmMin) && alarmMin >= 0 ? [{ triggerMinutesBefore: alarmMin, action: "DISPLAY" as const }] : [];
    const attendees = evAttendee.trim()
      ? evAttendee
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((email) => ({ email }))
      : [];

    if (conn?.mode === "demo") {
      const cal = calendars.find((c) => c.id === calId);
      const id = `demo-ev-${Date.now()}`;
      setOccurrences((prev) => [
        ...prev,
        {
          eventId: id,
          calendarId: calId,
          calendarName: cal?.name ?? "Pessoal",
          calendarColor: cal?.color ?? "#3B82F6",
          uid: `${id}@agenda.suite`,
          occurrenceId: `${id}::0`,
          summary: evSummary.trim(),
          description: evDesc,
          location: evLocation,
          start: startIso,
          end: endIso,
          allDay: evAllDay,
          timezone,
          rrule: evRrule || null,
          alarms,
          attendees,
          organizer: "demo@agenda.local",
          status: "CONFIRMED",
          source: "event",
        },
      ]);
      setShowEventModal(false);
      setEvSummary("");
      return;
    }

    if (!api) return;
    await api.createEvent({
      calendarId: calId,
      summary: evSummary.trim(),
      description: evDesc,
      location: evLocation,
      dtstart: startIso,
      dtend: endIso,
      allDay: evAllDay,
      timezone,
      rrule: evRrule || null,
      alarms,
      attendees,
    });
    setShowEventModal(false);
    setEvSummary("");
    setEvDesc("");
    setEvLocation("");
    setEvAttendee("");
    await refreshAll();
  };

  const handleDeleteEvent = async (ev: EventOccurrence) => {
    if (ev.readOnly) return;
    if (conn?.mode === "demo") {
      setOccurrences((prev) => prev.filter((o) => o.eventId !== ev.eventId));
      setSelectedEvent(null);
      return;
    }
    if (!api) return;
    await api.deleteEvent(ev.eventId);
    setSelectedEvent(null);
    await refreshAll();
  };

  const handleCreateCalendar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCalName.trim()) return;
    if (conn?.mode === "demo") {
      const created: CalendarItem = {
        id: `demo-cal-${Date.now()}`,
        ownerId: "demo-owner",
        slug: newCalName.toLowerCase().replace(/\s+/g, "-"),
        name: newCalName.trim(),
        description: "",
        color: newCalColor,
        timezone: "America/Sao_Paulo",
        permission: "owner",
      };
      setCalendars((prev) => [...prev, created]);
      setEnabledCalIds((prev) => new Set([...prev, created.id]));
      setShowCalModal(false);
      setNewCalName("");
      return;
    }
    if (!api) return;
    const { calendar } = await api.createCalendar({ name: newCalName.trim(), color: newCalColor });
    setEnabledCalIds((prev) => new Set([...prev, calendar.id]));
    setShowCalModal(false);
    setNewCalName("");
    await refreshAll();
  };

  const openContactEditor = (contact: ContactItem | null) => {
    setEditingContact(contact);
    setCName(contact?.fullName ?? "");
    setCEmail(contact?.emails[0]?.value ?? "");
    setCPhone(contact?.phones[0]?.value ?? "");
    setCOrg(contact?.org ?? "");
    setCBirthday(contact?.birthday ?? "");
    setCStreet(contact?.addresses[0]?.street ?? "");
    setCCity(contact?.addresses[0]?.city ?? "");
    setCGroups(contact?.groups.join(", ") ?? "");
    setCNote(contact?.note ?? "");
    setCPhoto(contact?.photoDataUri ?? null);
    setShowContactModal(true);
  };

  const handleSaveContact = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!cName.trim() || !conn) return;
    const original = editingContact;
    const emails = original?.emails.slice(1) ?? [];
    const phones = original?.phones.slice(1) ?? [];
    const addresses = original?.addresses.slice(1) ?? [];
    const address = original?.addresses[0];
    if (cEmail.trim()) emails.unshift({ type: original?.emails[0]?.type ?? "home", value: cEmail.trim() });
    if (cPhone.trim()) phones.unshift({ type: original?.phones[0]?.type ?? "cell", value: cPhone.trim() });
    if (cStreet.trim() || cCity.trim() || address?.region || address?.country || address?.postalCode) {
      addresses.unshift({ type: "home", ...address, street: cStreet.trim(), city: cCity.trim() });
    }
    const payload = {
      fullName: cName.trim(), org: cOrg.trim(), emails, phones, addresses,
      birthday: cBirthday.trim() || null, photoDataUri: cPhoto,
      groups: cGroups.split(",").map((group) => group.trim()).filter(Boolean),
      note: cNote.trim(),
    };
    try {
      if (conn.mode === "demo") {
        if (original) setContacts((items) => items.map((item) => item.id === original.id ? { ...item, ...payload } : item));
        else {
          const id = `demo-${Date.now()}`;
          setContacts((items) => [...items, { id, uid: id, givenName: "", familyName: "", nickname: "", title: "", ...payload }]);
        }
      } else if (api) {
        if (original) await api.updateContact(original.id, payload);
        else await api.createContact(payload);
        await refreshAll();
      }
      setShowContactModal(false);
    } catch (error) {
      setStatusMsg(error instanceof Error ? error.message : "Falha ao salvar contato.");
    }
  };

  const visibleOccurrences = useMemo(() =>
    occurrences.filter((event) => {
      if (event.source === "birthday") return showBirthdays;
      if (event.source === "caderno") return showCaderno;
      return enabledCalIds.has(event.calendarId);
    }), [occurrences, enabledCalIds, showBirthdays, showCaderno]);

  const filteredContacts = useMemo(() => {
    if (conn?.mode !== "demo") return contacts;
    return contacts.filter((c) => {
      const matchQ =
        !contactSearch ||
        c.fullName.toLowerCase().includes(contactSearch.toLowerCase()) ||
        c.org.toLowerCase().includes(contactSearch.toLowerCase()) ||
        c.emails.some((e) => e.value.toLowerCase().includes(contactSearch.toLowerCase()));
      const matchG = !activeGroup || c.groups.includes(activeGroup);
      return matchQ && matchG;
    });
  }, [contacts, contactSearch, activeGroup, conn]);

  // Onboarding screen (Pairing v2 + Demo Mode + Collapsed Avançado)
  if (!conn) {
    return (
      <div className="pairing-shell">
        <div className="pairing-card">
          <div className="row" style={{ marginBottom: 10 }}>
            <CalendarIcon size={26} color="#3b82f6" />
            <h1 style={{ margin: 0, fontSize: "1.4rem" }}>Agenda</h1>
            <span className="badge">CalDAV &amp; CardDAV</span>
          </div>
          <p className="muted" style={{ marginTop: 0 }}>
            Calendário e Contatos privados integrados à <strong>Tailscale</strong> e ao seu <strong>Homelab</strong>.
            Zero nuvem proprietária, 100% open source (AGPL-3.0).
          </p>

          <form onSubmit={handlePairWithUri} style={{ marginTop: 18 }}>
            <div className="field">
              <label>Link ou QR Code de Pareamento v2 (<code>agenda://pair?v=2...</code>)</label>
              <input
                className="input"
                placeholder="Cole o link agenda://pair?v=2&name=...&pair=...&url=https://..."
                value={pairUriInput}
                onChange={(e) => setPairUriInput(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Nome deste aparelho</label>
              <input
                className="input"
                value={pairDeviceName}
                onChange={(e) => setPairDeviceName(e.target.value)}
              />
            </div>
            <div className="row">
              <button className="btn primary" type="submit" disabled={pairBusy || !pairUriInput.trim()}>
                <QrCode size={16} /> Parear
              </button>
              <label className="btn">
                Ler imagem do QR
                <input type="file" accept="image/*" hidden onChange={async (event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  try {
                    setPairUriInput(await readPairingQr(file));
                    setPairStatus(null);
                  } catch (error) {
                    setPairStatus(error instanceof Error ? error.message : "Falha ao ler QR Code.");
                  }
                }} />
              </label>
              <button className="btn" type="button" onClick={enterDemoMode}>
                Entrar no Modo Demonstração
              </button>
              <button className="btn" type="button" onClick={connectSameOrigin}>
                Usar Servidor Local
              </button>
            </div>
          </form>

          {pairCode && (
            <div style={{ marginTop: 14 }}>
              <div className="muted">Código de confirmação (6 dígitos):</div>
              <div className="code-box">{pairCode}</div>
            </div>
          )}
          {pairStatus && (
            <p style={{ marginTop: 12, color: "#93c5fd", fontSize: "0.9rem" }}>{pairStatus}</p>
          )}

          <details className="advanced">
            <summary>Avançado</summary>
            <form onSubmit={handleManualConnect} style={{ marginTop: 12 }}>
              <div className="field">
                <label>URL HTTPS do Servidor</label>
                <input
                  className="input"
                  placeholder="https://agenda.mesh.example.org:8550"
                  value={manualUrl}
                  onChange={(e) => setManualUrl(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Token do Dispositivo (Bearer — opcional em localhost)</label>
                <input
                  className="input"
                  type="password"
                  placeholder="64 caracteres hex"
                  value={manualToken}
                  onChange={(e) => setManualToken(e.target.value)}
                />
              </div>
              <button className="btn primary" type="submit">Conectar Manualmente</button>
            </form>
          </details>
        </div>
      </div>
    );
  }

  const monthRange = getMonthRange(anchorDate);
  const monthDays = Array.from({ length: 42 }, (_, i) => {
    const d = new Date(monthRange.start);
    d.setDate(d.getDate() + i);
    return d;
  });
  const weekDays = getWeekDays(anchorDate);
  const today = new Date();

  const shiftDate = (delta: number) => {
    const next = new Date(anchorDate);
    if (viewMode === "month") next.setMonth(next.getMonth() + delta);
    else if (viewMode === "week") next.setDate(next.getDate() + delta * 7);
    else next.setDate(next.getDate() + delta);
    setAnchorDate(next);
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <CalendarIcon size={22} color="#3b82f6" />
          <span>Agenda</span>
          <span className={`badge ${conn.mode === "demo" ? "demo" : ""}`}>
            {conn.mode === "demo" ? "DEMO_MODE" : conn.serverName}
          </span>
        </div>

        <nav className="nav-tabs">
          <button className={`btn ${tab === "calendar" ? "active" : ""}`} onClick={() => setTab("calendar")}>
            <CalendarIcon size={15} /> Calendário
          </button>
          <button className={`btn ${tab === "contacts" ? "active" : ""}`} onClick={() => setTab("contacts")}>
            <Users size={15} /> Contatos
          </button>
          <button className={`btn ${tab === "sync" ? "active" : ""}`} onClick={() => setTab("sync")}>
            <Smartphone size={15} /> CalDAV / Dispositivos
          </button>
          <button className={`btn ${tab === "about" ? "active" : ""}`} onClick={() => setTab("about")}>
            <Info size={15} /> Sobre
          </button>
        </nav>

        <div className="row">
          <button className="btn sm" onClick={() => void refreshAll()} title="Sincronizar">
            <RefreshCw size={14} />
          </button>
          <button
            className="btn sm"
            onClick={() => {
              saveConnection(null);
              setConn(null);
            }}
            title="Trocar servidor"
          >
            <LogOut size={14} /> Sair
          </button>
        </div>
      </header>

      {statusMsg && (
        <div style={{ background: "#1e3a8a", padding: "8px 20px", fontSize: "0.85rem" }} className="between">
          <span>{statusMsg}</span>
          <button className="btn sm" onClick={() => setStatusMsg(null)}>Fechar</button>
        </div>
      )}

      {tab === "calendar" && (
        <div className="main-layout">
          <aside className="sidebar">
            <button
              className="btn primary"
              style={{ justifyContent: "center" }}
              onClick={() => {
                setEvCalId(calendars[0]?.id || "");
                setShowEventModal(true);
              }}
            >
              <Plus size={16} /> Novo Evento
            </button>

            <div>
              <div className="between" style={{ marginBottom: 8 }}>
                <strong style={{ fontSize: "0.85rem", color: "var(--muted)" }}>MEUS CALENDÁRIOS</strong>
                <button className="btn sm" onClick={() => setShowCalModal(true)}>
                  <Plus size={13} />
                </button>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {calendars.map((cal) => (
                  <div key={cal.id} className="between">
                    <label className="row" style={{ cursor: "pointer", fontSize: "0.88rem" }}>
                      <input
                        type="checkbox"
                        checked={enabledCalIds.has(cal.id)}
                        onChange={() => {
                          setEnabledCalIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(cal.id)) next.delete(cal.id);
                            else next.add(cal.id);
                            return next;
                          });
                        }}
                      />
                      <span
                        style={{
                          width: 10,
                          height: 10,
                          borderRadius: "50%",
                          background: cal.color,
                          display: "inline-block",
                        }}
                      />
                      <span>{cal.name}</span>
                    </label>
                    <div className="row" style={{ gap: 4 }}>
                      {conn.mode === "server" && cal.permission === "owner" && (
                        <button
                          className="btn sm"
                          title="Compartilhar via Tailscale"
                          onClick={async () => {
                            setShareCal(cal);
                            if (api) {
                              const r = await api.listShares(cal.id);
                              setShares(r.shares);
                            }
                          }}
                        >
                          <Share2 size={12} />
                        </button>
                      )}
                      {conn.mode === "server" && (
                        <button
                          className="btn sm"
                          title="Exportar .ics"
                          onClick={async () => {
                            if (!api) return;
                            const ics = await api.downloadCalendarIcs(cal.id);
                            triggerDownload(`${cal.slug}.ics`, ics, "text/calendar;charset=utf-8");
                          }}
                        >
                          <Download size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <strong style={{ fontSize: "0.85rem", color: "var(--muted)", display: "block", marginBottom: 8 }}>
                FEEDS AUTOMÁTICOS
              </strong>
              <label className="row" style={{ cursor: "pointer", fontSize: "0.88rem", marginBottom: 6 }}>
                <input type="checkbox" checked={showBirthdays} onChange={(e) => setShowBirthdays(e.target.checked)} />
                <span style={{ width: 10, height: 10, borderRadius: "50%", background: "#EC4899" }} />
                <span>Aniversários (Contatos)</span>
              </label>
              <label className="row" style={{ cursor: "pointer", fontSize: "0.88rem" }}>
                <input type="checkbox" checked={showCaderno} onChange={(e) => setShowCaderno(e.target.checked)} />
                <span style={{ width: 10, height: 10, borderRadius: "50%", background: "#F59E0B" }} />
                <span>Tarefas (Caderno)</span>
              </label>
            </div>

            {conn.mode === "server" && calendars[0] && (
              <div>
                <strong style={{ fontSize: "0.85rem", color: "var(--muted)", display: "block", marginBottom: 8 }}>
                  IMPORTAR .ICS
                </strong>
                <label className="btn sm" style={{ cursor: "pointer" }}>
                  <Upload size={13} /> Importar arquivo .ics
                  <input
                    type="file"
                    accept=".ics,text/calendar"
                    style={{ display: "none" }}
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file || !api || !calendars[0]) return;
                      const txt = await file.text();
                      const res = await api.importCalendarIcs(calendars[0].id, txt);
                      setStatusMsg(`${res.importedCount} evento(s) importados em "${calendars[0].name}".`);
                      await refreshAll();
                    }}
                  />
                </label>
              </div>
            )}
          </aside>

          <main className="content">
            <div className="cal-toolbar">
              <div className="row">
                <button className="btn sm" onClick={() => setAnchorDate(new Date())}>Hoje</button>
                <button className="btn sm" onClick={() => shiftDate(-1)}><ChevronLeft size={15} /></button>
                <button className="btn sm" onClick={() => shiftDate(1)}><ChevronRight size={15} /></button>
                <h2 style={{ margin: "0 0 0 6px", fontSize: "1.15rem", textTransform: "capitalize" }}>
                  {anchorDate.toLocaleDateString("pt-BR", { month: "long", year: "numeric" })}
                </h2>
              </div>

              <div className="row">
                {(["month", "week", "day", "agenda"] as CalendarViewMode[]).map((m) => (
                  <button
                    key={m}
                    className={`btn sm ${viewMode === m ? "active" : ""}`}
                    onClick={() => setViewMode(m)}
                  >
                    {m === "month" ? "Mês" : m === "week" ? "Semana" : m === "day" ? "Dia" : "Pauta"}
                  </button>
                ))}
              </div>
            </div>

            {viewMode === "month" && (
              <div className="month-grid">
                {WEEKDAYS.map((w) => (
                  <div key={w} className="month-head">{w}</div>
                ))}
                {monthDays.map((day) => {
                  const dayEvents = visibleOccurrences.filter((ev) => occursOn(ev, day));
                  const isOther = day.getMonth() !== anchorDate.getMonth();
                  const isToday = dayKey(day) === dayKey(today);
                  return (
                    <div
                      key={day.toISOString()}
                      className={`month-cell ${isOther ? "other-month" : ""} ${isToday ? "today" : ""}`}
                    >
                      <span className="day-num">{day.getDate()}</span>
                      {dayEvents.slice(0, 4).map((ev) => (
                        <button
                          key={ev.occurrenceId}
                          className="ev-pill"
                          style={{ background: ev.calendarColor || "#3b82f6" }}
                          onClick={() => setSelectedEvent(ev)}
                          title={`${ev.summary} (${formatTimeRange(ev)})`}
                        >
                          {ev.allDay ? "" : `${new Date(ev.start).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })} `}
                          {ev.summary}
                        </button>
                      ))}
                      {dayEvents.length > 4 && <span className="muted">+{dayEvents.length - 4} mais</span>}
                    </div>
                  );
                })}
              </div>
            )}

            {viewMode === "week" && (
              <div className="week-grid">
                {weekDays.map((day) => {
                  const dayEvents = visibleOccurrences.filter((ev) => occursOn(ev, day));
                  return (
                    <div key={day.toISOString()} className="week-col">
                      <div style={{ borderBottom: "1px solid var(--border)", paddingBottom: 6 }}>
                        <div className="muted">{WEEKDAYS[day.getDay()]}</div>
                        <strong>{day.getDate()}/{day.getMonth() + 1}</strong>
                      </div>
                      {dayEvents.length === 0 && <span className="muted">Livre</span>}
                      {dayEvents.map((ev) => (
                        <button
                          key={ev.occurrenceId}
                          className="ev-pill"
                          style={{ background: ev.calendarColor || "#3b82f6", padding: "6px 8px", whiteSpace: "normal" }}
                          onClick={() => setSelectedEvent(ev)}
                        >
                          <div style={{ fontWeight: 600 }}>{ev.summary}</div>
                          <div style={{ fontSize: "0.7rem", opacity: 0.9 }}>{formatTimeRange(ev)}</div>
                        </button>
                      ))}
                    </div>
                  );
                })}
              </div>
            )}

            {viewMode === "day" && (
              <div className="agenda-list">
                <h3 style={{ margin: "0 0 8px" }}>
                  {anchorDate.toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long" })}
                </h3>
                {visibleOccurrences.filter((ev) => occursOn(ev, anchorDate)).length === 0 && (
                  <div className="card muted">Nenhum compromisso neste dia.</div>
                )}
                {visibleOccurrences
                  .filter((ev) => occursOn(ev, anchorDate))
                  .map((ev) => (
                    <div
                      key={ev.occurrenceId}
                      className="agenda-row"
                      style={{ borderLeftColor: ev.calendarColor || "#3b82f6", cursor: "pointer" }}
                      onClick={() => setSelectedEvent(ev)}
                    >
                      <div>
                        <strong>{ev.summary}</strong>
                        <div className="muted">
                          {formatTimeRange(ev)} · {ev.calendarName}
                          {ev.location ? ` · ${ev.location}` : ""}
                        </div>
                      </div>
                      {ev.rrule && <span className="badge">Recorrente</span>}
                    </div>
                  ))}
              </div>
            )}

            {viewMode === "agenda" && (
              <div className="agenda-list">
                {visibleOccurrences.length === 0 && (
                  <div className="card muted">Nenhum evento encontrado neste período.</div>
                )}
                {visibleOccurrences.map((ev) => (
                  <div
                    key={ev.occurrenceId}
                    className="agenda-row"
                    style={{ borderLeftColor: ev.calendarColor || "#3b82f6", cursor: "pointer" }}
                    onClick={() => setSelectedEvent(ev)}
                  >
                    <div>
                      <div className="muted">
                        {formatEventDate(ev, {
                          weekday: "short",
                          day: "2-digit",
                          month: "short",
                        })}{" "}
                        · {formatTimeRange(ev)}
                      </div>
                      <strong>{ev.summary}</strong>
                      <div className="muted">
                        {ev.calendarName}
                        {ev.location ? ` · ${ev.location}` : ""}
                      </div>
                    </div>
                    <div className="row">
                      {ev.alarms.length > 0 && <span className="badge">🔔 {ev.alarms[0].triggerMinutesBefore}m</span>}
                      {ev.rrule && <span className="badge">↻ RRULE</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </main>
        </div>
      )}

      {tab === "contacts" && (
        <main className="content" style={{ maxWidth: 1180, width: "100%", margin: "0 auto" }}>
          <div className="cal-toolbar">
            <div className="row">
              <input
                className="input"
                style={{ width: 260 }}
                placeholder="Buscar nome, e-mail, telefone..."
                value={contactSearch}
                onChange={(e) => setContactSearch(e.target.value)}
              />
              <button className={`btn sm ${!activeGroup ? "active" : ""}`} onClick={() => setActiveGroup("")}>
                Todos
              </button>
              {contactGroups.map((g) => (
                <button
                  key={g}
                  className={`btn sm ${activeGroup === g ? "active" : ""}`}
                  onClick={() => setActiveGroup(activeGroup === g ? "" : g)}
                >
                  {g}
                </button>
              ))}
            </div>

            <div className="row">
              {conn.mode === "server" && (
                <>
                  <label className="btn sm" style={{ cursor: "pointer" }}>
                    <Upload size={14} /> Importar .vcf
                    <input
                      type="file"
                      accept=".vcf,text/vcard"
                      style={{ display: "none" }}
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        if (!file || !api) return;
                        const res = await api.importContactsVcf(await file.text());
                        setStatusMsg(`${res.importedCount} contato(s) importado(s).`);
                        await refreshAll();
                      }}
                    />
                  </label>
                  <button
                    className="btn sm"
                    onClick={async () => {
                      if (!api) return;
                      const vcf = await api.exportContactsVcf();
                      triggerDownload("contatos.vcf", vcf, "text/vcard;charset=utf-8");
                    }}
                  >
                    <Download size={14} /> Exportar .vcf
                  </button>
                </>
              )}
              <button className="btn primary sm" onClick={() => openContactEditor(null)}>
                <Plus size={14} /> Novo Contato
              </button>
            </div>
          </div>

          <div className="contacts-grid">
            {filteredContacts.map((c) => (
              <div key={c.id} className="contact-card">
                <div className="between">
                  <div className="row">
                    <div className="avatar">
                      {c.photoDataUri && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(c.photoDataUri)
                        ? <img src={c.photoDataUri} alt="" style={{ width: "100%", height: "100%", borderRadius: "inherit", objectFit: "cover" }} />
                        : c.fullName
                        .split(" ")
                        .slice(0, 2)
                        .map((p) => p[0])
                        .join("")
                        .toUpperCase()}
                    </div>
                    <div>
                      <button className="btn sm" onClick={() => openContactEditor(c)}>{c.fullName}</button>
                      {c.org && <div className="muted">{c.title ? `${c.title} · ` : ""}{c.org}</div>}
                    </div>
                  </div>
                  <button
                    className="btn sm danger"
                    onClick={async () => {
                      if (conn.mode === "demo") {
                        setContacts((prev) => prev.filter((x) => x.id !== c.id));
                      } else if (api) {
                        await api.deleteContact(c.id);
                        await refreshAll();
                      }
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>

                {c.phones.map((p, idx) => (
                  <div key={idx} className="muted">📞 {p.value} ({p.type})</div>
                ))}
                {c.emails.map((em, idx) => (
                  <div key={idx} className="muted">✉️ {em.value} ({em.type})</div>
                ))}
                {c.addresses[0] && (
                  <div className="muted">
                    📍 {[c.addresses[0].street, c.addresses[0].city, c.addresses[0].region].filter(Boolean).join(", ")}
                  </div>
                )}
                {c.birthday && <div className="muted">🎂 Aniversário: {c.birthday} (no calendário)</div>}
                {c.groups.length > 0 && (
                  <div className="row">
                    {c.groups.map((g) => (
                      <span key={g} className="badge">{g}</span>
                    ))}
                  </div>
                )}
                {c.note && <div className="muted">{c.note}</div>}
              </div>
            ))}
          </div>
        </main>
      )}

      {tab === "sync" && (
        <main className="content" style={{ maxWidth: 1120, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 18 }}>
          <div className="two-col">
            <div className="card">
              <h3 style={{ marginTop: 0 }}>🍎 Apple iOS / macOS — Assistente em 1 Passo</h3>
              <p className="muted">
                Baixe o perfil <code>.mobileconfig</code> para configurar automaticamente <strong>Calendário (CalDAV)</strong> e{" "}
                <strong>Contatos (CardDAV)</strong> com uma senha de app revogável exclusiva.
              </p>
              <button
                className="btn primary"
                onClick={async () => {
                  if (conn.mode === "demo") {
                    setStatusMsg("No modo servidor conectado, este botão gera e baixa seu perfil Apple .mobileconfig.");
                    return;
                  }
                  if (!api) return;
                  const xml = await api.downloadAppleMobileConfig("Apple iOS/macOS (.mobileconfig)");
                  triggerDownload(`agenda-${conn.username}.mobileconfig`, xml, "application/x-apple-aspen-config");
                  await refreshSyncTab();
                }}
              >
                <Download size={15} /> Baixar Perfil .mobileconfig
              </button>
              <p className="muted" style={{ marginTop: 10 }}>
                No iPhone/iPad: abra o arquivo baixado → <em>Ajustes → Perfil Baixado → Instalar</em>. No macOS: clique duas vezes para abrir em <em>Ajustes do Sistema → Perfis</em>.
              </p>
            </div>

            <div className="card">
              <h3 style={{ marginTop: 0 }}>🤖 Android (DAVx⁵) — CalDAV &amp; CardDAV</h3>
              <p className="muted">
                No <strong>DAVx⁵</strong> (F-Droid / Play Store), escolha <em>Entrar com URL e usuário</em> usando uma senha de app dedicada:
              </p>
              <div className="mono-box" style={{ marginBottom: 10 }}>
                URL Base: {davRootUrl || `${conn.serverUrl}/dav/`}<br />
                Usuário: {conn.username}
              </div>
              <div className="row">
                <input
                  className="input"
                  style={{ flex: 1 }}
                  value={newDavLabel}
                  onChange={(e) => setNewDavLabel(e.target.value)}
                  placeholder="Nome do aparelho (ex: Galaxy S24 DAVx5)"
                />
                <button
                  className="btn primary"
                  onClick={async () => {
                    if (conn.mode === "demo") {
                      setFreshDavSecret({
                        username: "demo",
                        password: "agd-demo-xxxx-yyyy-zzzz",
                        url: davRootUrl,
                      });
                      return;
                    }
                    if (!api) return;
                    const created = await api.createDavPassword(newDavLabel);
                    setFreshDavSecret({
                      username: created.record.username,
                      password: created.password,
                      url: created.davRootUrl,
                    });
                    await refreshSyncTab();
                  }}
                >
                  <KeyRound size={15} /> Gerar Senha de App
                </button>
              </div>
              {freshDavSecret && (
                <div className="mono-box" style={{ marginTop: 10, borderColor: "#10b981" }}>
                  <strong>Copie agora (exibida uma única vez):</strong><br />
                  URL: {freshDavSecret.url}<br />
                  Usuário: {freshDavSecret.username}<br />
                  Senha: {freshDavSecret.password}
                </div>
              )}
            </div>
          </div>

          {conn.mode === "server" && (
            <div className="two-col">
              <div className="card">
                <div className="between">
                  <h3 style={{ margin: 0 }}>Pareamento v2 (Novo Dispositivo)</h3>
                  <button
                    className="btn sm primary"
                    onClick={async () => {
                      if (!api) return;
                      try {
                        const sess = await api.startPairingSession();
                        setPairQr({ uri: sess.uri, qrDataUrl: sess.qrDataUrl });
                      } catch (error) {
                        setStatusMsg(error instanceof Error ? error.message : "Falha ao gerar o QR.");
                      }
                    }}
                  >
                    <QrCode size={14} /> Gerar QR Code
                  </button>
                </div>
                {pairQr && (
                  <div style={{ marginTop: 12, textAlign: "center" }}>
                    <img src={pairQr.qrDataUrl} alt="QR Code Pareamento v2" style={{ borderRadius: 10, background: "#fff", padding: 8 }} />
                    <div className="mono-box" style={{ marginTop: 8, textAlign: "left" }}>{pairQr.uri}</div>
                  </div>
                )}
                {pendingClaims.length > 0 && (
                  <div style={{ marginTop: 14 }}>
                    <strong>Pedidos pendentes:</strong>
                    {pendingClaims.map((p) => (
                      <div key={p.requestId} className="between" style={{ marginTop: 8, padding: 10, border: "1px solid var(--border)", borderRadius: 8 }}>
                        <div>
                          <strong>“{p.device}”</strong> quer conectar — código <strong>{p.formattedCode}</strong>
                        </div>
                        <div className="row">
                          <button className="btn sm danger" onClick={async () => { if (api) { await api.denyClaim(p.requestId); await refreshSyncTab(); } }}>
                            Recusar
                          </button>
                          <button className="btn sm primary" onClick={async () => { if (api) { await api.approveClaim(p.requestId, "owner"); await refreshSyncTab(); } }}>
                            Aprovar (Dono)
                          </button>
                          <button className="btn sm" onClick={async () => { if (api) { await api.approveClaim(p.requestId, "friend"); await refreshSyncTab(); } }}>
                            Aprovar (Amigo)
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="card">
                <h3 style={{ marginTop: 0 }}>Senhas CalDAV/CardDAV &amp; Dispositivos</h3>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {davPasswords.map((pw) => (
                    <div key={pw.id} className="between" style={{ padding: 8, border: "1px solid var(--border)", borderRadius: 8 }}>
                      <div>
                        <strong>{pw.label}</strong> <span className="muted">({pw.username})</span>
                        <div className="muted">{pw.revokedAt ? "Revogada" : "Ativa · SHA-256"}</div>
                      </div>
                      {!pw.revokedAt && (
                        <button className="btn sm danger" onClick={async () => { if (api) { await api.revokeDavPassword(pw.id); await refreshSyncTab(); } }}>
                          Revogar
                        </button>
                      )}
                    </div>
                  ))}
                  {devices.map((dev) => (
                    <div key={dev.id} className="between" style={{ padding: 8, border: "1px solid var(--border)", borderRadius: 8 }}>
                      <div>
                        <strong>{dev.name}</strong> <span className="badge">{dev.role}</span>
                        <div className="muted">{dev.platform} · {dev.revokedAt ? "Revogado" : "Ativo"}</div>
                      </div>
                      {!dev.revokedAt && (
                        <button className="btn sm danger" onClick={async () => { if (api) { await api.revokeDevice(dev.id); await refreshSyncTab(); } }}>
                          Revogar
                        </button>
                      )}
                    </div>
                  ))}
                  {davPasswords.length === 0 && devices.length === 0 && (
                    <span className="muted">Nenhuma credencial emitida ainda. Principal: {principalUrl}</span>
                  )}
                </div>
              </div>
            </div>
          )}
        </main>
      )}

      {tab === "about" && (
        <main className="content" style={{ maxWidth: 760, width: "100%", margin: "0 auto" }}>
          <div className="card">
            <h2 style={{ marginTop: 0 }}>Agenda — Barreto Personal Suite</h2>
            <p>
              Alternativa privada, gratuita e open source ao Google Calendar e Google Contacts com compatibilidade
              nativa <strong>CalDAV (RFC 4791)</strong>, <strong>CardDAV (RFC 6352)</strong>,{" "}
              <strong>iCalendar (RFC 5545)</strong> e <strong>vCard 4.0 (RFC 6350)</strong>.
            </p>
            <p className="muted">
              Baseado em <strong>Agenda</strong> por <strong>Diego Barreto</strong> (https://github.com/BarretoDiego)
              — licenciado sob <strong>GNU AGPL-3.0-or-later</strong>.
            </p>
            <p className="muted">
              Privacidade: zero telemetria, zero anúncios e zero nuvem proprietária. Todos os dados trafegam apenas
              entre os seus dispositivos e o servidor privado configurado por você.
            </p>
          </div>
        </main>
      )}

      {/* Event Details Modal */}
      {selectedEvent && (
        <div className="modal-backdrop" onClick={() => setSelectedEvent(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="between">
              <h3 style={{ margin: 0 }}>{selectedEvent.summary}</h3>
              <span className="badge" style={{ background: selectedEvent.calendarColor, color: "#fff" }}>
                {selectedEvent.calendarName}
              </span>
            </div>
            <p className="muted">
              {selectedEvent.allDay ? formatEventDate(selectedEvent) : new Date(selectedEvent.start).toLocaleString("pt-BR")}
              {" — "}{formatTimeRange(selectedEvent)}
            </p>
            {selectedEvent.location && <p>📍 {selectedEvent.location}</p>}
            {selectedEvent.description && <p>{selectedEvent.description}</p>}
            {selectedEvent.rrule && <p className="muted">Recorrência: <code>{selectedEvent.rrule}</code></p>}
            {selectedEvent.attendees.length > 0 && (
              <p className="muted">Convidados: {selectedEvent.attendees.map((a) => a.email).join(", ")}</p>
            )}
            <div className="between" style={{ marginTop: 16 }}>
              <div className="row">
                {conn.mode === "server" && !selectedEvent.readOnly && (
                  <button
                    className="btn sm"
                    onClick={async () => {
                      if (!api) return;
                      const ics = await api.downloadEventInviteIcs(selectedEvent.eventId);
                      triggerDownload(`convite-${selectedEvent.uid}.ics`, ics, "text/calendar;charset=utf-8");
                    }}
                  >
                    <Download size={14} /> Convite .ics
                  </button>
                )}
                {!selectedEvent.readOnly && (
                  <button className="btn sm danger" onClick={() => void handleDeleteEvent(selectedEvent)}>
                    <Trash2 size={14} /> Excluir
                  </button>
                )}
              </div>
              <button className="btn sm" onClick={() => setSelectedEvent(null)}>Fechar</button>
            </div>
          </div>
        </div>
      )}

      {/* Create Event Modal */}
      {showEventModal && (
        <div className="modal-backdrop" onClick={() => setShowEventModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>Novo Evento</h3>
            <form onSubmit={handleCreateEvent}>
              <div className="field">
                <label>Título</label>
                <input className="input" required value={evSummary} onChange={(e) => setEvSummary(e.target.value)} />
              </div>
              <div className="field">
                <label>Calendário</label>
                <select className="select" value={evCalId} onChange={(e) => setEvCalId(e.target.value)}>
                  {calendars.filter((c) => c.permission !== "read").map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </div>
              <label className="row" style={{ marginBottom: 12 }}>
                <input type="checkbox" checked={evAllDay} onChange={(e) => setEvAllDay(e.target.checked)} />
                <span>Dia inteiro</span>
              </label>
              <div className="two-col">
                <div className="field">
                  <label>Início</label>
                  <input className="input" type="datetime-local" value={evStart} onChange={(e) => setEvStart(e.target.value)} />
                </div>
                <div className="field">
                  <label>Fim</label>
                  <input className="input" type="datetime-local" value={evEnd} onChange={(e) => setEvEnd(e.target.value)} />
                </div>
              </div>
              <div className="field">
                <label>Recorrência (RRULE RFC 5545)</label>
                <select className="select" value={evRrule} onChange={(e) => setEvRrule(e.target.value)}>
                  <option value="">Não se repete</option>
                  <option value="FREQ=DAILY">Diariamente</option>
                  <option value="FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR">Dias úteis (Seg–Sex)</option>
                  <option value="FREQ=WEEKLY">Semanalmente</option>
                  <option value="FREQ=MONTHLY">Mensalmente</option>
                  <option value="FREQ=YEARLY">Anualmente</option>
                </select>
              </div>
              <div className="two-col">
                <div className="field">
                  <label>Lembrete VALARM (minutos antes)</label>
                  <input className="input" type="number" min="0" value={evAlarmMin} onChange={(e) => setEvAlarmMin(e.target.value)} />
                </div>
                <div className="field">
                  <label>Local</label>
                  <input className="input" value={evLocation} onChange={(e) => setEvLocation(e.target.value)} />
                </div>
              </div>
              <div className="field">
                <label>Convidados (e-mails separados por vírgula)</label>
                <input className="input" placeholder="pessoa@example.org" value={evAttendee} onChange={(e) => setEvAttendee(e.target.value)} />
              </div>
              <div className="field">
                <label>Descrição</label>
                <textarea className="textarea" rows={2} value={evDesc} onChange={(e) => setEvDesc(e.target.value)} />
              </div>
              <div className="between">
                <button className="btn" type="button" onClick={() => setShowEventModal(false)}>Cancelar</button>
                <button className="btn primary" type="submit">Salvar Evento</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* New Calendar Modal */}
      {showCalModal && (
        <div className="modal-backdrop" onClick={() => setShowCalModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>Novo Calendário</h3>
            <form onSubmit={handleCreateCalendar}>
              <div className="field">
                <label>Nome</label>
                <input className="input" required value={newCalName} onChange={(e) => setNewCalName(e.target.value)} />
              </div>
              <div className="field">
                <label>Cor</label>
                <input type="color" value={newCalColor} onChange={(e) => setNewCalColor(e.target.value)} />
              </div>
              <div className="between">
                <button className="btn" type="button" onClick={() => setShowCalModal(false)}>Cancelar</button>
                <button className="btn primary" type="submit">Criar</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Share Calendar Modal */}
      {shareCal && (
        <div className="modal-backdrop" onClick={() => setShareCal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>Compartilhar “{shareCal.name}”</h3>
            <p className="muted">Compartilhe com familiares/amigos na sua Tailnet com permissão de leitura ou edição.</p>
            <div className="row" style={{ marginBottom: 14 }}>
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="Usuário (ex: julia)"
                value={shareUsername}
                onChange={(e) => setShareUsername(e.target.value)}
              />
              <select className="select" style={{ width: 150 }} value={sharePerm} onChange={(e) => setSharePerm(e.target.value as "read" | "write")}>
                <option value="read">Somente leitura</option>
                <option value="write">Leitura + Escrita</option>
              </select>
              <button
                className="btn primary"
                onClick={async () => {
                  if (!api || !shareUsername.trim()) return;
                  await api.addShare(shareCal.id, { username: shareUsername.trim(), permission: sharePerm });
                  setShareUsername("");
                  const r = await api.listShares(shareCal.id);
                  setShares(r.shares);
                }}
              >
                Adicionar
              </button>
            </div>
            {shares.map((s) => (
              <div key={s.id} className="between" style={{ padding: 8, border: "1px solid var(--border)", borderRadius: 8, marginBottom: 6 }}>
                <span><strong>{s.sharedWithUsername}</strong> — {s.permission === "write" ? "Leitura + Escrita" : "Somente leitura"}</span>
                <button
                  className="btn sm danger"
                  onClick={async () => {
                    if (!api) return;
                    await api.removeShare(shareCal.id, s.id);
                    const r = await api.listShares(shareCal.id);
                    setShares(r.shares);
                  }}
                >
                  Remover
                </button>
              </div>
            ))}
            <div style={{ marginTop: 12, textAlign: "right" }}>
              <button className="btn" onClick={() => setShareCal(null)}>Fechar</button>
            </div>
          </div>
        </div>
      )}

      {/* Create Contact Modal */}
      {showContactModal && (
        <div className="modal-backdrop" onClick={() => setShowContactModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>{editingContact ? "Editar contato" : "Novo contato"}</h3>
            <form onSubmit={handleSaveContact}>
              <div className="field">
                <label>Nome Completo</label>
                <input className="input" required value={cName} onChange={(e) => setCName(e.target.value)} />
              </div>
              <div className="two-col">
                <div className="field">
                  <label>Telefone</label>
                  <input className="input" value={cPhone} onChange={(e) => setCPhone(e.target.value)} />
                </div>
                <div className="field">
                  <label>E-mail</label>
                  <input className="input" type="email" value={cEmail} onChange={(e) => setCEmail(e.target.value)} />
                </div>
              </div>
              <div className="two-col">
                <div className="field">
                  <label>Organização</label>
                  <input className="input" value={cOrg} onChange={(e) => setCOrg(e.target.value)} />
                </div>
                <div className="field">
                  <label>Aniversário (aparece no calendário)</label>
                  <input className="input" placeholder="AAAA-MM-DD ou --MM-DD" value={cBirthday} onChange={(e) => setCBirthday(e.target.value)} />
                </div>
              </div>
              <div className="field">
                <label>Rua e número</label>
                <input className="input" value={cStreet} onChange={(event) => setCStreet(event.target.value)} />
              </div>
              <div className="field">
                <label>Foto</label>
                <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (!file) return;
                  if (file.size > 2_000_000 || !/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
                    setStatusMsg("Escolha uma imagem válida de até 2 MB.");
                    return;
                  }
                  const reader = new FileReader();
                  reader.onload = () => { if (typeof reader.result === "string") setCPhoto(reader.result); };
                  reader.readAsDataURL(file);
                }} />
                {cPhoto && <button type="button" className="btn sm" onClick={() => setCPhoto(null)}>Remover foto</button>}
              </div>
              <div className="two-col">
                <div className="field">
                  <label>Cidade</label>
                  <input className="input" value={cCity} onChange={(e) => setCCity(e.target.value)} />
                </div>
                <div className="field">
                  <label>Grupos (separados por vírgula)</label>
                  <input className="input" value={cGroups} onChange={(e) => setCGroups(e.target.value)} />
                </div>
              </div>
              <div className="field">
                <label>Notas</label>
                <textarea className="textarea" rows={2} value={cNote} onChange={(e) => setCNote(e.target.value)} />
              </div>
              <div className="between">
                <button className="btn" type="button" onClick={() => setShowContactModal(false)}>Cancelar</button>
                <button className="btn primary" type="submit">Salvar Contato</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
