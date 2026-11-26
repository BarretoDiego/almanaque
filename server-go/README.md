# Almanaque Hub em Go

Primeira etapa da migração do servidor. O binário já processa os fluxos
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

O candidato também processa o manifesto, Pareamento v2 com QR, emissão e
revogação de senhas DAV por dispositivo e o perfil Apple `.mobileconfig`.

A API também inclui calendários, compartilhamentos, eventos, contatos,
importação e exportação ICS/VCF, convites, demonstração e sincronização com
o Caderno. A instalação normal permanece em Node durante a verificação
integrada do candidato.
