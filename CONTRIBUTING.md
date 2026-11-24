# Contribuindo para o Agenda

Obrigado por contribuir com o **Agenda**, parte da **Barreto Personal Suite**!

## Licença

Todas as contribuições são licenciadas sob **GNU AGPL-3.0-or-later** (consulte [`LICENSE`](LICENSE)). Ao abrir um Pull Request, você concorda que sua contribuição será distribuída sob os mesmos termos, mantendo atribuição ao projeto original (**Diego Barreto**).

## Requisitos de Desenvolvimento

- **Node.js 22.13+** (necessário para suporte nativo a `node:sqlite`)
- **npm 10+**

## Rodando Localmente

```bash
npm ci
npm --prefix mobile ci
npm run dev:server   # API + CalDAV/CardDAV em http://127.0.0.1:4550
npm run dev:web      # Web PWA em http://127.0.0.1:5173
```

## Validação Obrigatória Antes de Abrir PR

```bash
npm run typecheck
npm run build
npm test
npm run lint:hygiene
npm --prefix mobile run build
```

## Diretrizes da Suite

1. **Zero dados pessoais hardcoded**: nunca inclua URLs de tailnets reais (`*.tail*.ts.net`), tokens, senhas ou e-mails pessoais no repositório.
2. **Protocolo de Pareamento v2**: mantenha compatibilidade estrita com o vetor de teste `625877` e nunca coloque segredos persistentes no QR Code.
3. **Compatibilidade CalDAV / CardDAV**: preserve conformidade RFC 5545 (iCalendar), RFC 6350 (vCard 4.0), RFC 4791 (CalDAV) e RFC 6352 (CardDAV) para clientes Apple Calendar/Contacts e DAVx⁵.
4. **UX limpa**: mantenha o fluxo principal simples (QR Code / assistente em 1 passo) e opções técnicas sob a seção recolhida **Avançado**.
