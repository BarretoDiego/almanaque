# Política de Privacidade — Agenda

**Última atualização:** 2026-11-24

O **Agenda** é um aplicativo e servidor privado, gratuito e de código aberto (**GNU AGPL-3.0-or-later**), desenvolvido por **Diego Barreto**, projetado para sincronizar seus calendários, lembretes e contatos diretamente com o servidor pessoal (homelab ou computador) escolhido por você, seja via **Tailscale** ou rede local HTTPS.

## 1. Dados Coletados

- **Nenhum dado pessoal é enviado aos desenvolvedores.** O Agenda não possui telemetria, analytics, rastreadores, anúncios nem servidores centrais operados pelo autor.
- **Armazenamento no seu servidor:** eventos (iCalendar `.ics`), contatos (vCard `.vcf`), compartilhamentos e hashes SHA-256 de tokens de dispositivo ficam armazenados exclusivamente no banco SQLite do servidor sob seu controle.
- **Armazenamento local no dispositivo:** credenciais de pareamento (tokens exclusivos por aparelho), preferências de visualização e cache offline são guardados localmente usando o armazenamento seguro do sistema operacional (Apple Keychain / Android Keystore / armazenamento local do navegador).
- **Tráfego de rede:** toda comunicação (REST, CalDAV e CardDAV) ocorre diretamente entre o seu dispositivo e o endereço HTTPS configurado por você.
- **Modo Demonstração (`DEMO_MODE`):** quando ativado, exibe apenas dados fictícios gerados localmente para avaliação sem necessidade de rede ou servidor.

## 2. Permissões do Dispositivo

- **Câmera:** usada exclusivamente para ler o QR Code do Pareamento v2 ao conectar um novo servidor.
- **Calendário / Contatos / Notificações** *(opcionais)*: usadas apenas se você optar por importar/exportar arquivos `.ics`/`.vcf`, configurar perfis CalDAV/CardDAV no sistema ou receber lembretes locais.
- **Rede local / Segundo plano:** usadas para sincronizar eventos e contatos diretamente com o servidor escolhido por você.

## 3. Compartilhamento com Família e Amigos

Ao compartilhar uma agenda com familiares ou amigos pela sua tailnet, apenas o calendário explicitamente autorizado (com permissão somente leitura ou leitura e escrita) é acessível pelo convidado. Nenhuma agenda privada ou rota administrativa é exposta.

## 4. Contato e Código-Fonte

Código-fonte completo, auditoria e suporte: <https://github.com/BarretoDiego/agenda>
