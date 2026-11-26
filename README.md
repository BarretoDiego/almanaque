# Agenda — Calendário e Contatos Privados (CalDAV / CardDAV)

Alternativa privada, gratuita e open source (**GNU AGPL-3.0-or-later**) ao Google Calendar e Google Contacts, integrada à **Tailscale** e ao **Homelab**, parte da **Barreto Personal Suite**.

## Recursos Principais

- **Homelab Hub (`server-go/`, Go e SQLite WAL)**:
  - Escuta em `127.0.0.1:4550`, disponível na porta mesh `8550` via Tailscale Serve ou Caddy.
  - Descoberta da suite em `GET /healthz` e `GET /.well-known/suite-service.json`.
  - **Calendários RFC 5545 / iCalendar + CalDAV (RFC 4791)**: múltiplos calendários coloridos, dia inteiro e fuso horário, recorrências `RRULE` + `EXDATE`, lembretes `VALARM`, importação/exportação `.ics`, convites `.ics` (`METHOD:REQUEST`), e endpoints CalDAV (`/.well-known/caldav`, `OPTIONS`, `PROPFIND`, `PROPPATCH`, `REPORT` `calendar-query`/`calendar-multiget`/`sync-collection`, `MKCALENDAR`, `PUT`/`DELETE` com `ETag`/`If-Match`).
  - **Contatos vCard 4.0 (RFC 6350) + CardDAV (RFC 6352)**: telefones, e-mails, endereços, grupos, fotos, aniversários projetados automaticamente no calendário virtual **Aniversários**, importação/exportação `.vcf` e endpoints CardDAV (`/.well-known/carddav`).
  - **Compartilhamento & Integração com a Suite**: calendários compartilhados com família/amigos via Tailscale (somente leitura ou leitura+escrita) e feed virtual de tarefas com prazo vindo do **Caderno**.
  - **Pareamento v2 (Padrão Dita)**: QR Code sem segredos persistentes, código de verificação HMAC-SHA256 de 6 dígitos (validado pelo vetor `625877`), tokens individuais por aparelho gravados somente em hash SHA-256 (`devices.json` `0600`) e **senhas de app CalDAV/CardDAV individuais revogáveis por dispositivo**.
- **Web PWA (`web/`, React + Vite + TypeScript)** e **Mobile (`mobile/`, Expo / React Native, bundle `dev.barreto.agenda`)**:
  - Visões **Mês**, **Semana**, **Dia** e **Pauta**, gestão de **Contatos**, geração de perfil `.mobileconfig` para Apple iOS/macOS e senhas para **DAVx⁵** no Android, Pareamento v2 com **Avançado** recolhido e **Modo Demonstração (`DEMO_MODE`)**.

## Agenda em funcionamento

![Grade mensal com três calendários coloridos e um aniversário vindo dos contatos](docs/screenshots/calendario-mes.png)

A visão mensal reúne os calendários Pessoal, Estudos e Trabalho e projeta os aniversários registrados nos contatos.

![Lista de contatos após salvar o grupo Revisados no contato fictício Clara Exemplo](docs/screenshots/contatos-edicao-salva.png)

A lista recarrega após a edição e mostra o grupo atualizado no cartão e no filtro.

A [galeria de capturas](docs/screenshots/README.md) inclui as demais visões, o detalhe da recorrência e o roteiro de reprodução. O [manifesto de imagens](docs/screenshots/manifest.json) lista os arquivos, os textos alternativos e as legendas para o Portal.

## Desenvolvimento

Use Go 1.25+ para o Hub. A PWA e os testes de compatibilidade usam Node.js 22.13+ e npm 10+.

```bash
npm ci
npm --prefix mobile ci
npm run dev:server
npm run dev:web
```

A API escuta em `http://127.0.0.1:4550`. Depois de `npm run build`, execute `npm start` para servir o Hub e a PWA compilada. Abra a PWA de desenvolvimento em `http://localhost:5173` e escolha **Usar Servidor Local**. Para conhecer o app com dados fictícios, use **Modo Demonstração** na tela inicial. Os builds também aceitam `VITE_DEMO_MODE=1` (PWA) e `EXPO_PUBLIC_DEMO_MODE=1` (mobile). Para semear a base de demonstração do servidor, use `DEMO_MODE=1 npm run dev:server` com um diretório de dados separado.

## Armazenamento

`AGENDA_DATA_DIR` concentra `agenda.db` e `devices.json`. Em disco de dados dedicado, siga a convenção da suite (`docs/storage-layout.md` no workspace): `AGENDA_DATA_DIR=<SUITE_DATA_ROOT>/agenda` na execução nativa/systemd, ou `AGENDA_HOST_DATA_DIR=<SUITE_DATA_ROOT>/agenda` no Docker Compose (vazio mantém o volume nomeado). A unit systemd usa `ProtectSystem=strict`: inclua o novo diretório em `ReadWritePaths` com um drop-in (`systemctl edit agenda`).

## Homelab

