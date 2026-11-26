# Almanaque Hub em Go

O binário processa os fluxos
CalDAV e CardDAV de descoberta, autenticação e escopo, listagem, consulta
com recorrência, multiget, sync token, criação e edição de calendário,
PUT/GET/HEAD/DELETE de eventos e contatos com ETag, e os calendários virtuais
de aniversários e das tarefas guardadas do Caderno.

O SQLite abre o schema existente, incluindo registros anteriores à introdução
de `dav_name`. As escritas mantêm o conteúdo original dos recursos enviados
pelos clientes DAV e o índice usado pela API anterior.

```sh
npm ci
node --import tsx --test server-go/test/dav-parity.mjs
```

Para executar com uma cópia dos dados existentes, rode em `server-go/` com
Go 1.25 ou posterior:

```sh
AGENDA_DATA_DIR=/caminho/para/copia-do-data AGENDA_PORT=0 go run ./cmd/agenda
```

O Hub também processa o manifesto, Pareamento v2 com QR, emissão e
revogação de senhas DAV por dispositivo e o perfil Apple `.mobileconfig`.

A API também inclui calendários, compartilhamentos, eventos, contatos,
importação e exportação ICS/VCF, convites, demonstração e sincronização com
o Caderno. O npm, o Docker e a unit systemd executam o binário Go. O servidor Node
permanece disponível na suíte de paridade para criar e conferir dados legados.

## Medição local

Mesmo SQLite com 80 eventos recorrentes, macOS ARM64, ApacheBench em loopback
com keep-alive, concorrência 10. Mediana de três repetições após aquecimento.

| Cenário | Hub Node compilado | Hub Go |
|---|---:|---:|
| RSS após o primeiro healthcheck | 63.104 KiB | 19.264 KiB |
| Saúde, 1.000 requisições por repetição | 26.411 req/s | 102.260 req/s |
| Download CalDAV autenticado, 1.000 por repetição | 1.849 req/s | 9.467 req/s |
| Expansão REST de 240 ocorrências, 300 por repetição | 898 req/s | 2.239 req/s |

Nenhuma requisição falhou. Os números representam a máquina e o conjunto
de dados do teste.
