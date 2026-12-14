# Arquitetura do Kutter V07

O Kutter V07 é um harness web local (Local First) composto por quatro camadas:

1. **Servidor Web Local (`scripts/web-local.mjs`)**
   - Loopback exclusivo (`127.0.0.1`), autenticação por token de inicialização + cookie `HttpOnly` + header `x-kutter-session`.
   - Allowlist explícita de métodos RPC e validação rigorosa de raízes de workspace autorizadas.
   - Ponte JSON-line via `stdio` para o gateway local.
2. **Gateway e Domínios (`packages/gateway/src/` + `packages/*`)**
   - `server.mjs` + `engine.mjs`: sessões SQLite, política de ferramentas (`ToolPolicy`), streaming SSE com cancelamento e reconexão (`chat.active`).
   - `v07-handlers.mjs`: configuração central, uploads validados (`attachments.upload`), editor seguro com backup em `.kutter-quarantine` (`editor.read`/`editor.save`), pesquisa universal (`search.universal`) e análise de contexto (`context.analyze`).
   - `packages/config/src/store.mjs`: fonte única de verdade (`kutter.config.json`), histórico versionado, cofre de segredos isolado (`secrets.local.json`) e descoberta de serviços locais autorizados.
   - `packages/inspector`, `packages/memory`, `packages/evolution`, `packages/mcp`, `packages/plugins`, `packages/scheduler`, `packages/browser`, `packages/telemetry`.
3. **Interface Web (`apps/desktop/src/`)**
   - Layout preservado de 3 colunas com identidade vermelha: navegação lateral recolhível, área central e Inspector CLI recolhível.
   - Persistência completa (`persistence-v07.ts`) de sessão, rascunhos, painéis, larguras, filtros, abas abertas e rolagem inteligente.
   - Responsabilidade única por área: Projetos, Sessões, Agentes, Prompts, Skills, Memória, Evolution, Integrações, Automações, Configurações e Inspector.
4. **Dados locais do usuário (`<KUTTER_DATA_DIR>`)**
   - Totalmente separados do repositório público para garantir portabilidade e publicação Open Source sem vazamento de dados pessoais.
