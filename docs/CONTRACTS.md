# Contratos e critérios de evolução — v1

Fonte tipada: `packages/contracts/src/index.ts`. Alterações incompatíveis
exigem versão e teste de contrato, nunca mudança silenciosa.

## EventDraft -> EventRecord

Entrada: `type`, `origin`, `correlationId`, `scope.workspaceId`,
`payload` (JSON até 64 KiB). Opcionais: `projectId`, `missionId`,
`jobId`, `idempotencyKey`. Ao persistir, o servidor local acrescenta
`schemaVersion=1`, `sequence`, `id` UUID e `timestamp` UTC.
IDs e tipos seguem validação restritiva. Não registrar segredos,
solicitações brutas privadas nem raciocínio interno do modelo.
Proibição por nome de campo é defesa adicional, não redactor completo.

## Módulos ainda não conectados

- **EngineAdapter**: `capabilities`, `start`, `status`, `events`,
  `cancel`, `result`, `health`. Resume é capacidade declarada,
  não presumida. M04 deve verificar API, cancelamento e isolamento.
- **ModelCatalogPort**: `list`, `health`; nenhuma requisição ou
  fallback para modelo pago sem escolha/autorização. M05.
- **Policy**: negar prevalece; desconhecido pede aprovação.
  A composição atual **não** é autorização de tool dispatch. M06.
- **Orchestrator**: `canTransition`, `orderJobs`, `readyJobs`.
  Ciclos, dependências inexistentes e dependências entre missões são
  rejeitados. Dependência só libera job no estado `accepted`.
  Execução, locks, scheduler e reconciliação de jobs: M12/M19.
- **Critic**: `makeReviewPacket` só inclui critérios, referências, Job
  e evidência; não inclui autoavaliação. `reviewAcceptance` bloqueia
  critério obrigatório sem sucesso/evidência, referência de evidência
  ausente e revisão não marcada independente. A identidade do revisor
  e a independência real precisam de verificação confiável em M14.

Testes contratuais: `tests/foundation.test.mjs` e
`tests/event-store.test.mjs`. Nenhuma dessas verificações substitui
um benchmark end-to-end de agente autônomo.
