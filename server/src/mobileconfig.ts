import { randomUUID } from "node:crypto";

export interface MobileConfigInput {
  serverName: string;
  baseUrl: string;
  username: string;
  password: string;
  accountDescription?: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Gera um perfil Apple `.mobileconfig` em 1 passo contendo as contas
 * CalDAV (Calendário) e CardDAV (Contatos) prontas para iOS e macOS.
 */
export function buildAppleMobileConfig(input: MobileConfigInput): string {
  const parsed = new URL(input.baseUrl);
  const useSSL = parsed.protocol === "https:";
  const port = parsed.port ? Number(parsed.port) : useSSL ? 443 : 80;
  const host = parsed.hostname;
  const principalUrl = `${parsed.origin}/dav/principals/${encodeURIComponent(input.username)}/`;
  const desc = input.accountDescription ?? `${input.serverName} (Agenda)`;

  const rootUuid = randomUUID().toUpperCase();
  const caldavUuid = randomUUID().toUpperCase();
  const carddavUuid = randomUUID().toUpperCase();

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>CalDAVAccountDescription</key>
      <string>${escapeXml(desc)} — Calendários</string>
      <key>CalDAVHostName</key>
      <string>${escapeXml(host)}</string>
      <key>CalDAVPort</key>
      <integer>${port}</integer>
      <key>CalDAVPrincipalURL</key>
      <string>${escapeXml(principalUrl)}</string>
      <key>CalDAVUseSSL</key>
      <${useSSL ? "true" : "false"}/>
      <key>CalDAVUsername</key>
      <string>${escapeXml(input.username)}</string>
      <key>CalDAVPassword</key>
      <string>${escapeXml(input.password)}</string>
      <key>PayloadDescription</key>
      <string>Sincronização CalDAV nativa com seu servidor privado Agenda.</string>
      <key>PayloadDisplayName</key>
      <string>${escapeXml(desc)} (CalDAV)</string>
      <key>PayloadIdentifier</key>
      <string>dev.barreto.agenda.caldav.${caldavUuid}</string>
      <key>PayloadType</key>
      <string>com.apple.caldav.account</string>
      <key>PayloadUUID</key>
      <string>${caldavUuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
    <dict>
      <key>CardDAVAccountDescription</key>
      <string>${escapeXml(desc)} — Contatos</string>
      <key>CardDAVHostName</key>
      <string>${escapeXml(host)}</string>
      <key>CardDAVPort</key>
      <integer>${port}</integer>
      <key>CardDAVPrincipalURL</key>
      <string>${escapeXml(principalUrl)}</string>
      <key>CardDAVUseSSL</key>
      <${useSSL ? "true" : "false"}/>
      <key>CardDAVUsername</key>
      <string>${escapeXml(input.username)}</string>
      <key>CardDAVPassword</key>
      <string>${escapeXml(input.password)}</string>
      <key>PayloadDescription</key>
      <string>Sincronização CardDAV nativa com seu servidor privado Agenda.</string>
      <key>PayloadDisplayName</key>
      <string>${escapeXml(desc)} (CardDAV)</string>
      <key>PayloadIdentifier</key>
      <string>dev.barreto.agenda.carddav.${carddavUuid}</string>
      <key>PayloadType</key>
      <string>com.apple.carddav.account</string>
      <key>PayloadUUID</key>
      <string>${carddavUuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Configura automaticamente Calendários (CalDAV) e Contatos (CardDAV) do servidor privado ${escapeXml(input.serverName)}.</string>
  <key>PayloadDisplayName</key>
  <string>${escapeXml(desc)}</string>
  <key>PayloadIdentifier</key>
  <string>dev.barreto.agenda.profile.${rootUuid}</string>
  <key>PayloadOrganization</key>
  <string>Agenda (Barreto Personal Suite)</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${rootUuid}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`;
}
