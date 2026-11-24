# Agenda em funcionamento

Capturas da PWA de produção no commit `5d1ca9cd11ba369a0cd9bc8b443193cd93c7bd24`. A interface rodou no T3 Code em uma aba anônima, com janela de 1440 × 960 e fuso `America/Sao_Paulo`. O hub usou um SQLite temporário em loopback, com eventos e contatos fictícios. A edição de Clara Exemplo retornou HTTP 200 no `PATCH` antes da última captura.

## Reprodução

Na raiz do repositório, com Node.js 22.13 ou posterior:

```bash
npm ci
npm run build
AGENDA_FIXTURE_DATE=2026-11-24 node docs/screenshots/serve-fixtures.mjs
```

1. Abra a URL local impressa no terminal em uma aba anônima e clique em **Usar Servidor Local**.
2. Em **Calendário**, use as setas na visão **Mês** para chegar a novembro de 2026. Passe para **Dia** e use as setas até a data exibida ser 24 de novembro. A partir daí, alterne entre **Mês**, **Semana**, **Dia** e **Pauta**. Na semana, abra **Planejamento semanal da equipe** para ver a recorrência.
3. Em **Contatos**, abra **Clara Exemplo**, adicione `Revisados` ao campo **Grupos** e clique em **Salvar Contato**. O novo grupo aparece no cartão e entre os filtros.
4. Encerre o hub com Ctrl+C. O script apaga o diretório temporário ao encerrar dessa forma.

Para rodar o mesmo fluxo com a data de hoje, omita `AGENDA_FIXTURE_DATE`. O Portal pode ler [manifest.json](manifest.json) e as imagens em `apps/agenda/docs/screenshots/` a partir da raiz da Suite.

## Calendário mensal

![Grade de novembro com eventos em três calendários coloridos e aniversário em rosa no dia 24](calendario-mes.png)

A visão Mês reúne os calendários Pessoal, Estudos e Trabalho. O aniversário foi criado automaticamente a partir de um contato de teste.

## Calendário semanal

![Sete colunas de 22 a 28 de novembro com blocos de eventos e horários](calendario-semana.png)

Ao selecionar Semana, o Agenda reorganiza os mesmos eventos por dia e distingue compromissos com horário de eventos de dia inteiro.

## Calendário diário

![Três eventos no dia 24 de novembro, incluindo um aniversário de dia inteiro e uma reunião recorrente](calendario-dia.png)

A visão Dia mostra a programação de 24 de novembro com horários, nomes de calendários e os eventos recorrentes.

## Pauta

![Lista cronológica de eventos com cores por calendário e aniversário de dia inteiro em 24 de novembro](calendario-pauta.png)

A Pauta ordena os eventos por data. O aniversário de dia inteiro aparece em 24 de novembro, a mesma data da grade mensal.

## Detalhes de evento recorrente

![Detalhes da reunião Planejamento semanal da equipe sobre a semana do calendário](calendario-evento-recorrente.png)

Ao abrir a reunião na semana, o Agenda exibe o horário, a Sala Aurora, a regra da série de seis reuniões e a ação de baixar o convite .ics.

## Contatos e grupos

![Cinco contatos fictícios com e-mails example.org, grupos e um aniversário que aparece no calendário](contatos-grupos.png)

A lista carrega os contatos da base temporária e exibe os grupos disponíveis para filtrar.

## Edição de contato

![O cartão de Clara Exemplo mostra o grupo Revisados, também disponível entre os filtros](contatos-edicao-salva.png)

Depois de editar Clara Exemplo e salvar, o Agenda recarrega a lista pela API e exibe o grupo Revisados no contato e nos filtros.

## Capturas pendentes

- Onboarding e aprovação por QR do Pareamento v2. A sessão de captura usou o bootstrap local para evitar registrar códigos ativos.
- Compartilhamento de calendários entre perfis e feed com um Caderno conectado. A base visual continha apenas o perfil local e seus dados de demonstração.
- Fluxos de importação de arquivos e de download de convite `.ics`. A galeria registra os controles visíveis e o detalhe de um evento recorrente.
- App mobile em iOS e Android, instalação do perfil Apple e configuração do DAVx⁵. A sessão foi realizada na Web e usou somente a base temporária.
