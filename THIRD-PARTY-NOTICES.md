# Third-Party Notices — Agenda

O **Agenda** é software livre licenciado sob **GNU AGPL-3.0-or-later**, criado por **Diego Barreto** (<https://github.com/BarretoDiego>).

Este projeto utiliza os seguintes pacotes open source de terceiros:

| Pacote | Licença | Uso |
|---|---|---|
| React & React DOM | MIT | Interface Web PWA e Mobile |
| Vite & @vitejs/plugin-react | MIT | Empacotamento e desenvolvimento Web PWA |
| TypeScript | Apache-2.0 | Tipagem estática em server, web e mobile |
| tsx | MIT | Execução TypeScript em desenvolvimento e testes |
| lucide-react | ISC | Ícones da interface Web |
| qrcode | MIT | Geração local de QR Codes do Pareamento v2 |
| jsQR | Apache-2.0 | Leitura de QR Codes a partir de imagens na PWA |
| react-native-url-polyfill | MIT | URLs padronizadas no cliente Hermes |
| react-native-safe-area-context | MIT | Layout mobile em telas com recortes |
| OkHttp | Apache-2.0 | Transporte HTTPS no Android |
| expo-camera, expo-crypto, expo-file-system, expo-sharing, expo-clipboard, expo-status-bar e expo-dev-client | MIT | QR, aleatoriedade de pareamento, arquivo de configuração, compartilhamento e interface nativa |
| Expo & React Native | MIT | Aplicativo móvel Android e iOS (`dev.barreto.agenda`) |
| expo-secure-store | MIT | Armazenamento seguro de tokens no Keychain / Android Keystore |
| Node.js (`node:sqlite`, `node:crypto`, `node:http`) | MIT | Runtime do servidor, SQLite WAL e criptografia |

Os textos completos das licenças das dependências instaladas encontram-se em seus respectivos pacotes em `node_modules/`.


Dependências do Hub Go:

| Pacote | Licença | Uso |
|---|---|---|
| [modernc.org/sqlite](https://pkg.go.dev/modernc.org/sqlite) | BSD-3-Clause | Driver SQLite Go sem CGO |
| [rrule-go](https://github.com/teambition/rrule-go) | MIT | Expansão de recorrências iCalendar |
| [Go QR Code](https://github.com/skip2/go-qrcode) | MIT | Geração do QR de pareamento |
| [godotenv](https://github.com/joho/godotenv) | MIT | Leitura de `.env` |
| [Google UUID](https://github.com/google/uuid) | BSD-3-Clause | IDs de recursos e perfis |
| [golang.org/x/text](https://pkg.go.dev/golang.org/x/text) | BSD-3-Clause | Normalização Unicode |
