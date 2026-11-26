import "react-native-url-polyfill/auto";
import React, { useEffect, useState } from "react";
import {
  Alert,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { CameraView, useCameraPermissions } from "expo-camera";
import { getRandomBytesAsync, randomUUID } from "expo-crypto";
import * as Clipboard from "expo-clipboard";
import * as FileSystem from "expo-file-system";
import * as Sharing from "expo-sharing";
import * as SecureStore from "expo-secure-store";
import { StatusBar } from "expo-status-bar";
import { MOBILE_DEMO_CONTACTS, MOBILE_DEMO_EVENTS, type MobileContact, type MobileEvent } from "./src/demo";
import { computeVerificationCode, parsePairingUri } from "./src/pairing";
import { createTransport } from "./src/transport";
import { findPairingRoute } from "../server/src/tls-policy";

type Tab = "calendar" | "contacts" | "sync" | "about";
type ViewMode = "month" | "week" | "day" | "agenda";

interface SavedSession {
  mode: "demo" | "server";
  serverUrl: string;
  serverName: string;
  token: string;
  username: string;
  fingerprint?: string;
}

const SESSION_KEY = "agenda_mobile_session_v1";

export default function App() {
  return <SafeAreaProvider><Agenda /></SafeAreaProvider>;
}

function orderedRange(anchor: Date, mode: ViewMode): [Date, Date] {
  const from = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  if (mode === "month") from.setDate(1);
  if (mode === "week") from.setDate(from.getDate() - from.getDay());
  const to = new Date(from);
  if (mode === "month") to.setMonth(to.getMonth() + 1);
  else to.setDate(to.getDate() + (mode === "week" ? 7 : mode === "agenda" ? 45 : 1));
  return [from, to];
}

function dayKey(date: Date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((value) =>
    String(value).padStart(2, "0"),
  ).join("-");
}

function Agenda() {
  const [session, setSession] = useState<SavedSession | null>(null);
  const [tab, setTab] = useState<Tab>("calendar");
  const [viewMode, setViewMode] = useState<ViewMode>("agenda");
  const [events, setEvents] = useState<MobileEvent[]>([]);
  const [contacts, setContacts] = useState<MobileContact[]>([]);

  // Pairing v2 state
  const [pairUri, setPairUri] = useState("");
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [pairMessage, setPairMessage] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [manualUrl, setManualUrl] = useState("");
  const [manualToken, setManualToken] = useState("");
  const [manualFp, setManualFp] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [anchor, setAnchor] = useState(() => new Date());
  const [selectedDay, setSelectedDay] = useState("");
  const [contactDraft, setContactDraft] = useState<MobileContact | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [dav, setDav] = useState<{ url: string; username: string; password: string } | null>(null);

  useEffect(() => {
    (async () => {
      if (process.env.EXPO_PUBLIC_DEMO_MODE === "1") {
        setEvents(MOBILE_DEMO_EVENTS);
        setContacts(MOBILE_DEMO_CONTACTS);
        setSession({ mode: "demo", serverUrl: "", serverName: "Modo Demonstração", token: "", username: "demo" });
        return;
      }
      try {
        const raw = await SecureStore.getItemAsync(SESSION_KEY);
        if (raw) setSession(JSON.parse(raw) as SavedSession);
      } catch {
        // Fallback when secure store is unavailable
      }
    })();
  }, []);

  useEffect(() => {
    const receive = (url: string) => {
      try {
        parsePairingUri(url);
        setPairUri(url);
      } catch {
        setPairMessage("Link de pareamento do Agenda inválido.");
      }
    };
    void Linking.getInitialURL().then((url) => { if (url?.startsWith("agenda:")) receive(url); });
    const subscription = Linking.addEventListener("url", ({ url }) => receive(url));
    return () => subscription.remove();
  }, []);

  const authorize = (current: SavedSession) => {
    const send = createTransport(current.serverUrl, current.fingerprint);
    return async (path: string, method = "GET", body?: object) => {
      const response = await send(path, {
        method,
        headers: {
          Authorization: `Bearer ${current.token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) throw new Error(`O servidor respondeu HTTP ${response.status}.`);
      return response;
    };
  };

  useEffect(() => {
    if (!session || session.mode !== "server") return;
    let active = true;
    void (async () => {
      try {
        const request = authorize(session);
        const [from, to] = orderedRange(anchor, viewMode);
        const query = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
        const [evRes, ctRes] = await Promise.all([
          request(`/v1/events?${query}`),
          request("/v1/contacts"),
        ]);
        if (!active) return;
        const feed = evRes.json<{ occurrences: Array<MobileEvent & {
          occurrenceId: string; calendarColor: string; calendarName: string;
        }> }>();
        setEvents(feed.occurrences.map((event) => ({
          ...event,
          id: event.occurrenceId,
          color: event.calendarColor || "#3B82F6",
        })));
        const addressBook = ctRes.json<{ contacts: Array<MobileContact & {
          phones: Array<{ type: string; value: string }>; emails: Array<{ type: string; value: string }>;
        }> }>();
        setContacts(addressBook.contacts.map((contact) => ({
          ...contact,
          phone: contact.phones[0]?.value,
          email: contact.emails[0]?.value,
        })));
      } catch (error) {
        if (active) setFeedback(error instanceof Error ? error.message : "Falha na sincronização.");
      }
    })();
    return () => { active = false; };
  }, [session, anchor, viewMode, refresh]);

  const persistSession = async (next: SavedSession | null) => {
    if (next?.mode === "server") await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(next));
    else await SecureStore.deleteItemAsync(SESSION_KEY);
    setEvents(next?.mode === "demo" ? MOBILE_DEMO_EVENTS : []);
    setContacts(next?.mode === "demo" ? MOBILE_DEMO_CONTACTS : []);
    setDav(null);
    setContactDraft(null);
    setFeedback("");
    setSession(next);
  };

  const handlePair = async () => {
    if (pairBusy) return;
    setPairBusy(true);
    setPairMessage(null);
    setPairCode(null);
    try {
      const parsed = parsePairingUri(pairUri);
      const { target, send } = await findPairingRoute(parsed.urls, async (url) => {
        const request = createTransport(url.origin, parsed.fp);
        const info = await request("/.well-known/suite-service.json");
        const app = info.ok ? info.json<{ app?: string }>().app : undefined;
        if (app !== "almanaque" && app !== "agenda") {
          throw new Error("Servidor Agenda indisponível.");
        }
        return { target: url.origin, send: request };
      });
      const nonce = Array.from(await getRandomBytesAsync(8), (byte) => byte.toString(16).padStart(2, "0")).join("");
      const expected = computeVerificationCode(parsed.pair, nonce);

      const claimRes = await send("/v1/pair/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: parsed.pair, device: `Agenda ${Platform.OS}`, platform: Platform.OS, nonce }),
      });
      if (!claimRes.ok) throw new Error(`Falha no pedido de pareamento (${claimRes.status}).`);
      const claim = claimRes.json<{ requestId: string; code: string; expiresInSec: number }>();
      if (claim.code !== expected) throw new Error("O código retornado pelo servidor é diferente do código local.");
      setPairCode(`${claim.code.slice(0, 3)} ${claim.code.slice(3)}`);
      setPairMessage(`Confirme o código no servidor “${parsed.name}”.`);

      const path = `/v1/pair/claim/${claim.requestId}`;
      const headers = { "X-Pair-Secret": parsed.pair };
      const deadline = Date.now() + claim.expiresInSec * 1000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const response = await send(path, { headers });
        const poll = response.json<{ status: string; token?: string; user?: { username: string } }>();
        if (poll.status === "approved" && poll.token && poll.user) {
          await persistSession({
            mode: "server",
            serverUrl: target,
            serverName: parsed.name,
            token: poll.token,
            username: poll.user.username,
            fingerprint: parsed.fp,
          });
          await send(path + "/ack", { method: "POST", headers }).catch(() => undefined);
          setPairUri("");
          return;
        }
        if (poll.status === "denied" || poll.status === "expired") break;
      }
      throw new Error("Pareamento recusado ou expirado.");
    } catch (error) {
      setPairMessage(error instanceof Error ? error.message : "Erro no pareamento.");
    } finally {
      setPairBusy(false);
    }
  };

  const manualConnect = async () => {
    try {
      const next: SavedSession = {
        mode: "server", serverUrl: manualUrl.trim(), serverName: "", username: "",
        token: manualToken.trim(), fingerprint: manualFp.trim().toLowerCase() || undefined,
      };
      if (!/^[0-9a-f]{64}$/i.test(next.token)) throw new Error("Informe um token de dispositivo válido.");
      const result = await authorize(next)("/v1/pair");
      const reply = result.json<{ name: string; user: { username: string } }>();
      await persistSession({ ...next, serverName: reply.name, username: reply.user.username });
      setManualToken("");
    } catch (error) {
      setPairMessage(error instanceof Error ? error.message : "Falha na conexão.");
    }
  };

  const openScanner = async () => {
    const permission = cameraPermission?.granted ? cameraPermission : await requestCameraPermission();
    if (!permission.granted) {
      setPairMessage("Autorize a câmera ou cole o link de pareamento.");
      return;
    }
    setScanning(true);
  };

  const doAction = async (action: () => Promise<void>) => {
    try {
      setFeedback("");
      await action();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "Ação indisponível.");
    }
  };

  const saveContact = async () => {
    if (!session || !contactDraft?.fullName.trim()) throw new Error("Informe o nome do contato.");
    const contact = { ...contactDraft, fullName: contactDraft.fullName.trim() };
    if (session.mode === "demo") {
      setContacts((current) => contact.id
        ? current.map((item) => item.id === contact.id ? contact : item)
        : [...current, { ...contact, id: randomUUID() }]);
    } else {
      const { id, fullName, org, birthday, groups, phone, email } = contact;
      const phones = contact.phones?.slice(1) ?? [];
      const emails = contact.emails?.slice(1) ?? [];
      if (phone?.trim()) phones.unshift({ type: contact.phones?.[0]?.type ?? "cell", value: phone.trim() });
      if (email?.trim()) emails.unshift({ type: contact.emails?.[0]?.type ?? "home", value: email.trim() });
      const payload = {
        fullName, org, birthday: birthday || null,
        groups: groups.map((group) => group.trim()).filter(Boolean),
        phones, emails,
      };
      const path = id ? "/v1/contacts/" + encodeURIComponent(id) : "/v1/contacts";
      await authorize(session)(path, id ? "PATCH" : "POST", payload);
      setRefresh((value) => value + 1);
    }
    setContactDraft(null);
  };

  const removeContact = async (id: string) => {
    if (!session) return;
    if (session.mode === "demo") setContacts((items) => items.filter((item) => item.id !== id));
    else {
      await authorize(session)("/v1/contacts/" + encodeURIComponent(id), "DELETE");
      setRefresh((value) => value + 1);
    }
    setContactDraft(null);
  };

  const issueDav = async () => {
    if (!session || session.mode !== "server") return;
    const result = await authorize(session)("/v1/dav/passwords", "POST", { label: "DAVx⁵" });
    const data = result.json<{ davRootUrl: string; record: { username: string }; password: string }>();
    setDav({ url: data.davRootUrl, username: data.record.username, password: data.password });
  };

  const shareAppleProfile = async () => {
    if (!session || session.mode !== "server") return;
    if (!FileSystem.cacheDirectory || !await Sharing.isAvailableAsync()) throw new Error("Compartilhamento de arquivos indisponível neste dispositivo.");
    const response = await authorize(session)("/v1/dav/mobileconfig", "POST", { label: "Perfil Apple" });
    const file = FileSystem.cacheDirectory + `agenda-${randomUUID()}.mobileconfig`;
    try {
      await FileSystem.writeAsStringAsync(file, response.text());
      await Sharing.shareAsync(file, { UTI: "com.apple.mobileconfig", mimeType: "application/x-apple-aspen-config" });
    } finally {
      await FileSystem.deleteAsync(file, { idempotent: true });
    }
  };

  if (!session) {
    return (
      <SafeAreaView style={styles.root}>
        <StatusBar style="light" />
        <ScrollView contentContainerStyle={styles.centerBox}>
          <Text style={styles.title}>Agenda</Text>
          <Text style={styles.subtitle}>
            Calendário CalDAV e Contatos CardDAV privados na sua Tailnet (GNU AGPL-3.0).
          </Text>

          <Text style={styles.label}>Link / QR Code de Pareamento v2</Text>
          <TextInput
            style={styles.input}
            placeholder="agenda://pair?v=2&name=...&pair=...&url=https://..."
            placeholderTextColor="#64748b"
            value={pairUri}
            onChangeText={setPairUri}
            autoCapitalize="none"
          />

          {scanning && (
            <CameraView style={{ height: 220, overflow: "hidden" }} barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data }) => {
                setScanning(false);
                try {
                  parsePairingUri(data);
                  setPairUri(data);
                  setPairMessage(null);
                } catch {
                  setPairMessage("O QR Code não é um convite do Agenda.");
                }
              }} />
          )}
          <TouchableOpacity style={styles.primaryBtn} disabled={pairBusy || !pairUri.trim()} onPress={handlePair}>
            <Text style={styles.btnText}>Parear</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.secondaryBtn} onPress={() => scanning ? setScanning(false) : void openScanner()}>
            <Text style={styles.btnText}>{scanning ? "Fechar câmera" : "Ler QR Code"}</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.secondaryBtn}
            onPress={() => {
              setEvents(MOBILE_DEMO_EVENTS);
              setContacts(MOBILE_DEMO_CONTACTS);
              setSession({ mode: "demo", serverUrl: "", serverName: "Modo Demonstração", token: "", username: "demo" });
            }}
          >
            <Text style={styles.btnText}>Entrar no Modo Demonstração</Text>
          </TouchableOpacity>

          {pairCode && (
            <View style={styles.codeCard}>
              <Text style={styles.muted}>Código de verificação:</Text>
              <Text style={styles.codeText}>{pairCode}</Text>
            </View>
          )}
          {pairMessage && <Text style={styles.infoText}>{pairMessage}</Text>}

          <TouchableOpacity style={styles.advToggle} onPress={() => setShowAdvanced((v) => !v)}>
            <Text style={styles.muted}>{showAdvanced ? "▼" : "▶"} Avançado (URL manual e token)</Text>
          </TouchableOpacity>

          {showAdvanced && (
            <View style={styles.card}>
              <TextInput
                style={styles.input}
                placeholder="https://agenda.mesh.example.org:8550"
                placeholderTextColor="#64748b"
                value={manualUrl}
                onChangeText={setManualUrl}
                autoCapitalize="none"
              />
              <TextInput
                style={styles.input}
                placeholder="Token Bearer (64 hex)"
                placeholderTextColor="#64748b"
                secureTextEntry
                value={manualToken}
                onChangeText={setManualToken}
                autoCapitalize="none"
              />
              <TextInput style={styles.input} placeholder="Fingerprint SHA-256 para rota local"
                placeholderTextColor="#64748b" value={manualFp} onChangeText={setManualFp} autoCapitalize="none" />
              <TouchableOpacity style={styles.primaryBtn} onPress={manualConnect}>
                <Text style={styles.btnText}>Conectar Manualmente</Text>
              </TouchableOpacity>
            </View>
          )}
        </ScrollView>
      </SafeAreaView>
    );
  }

  const [from, to] = orderedRange(anchor, viewMode);
  const days: Date[] = [];
  for (const day = new Date(from); day < to && viewMode !== "agenda"; day.setDate(day.getDate() + 1)) {
    days.push(new Date(day));
  }
  const coversDay = (event: MobileEvent, day: Date) => {
    const next = new Date(day);
    next.setDate(next.getDate() + 1);
    if (event.allDay) return event.start.slice(0, 10) <= dayKey(day) && event.end.slice(0, 10) > dayKey(day);
    return new Date(event.start) < next && new Date(event.end) > day;
  };
  const shownEvents = events.filter((event) => viewMode === "agenda"
    ? new Date(event.start) < to && new Date(event.end) > from
    : days.some((day) => (!selectedDay || dayKey(day) === selectedDay) && coversDay(event, day)));

  const shift = (direction: number) => {
    const next = new Date(anchor);
    if (viewMode === "month") {
      next.setDate(1);
      next.setMonth(next.getMonth() + direction);
    } else {
      next.setDate(next.getDate() + direction * (viewMode === "week" ? 7 : viewMode === "agenda" ? 45 : 1));
    }
    setSelectedDay("");
    setAnchor(next);
  };

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <View>
          <Text style={styles.headerTitle}>Agenda</Text>
          <Text style={styles.muted}>{session.serverName}</Text>
        </View>
        <TouchableOpacity style={styles.smallBtn} onPress={() => void doAction(() => persistSession(null))}>
          <Text style={styles.btnText}>Sair</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.tabRow}>
        {(["calendar", "contacts", "sync", "about"] as Tab[]).map((t) => (
          <TouchableOpacity
            key={t}
            style={[styles.tabBtn, tab === t && styles.tabBtnActive]}
            onPress={() => setTab(t)}
          >
            <Text style={styles.tabText}>
              {t === "calendar" ? "Calendário" : t === "contacts" ? "Contatos" : t === "sync" ? "CalDAV" : "Sobre"}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {feedback ? <Text accessibilityRole="alert" style={styles.infoText}>{feedback}</Text> : null}
        {tab === "calendar" && (
          <>
            <View style={styles.viewRow}>
              {(["month", "week", "day", "agenda"] as ViewMode[]).map((vm) => (
                <TouchableOpacity
                  key={vm}
                  style={[styles.pill, viewMode === vm && styles.pillActive]}
                  onPress={() => { setViewMode(vm); setSelectedDay(""); }}
                >
                  <Text style={styles.pillText}>
                    {vm === "month" ? "Mês" : vm === "week" ? "Semana" : vm === "day" ? "Dia" : "Pauta"}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <View style={styles.viewRow}>
              <TouchableOpacity style={styles.pill} onPress={() => shift(-1)}><Text style={styles.pillText}>Anterior</Text></TouchableOpacity>
              <Text style={styles.cardTitle}>{from.toLocaleDateString("pt-BR")}</Text>
              <TouchableOpacity style={styles.pill} onPress={() => shift(1)}><Text style={styles.pillText}>Próximo</Text></TouchableOpacity>
            </View>
            {(viewMode === "month" || viewMode === "week") && (
              <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                {["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"].map((day) => (
                  <Text key={day} style={[styles.muted, { width: "14.28%", textAlign: "center" }]}>{day}</Text>
                ))}
                {viewMode === "month" && Array.from({ length: from.getDay() }, (_, i) => <View key={i} style={{ width: "14.28%" }} />)}
                {days.map((day) => {
                  const key = dayKey(day);
                  const hasEvents = events.some((event) => coversDay(event, day));
                  return (
                    <TouchableOpacity key={key} onPress={() => setSelectedDay((previous) => previous === key ? "" : key)}
                      style={{ width: "14.28%", alignItems: "center", paddingVertical: 10, backgroundColor: selectedDay === key ? "#1e3a8a" : "transparent" }}>
                      <Text style={[styles.pillText, hasEvents && { color: "#93c5fd" }]}>{day.getDate()}{hasEvents ? " •" : ""}</Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            )}
            {!shownEvents.length && <Text style={styles.muted}>Nenhum evento neste período.</Text>}
            {shownEvents.map((ev) => (
              <View key={ev.id} style={[styles.card, { borderLeftWidth: 4, borderLeftColor: ev.color }]}>
                <Text style={styles.cardTitle}>{ev.summary}</Text>
                <Text style={styles.muted}>
                  {ev.calendarName} · {ev.allDay ? "Dia inteiro" : new Date(ev.start).toLocaleString("pt-BR")}
                </Text>
                {ev.location ? <Text style={styles.muted}>📍 {ev.location}</Text> : null}
              </View>
            ))}
          </>
        )}

        {tab === "contacts" && (
          <>
            {contactDraft ? (
              <View style={styles.card}>
                {([
                  ["fullName", "Nome"], ["org", "Organização"], ["phone", "Telefone"],
                  ["email", "E-mail"], ["birthday", "Aniversário (AAAA-MM-DD)"],
                ] as const).map(([field, label]) => (
                  <TextInput key={field} style={styles.input} placeholder={label}
                    placeholderTextColor="#94a3b8" accessibilityLabel={label}
                    value={contactDraft[field] ?? ""} onChangeText={(value) => setContactDraft({ ...contactDraft, [field]: value })} />
                ))}
                <TextInput style={styles.input} placeholder="Grupos separados por vírgula" placeholderTextColor="#94a3b8"
                  value={contactDraft.groups.join(",")} onChangeText={(value) => setContactDraft({ ...contactDraft, groups: value.split(",") })} />
                <TouchableOpacity style={styles.primaryBtn} onPress={() => void doAction(saveContact)}>
                  <Text style={styles.btnText}>Salvar contato</Text>
                </TouchableOpacity>
                {contactDraft.id && (
                  <TouchableOpacity style={styles.secondaryBtn} onPress={() => {
                    const id = contactDraft.id;
                    Alert.alert("Excluir contato?", contactDraft.fullName, [
                      { text: "Cancelar", style: "cancel" },
                      { text: "Excluir", style: "destructive", onPress: () => void doAction(() => removeContact(id)) },
                    ]);
                  }}>
                    <Text style={styles.btnText}>Excluir contato</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity style={styles.secondaryBtn} onPress={() => setContactDraft(null)}>
                  <Text style={styles.btnText}>Cancelar</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <TouchableOpacity style={styles.primaryBtn} onPress={() => setContactDraft({ id: "", fullName: "", groups: [] })}>
                <Text style={styles.btnText}>Novo contato</Text>
              </TouchableOpacity>
            )}
            {contacts.map((contact) => (
              <TouchableOpacity key={contact.id} style={styles.card} onPress={() => setContactDraft(contact)}>
                <Text style={styles.cardTitle}>{contact.fullName}</Text>
                {[contact.org, contact.phone, contact.email, contact.birthday].filter(Boolean).map((value, index) => (
                  <Text key={index} style={styles.muted}>{value}</Text>
                ))}
              </TouchableOpacity>
            ))}
          </>
        )}

        {tab === "sync" && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Sincronizar Calendário e Contatos</Text>
            {session.mode === "demo" ? (
              <Text style={styles.muted}>Conecte um servidor Agenda para gerar credenciais de sincronização.</Text>
            ) : (
              <>
                <TouchableOpacity style={styles.primaryBtn} onPress={() => void doAction(shareAppleProfile)}>
                  <Text style={styles.btnText}>Gerar perfil para iOS e macOS</Text>
                </TouchableOpacity>
                <Text style={styles.muted}>Salve o perfil e instale-o em Ajustes ou Ajustes do Sistema.</Text>
                <TouchableOpacity style={styles.secondaryBtn} onPress={() => void doAction(issueDav)}>
                  <Text style={styles.btnText}>Gerar senha para DAVx⁵</Text>
                </TouchableOpacity>
                {dav && (
                  <>
                    <Text selectable style={styles.muted}>{dav.url}</Text>
                    <Text selectable style={styles.muted}>Usuário {dav.username}</Text>
                    <TouchableOpacity style={styles.smallBtn} onPress={() => void Clipboard.setStringAsync(dav.password)}>
                      <Text style={styles.btnText}>Copiar senha de app</Text>
                    </TouchableOpacity>
                  </>
                )}
              </>
            )}
          </View>
        )}

        {tab === "about" && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Agenda — dev.barreto.agenda</Text>
            <Text style={styles.muted}>
              Baseado em Agenda por Diego Barreto (https://github.com/BarretoDiego) — licenciado sob GNU AGPL-3.0-or-later.
            </Text>
            <Text style={[styles.muted, { marginTop: 8 }]}>
              Zero telemetria, zero anúncios. Todos os seus eventos e contatos ficam no seu servidor privado.
            </Text>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0b1120" },
  centerBox: { padding: 24, justifyContent: "center", flexGrow: 1 },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: "#111827",
    borderBottomWidth: 1,
    borderBottomColor: "#263244",
  },
  headerTitle: { color: "#f1f5f9", fontSize: 18, fontWeight: "700" },
  title: { color: "#f1f5f9", fontSize: 28, fontWeight: "700", marginBottom: 6 },
  subtitle: { color: "#94a3b8", fontSize: 14, marginBottom: 20 },
  label: { color: "#94a3b8", fontSize: 13, marginBottom: 6 },
  input: {
    backgroundColor: "#111827",
    borderWidth: 1,
    borderColor: "#263244",
    borderRadius: 10,
    padding: 12,
    color: "#f1f5f9",
    marginBottom: 12,
  },
  primaryBtn: {
    backgroundColor: "#2563eb",
    padding: 13,
    borderRadius: 10,
    alignItems: "center",
    marginBottom: 10,
  },
  secondaryBtn: {
    backgroundColor: "#1e293b",
    borderWidth: 1,
    borderColor: "#334155",
    padding: 13,
    borderRadius: 10,
    alignItems: "center",
    marginBottom: 10,
  },
  smallBtn: { backgroundColor: "#1e293b", paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8 },
  btnText: { color: "#fff", fontWeight: "600" },
  muted: { color: "#94a3b8", fontSize: 13 },
  infoText: { color: "#93c5fd", marginTop: 8, fontSize: 13 },
  codeCard: {
    marginTop: 12,
    padding: 14,
    borderRadius: 10,
    backgroundColor: "#111827",
    borderWidth: 1,
    borderColor: "#3b82f6",
    alignItems: "center",
  },
  codeText: { color: "#93c5fd", fontSize: 26, fontWeight: "700", letterSpacing: 4, marginTop: 4 },
  advToggle: { marginTop: 14, marginBottom: 8 },
  tabRow: { flexDirection: "row", padding: 10, gap: 6, backgroundColor: "#111827" },
  tabBtn: { flex: 1, paddingVertical: 8, borderRadius: 8, alignItems: "center", backgroundColor: "#1e293b" },
  tabBtnActive: { backgroundColor: "#2563eb" },
  tabText: { color: "#f1f5f9", fontSize: 12, fontWeight: "600" },
  body: { padding: 14, gap: 10 },
  viewRow: { flexDirection: "row", gap: 6, marginBottom: 6 },
  pill: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, backgroundColor: "#1e293b" },
  pillActive: { backgroundColor: "#2563eb" },
  pillText: { color: "#f1f5f9", fontSize: 12, fontWeight: "600" },
  card: {
    backgroundColor: "#111827",
    borderWidth: 1,
    borderColor: "#263244",
    borderRadius: 12,
    padding: 14,
    marginBottom: 10,
  },
  cardTitle: { color: "#f1f5f9", fontSize: 15, fontWeight: "700", marginBottom: 4 },
});