Copie `.env.example` para `.env`. O Docker Compose publica a porta do hub apenas em `127.0.0.1:4550`. Como alternativa ao contêiner, o arquivo [agenda.service](deploy/systemd/agenda.service) executa `/opt/agenda/server-go/dist/agenda`, serve `/opt/agenda/web/dist` e lê a configuração em `/etc/agenda/agenda.env`. O Go abre o mesmo `agenda.db`, preserva credenciais e snapshots DAV. Pare a versão anterior e faça backup do volume antes de trocar o binário. Se o ambiente local usa `server/data/agenda.db` e a raiz ainda não contém um banco, o Hub mantém o diretório anterior como padrão.

### Modo Easy (Tailscale)

1. Entre na tailnet com o nó do Homelab, habilite o MagicDNS e os certificados HTTPS.
2. Execute `./deploy/tailscale-serve.sh --print-url` para obter a URL a partir do DNS informado por `tailscale status --json`. Defina esse valor como `AGENDA_PUBLIC_URL` no `.env`.
3. Inicie o hub com `docker compose up -d --build` ou systemd. Execute `./deploy/tailscale-serve.sh` no Homelab para publicar na tailnet na porta `8550`. Restrinja o acesso à porta pelo Tailscale Sharing e Grants.

### Modo Full Self-Hosted (Headscale + Caddy)

1. Conecte o Homelab e os aparelhos ao seu Headscale. Faça o MagicDNS ou o DNS da rede resolver o hostname escolhido para o IP mesh do Homelab.
2. Emita um certificado para esse hostname usando ACME DNS-01 com uma CA como Let's Encrypt, ou use uma cadeia já confiável pelos aparelhos. Configure `AGENDA_HEADSCALE_HOSTNAME`, `AGENDA_HEADSCALE_IP`, `AGENDA_TLS_CERT_FILE` e `AGENDA_TLS_KEY_FILE` no ambiente do Caddy. Use [Caddyfile.headscale.example](deploy/Caddyfile.headscale.example) para escutar só no IP mesh e encaminhar ao hub em loopback. O exemplo carrega PEMs e exige recarregar o Caddy após a renovação. Em uma instalação Caddy existente, incorpore o site respeitando a configuração global de redirecionamentos HTTP.
3. Defina `AGENDA_PUBLIC_URL=https://<hostname>:8550` no hub, inicie o hub e o Caddy, e autorize somente os dispositivos ou grupos necessários na política do Headscale.

Os dois modos usam a validação TLS padrão do sistema para hostnames HTTPS. Para anunciar uma rota LAN, mDNS ou IP privado/CGNAT, forneça `AGENDA_LAN_URL` e `AGENDA_LAN_CERT_FP` com o SHA-256 em hexadecimal do certificado folha (DER). Essa rota exige o build nativo do Agenda, que valida o fingerprint na conexão. A PWA seleciona uma rota HTTPS com hostname quando o convite oferece várias.

### Primeiro pareamento e clientes DAV

Com systemd, abra o Agenda via loopback no Homelab, selecione **Usar Servidor Local** e gere o QR na aba **CalDAV**. Escaneie o QR ou cole o link no cliente e compare os códigos de seis dígitos antes de aprovar.

Com Docker, faça o primeiro pareamento pelo loopback do contêiner:

```bash
docker compose exec agenda agenda pair start
# Cole o link retornado no cliente para iniciar o pedido.
docker compose exec agenda agenda pair pending
# Compare o código exibido nos dois lados antes de aprovar.
docker compose exec agenda agenda pair approve <request-id> owner
```

Após o primeiro pareamento, use a aba **CalDAV** com a sessão de dono para convidar outros aparelhos. Para compartilhar, aprove como **Amigo** e conceda acesso de leitura ou escrita ao calendário escolhido usando o nome da conta.

Na aba **CalDAV**, gere uma senha de app para o DAVx⁵ e cadastre a URL `/dav/`, o usuário e a senha. Para Apple, gere o perfil `.mobileconfig` e instale-o em Ajustes ou Ajustes do Sistema. Os clientes DAV usam a cadeia TLS confiável do sistema. O perfil contém uma senha individual. Guarde-o com cuidado e revogue a senha pelo Agenda se o perfil precisar ser substituído.

A integração opcional com Caderno usa `CADERNO_URL` e `CADERNO_TOKEN`. O dono pode atualizar o feed com `POST /v1/integrations/caderno/sync`.

## Validação local

```bash
npm run typecheck
npm run build
npm test
npx playwright install chromium
npm run test:web
npm run lint:hygiene
npm --prefix mobile run build
```

O build mobile acima exporta os bundles iOS e Android. Para testar câmera, transporte TLS nativo ou instalação do perfil em um aparelho, gere um build de desenvolvimento do Expo a partir de `mobile/`.

## Licença e Atribuição

Licenciado sob **GNU AGPL-3.0-or-later** — consulte [`LICENSE`](LICENSE), [`PRIVACY_POLICY.md`](PRIVACY_POLICY.md) e [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
Baseado em **Agenda** por **Diego Barreto** (<https://github.com/BarretoDiego>).
