# Kutter Harness — arquitetura de fundação (M01)

Baseline: `../docs/PLANO-MESTRE-KUTTER-HARNESS-V01.md` da raiz Kutter-V04.
Versão dos contratos/schema/SQLite: **1**. Runtime: Node.js 24, TypeScript
5.9.3, npm workspaces; código autoral MIT.

## Fronteiras

UI (M02/M03) -> IPC confiável (M02/M06) -> supervisor/runtime (M01/M04) ->
policy (M06) -> orchestrator (M12) -> engine/delegate/MCP/browser (M04/M09/M10)
-> event store (M01) -> critic (M14) -> memory curator (M16/M17).

**Só as partes M01 estão implementadas.** Os pacotes policy/orchestrator/critic
têm regras puras testadas, não capacidade operacional de autorizar shell, disparar
workers, atribuir recursos, realizar revisão por LLM ou concluir missões reais.

- Contratos: `packages/contracts/src/index.ts` — Envelope versionado;
  Mission, Job, Evidence, Review, Approval, ModelRoute, MemoryEntry e
  interfaces EngineAdapter/ModelCatalogPort com capacidades declaradas.
- Config: `packages/config` — esquema fechado; IPC privado e autenticado,
  OpenCode não iniciado, Noni local não conectado, shell proibido por padrão,
  inferência paga desativada, telemetry externa desligada.
- Persistência: `packages/event-store` — SQLite do Node 24, transações
  BEGIN IMMEDIATE/COMMIT/ROLLBACK, WAL e synchronous FULL. Tabela events com
  índices por workspace, correlação e missão; UNIQUE idempotency_key;
  PRAGMA user_version = 1; SQL parametrizado. FTS5 existe, **vazio**
  até autorizar memória no futuro. No auto replay após reinício.
- Runtime: `packages/runtime` — valida config e abre arquivo de estado em
  diretório de usuário, sem servidor/serviço/side effects externos.

## Estado e evolução

Schema / migration versão 1. Migração para DB criado por versão superior é
rejeitada. Antes de migrations futuras: backup transacional fora do Git e
teste de rollback; não introduzir downgrade silencioso.
Eventos são append-only. Idempotência repete o mesmo evento ou rejeita
colisão com conteúdo diferente. Transação de lote é inteiramente revertida
quando um evento falha. Jobs precisam de state machine operacional e
recuperação idempotente em M12/M19.

## Módulos previstos e gates

M02 app Tauri + React/Vite (nenhuma instalação de Rust nesta fase).
M04 EngineAdapter OpenCode, SDK/API V2 homologados localmente;
M05 Noni catálogo/stream e seleção após homologação (sem consumo agora);
M06 autorização de ações, realpath/junctions, subprocessos;
M08 importador dry-run e inventário global sanitizado;
M12 DAG/dispatcher durável;
M14 crítica independente real;
M16 memória curada FTS5.
A semelhança de interfaces não representa integração em funcionamento.
