import React, { useEffect, useMemo, useState } from 'react';
import { Icon } from './icons';
import {
  computeLiveRunMetrics,
  computeLiveRunSummary,
  deriveLiveActivity,
  parseUnifiedDiffLines,
  RUNNING_JOB_STATES,
  type LiveCheckpointEntry,
  type LivePlanItem,
  type LiveRunProjection,
  type LiveSubagentCard
} from './live-agent-events';

function formatMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return 'N/D';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function formatNum(value: number | null, suffix = ''): string {
  if (value === null || !Number.isFinite(value)) return 'N/D';
  return `${value.toLocaleString('pt-BR')}${suffix}`;
}

function planStatusGlyph(status: LivePlanItem['status']): string {
  if (status === 'completed') return '✓';
  if (status === 'running') return '◌';
  if (status === 'blocked') return '⏸';
  if (status === 'failed') return '!';
  if (status === 'skipped') return '–';
  return '○';
}

function planStatusLabel(item: LivePlanItem): string {
  if (item.status === 'completed') {
    return item.evidenceVerified ? 'Verificado' : item.declaredOnly ? 'Declarado' : 'Concluído';
  }
  if (item.status === 'running') return 'Em andamento';
  if (item.status === 'blocked') return 'Bloqueado';
  if (item.status === 'failed') return 'Falhou';
  if (item.status === 'skipped') return 'Ignorado';
  return 'Pendente';
}

function roleLabel(role: string): string {
  if (role === 'investigator') return 'Investigador';
  if (role === 'executor') return 'Executor';
  if (role === 'reviewer') return 'Revisor';
  return role;
}

export function LiveActivityBarV09({ run }: { run: LiveRunProjection }) {
  const activity = useMemo(() => deriveLiveActivity(run), [run]);
  const [showFactual, setShowFactual] = useState(false);
  const isActive = RUNNING_JOB_STATES.has(run.state) || run.state === 'waiting_approval' || run.state === 'paused';

  if (!isActive && activity.factualSummary.length === 0) return null;

  return (
    <div className={'v09-activity-bar phase-' + activity.phase} data-live-activity-phase={activity.phase}>
      <div className="v09-activity-main">
        {isActive && <span className="v09-live-dot" aria-hidden="true" />}
        <strong className="v09-activity-label">{activity.label}</strong>
        {activity.detail && <span className="v09-activity-detail">{activity.detail}</span>}
        {activity.elapsedMs !== null && <span className="v09-activity-time">{formatMs(activity.elapsedMs)}</span>}
        {activity.factualSummary.length > 0 && (
          <button
            type="button"
            className="v09-mini-btn"
            aria-expanded={showFactual}
            onClick={() => setShowFactual(v => !v)}
          >
            {showFactual ? 'Ocultar resumo' : 'Resumo factual'}
          </button>
        )}
      </div>
      {showFactual && activity.factualSummary.length > 0 && (
        <ul className="v09-factual-list">
          {activity.factualSummary.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function LiveThinkingTimePanelV09({
  run,
  visible,
  onToggleVisible
}: {
  run: LiveRunProjection;
  visible: boolean;
  onToggleVisible?: () => void;
}) {
  const isLive = RUNNING_JOB_STATES.has(run.state);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!isLive || !visible) return;
    const timer = window.setInterval(() => setTick(t => t + 1), 250);
    return () => window.clearInterval(timer);
  }, [isLive, visible]);

  const activity = useMemo(() => deriveLiveActivity(run, Date.now()), [run, tick]);
  const metrics = useMemo(() => computeLiveRunMetrics(run), [run]);

  const liveWaitingThinking = isLive && activity.phase === 'consulting_model' && activity.elapsedMs !== null;
  const displayMs = liveWaitingThinking ? activity.elapsedMs : metrics.thinkingDurationMs;
  const sourceHint = liveWaitingThinking
    ? 'aguardando resposta do modelo'
    : metrics.thinkingSource === 'reasoning_stream'
    ? 'reasoning observado'
    : metrics.thinkingSource === 'ttft_wait'
    ? 'espera até 1º token'
    : null;

  if (!visible) {
    return (
      <div className="v09-thinking-bar is-hidden" data-live-thinking-panel="hidden">
        <button
          type="button"
          className="v09-mini-btn"
          aria-expanded={false}
          data-live-thinking-toggle="1"
          onClick={onToggleVisible}
        >
          <Icon name="brain" size={12} />
          <span>Ver tempo de thinking</span>
        </button>
      </div>
    );
  }

  return (
    <div className="v09-thinking-bar" data-live-thinking-panel="visible">
      <div className="v09-thinking-info">
        <Icon name="brain" size={13} />
        <span className="v09-thinking-title">Tempo de thinking:</span>
        <strong className="v09-thinking-value" data-live-thinking-value="1">
          {formatMs(displayMs)}
        </strong>
        {metrics.effort && <span className="v09-pill-tag">esforço: {metrics.effort}</span>}
        {metrics.reasoningTokens !== null && (
          <span className="v09-tool-meta">
            {formatNum(metrics.reasoningTokens)} tokens de reasoning
          </span>
        )}
        {sourceHint && <span className="v09-tool-meta">· {sourceHint}</span>}
      </div>
      {onToggleVisible && (
        <button
          type="button"
          className="v09-mini-btn"
          aria-expanded={true}
          data-live-thinking-toggle="1"
          onClick={onToggleVisible}
        >
          Ocultar thinking
        </button>
      )}
    </div>
  );
}

export function LivePlanChecklistV09({ run }: { run: LiveRunProjection }) {
  const [collapsed, setCollapsed] = useState(false);
  if (!run.planItems.length) return null;

  const doneCount = run.planItems.filter(i => i.status === 'completed').length;

  return (
    <div className="v09-plan-card" data-live-plan="1">
      <button
        type="button"
        className="v09-section-head"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(v => !v)}
      >
        <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={13} />
        <strong>Plano de execução</strong>
        {run.planGoalId && <span className="v09-pill-tag">/goal · {run.planGoalId}</span>}
        <span className="v09-tool-meta">
          {doneCount}/{run.planItems.length} concluído(s)
        </span>
      </button>
      {!collapsed && (
        <div className="v09-plan-body">
          {run.planObjective && <p className="v09-plan-objective">{run.planObjective}</p>}
          <ul className="v09-plan-list">
            {run.planItems.map(item => (
              <li key={item.id} className={'v09-plan-item status-' + item.status} data-plan-item-id={item.id}>
                <span className={'v09-plan-glyph status-' + item.status} aria-hidden="true">
                  {planStatusGlyph(item.status)}
                </span>
                <code className="v09-plan-id">{item.id}</code>
                <div className="v09-plan-info">
                  <span>{item.description}</span>
                  {(item.evidence || item.dependencies.length > 0) && (
                    <small>
                      {item.dependencies.length > 0 ? `Depende de: ${item.dependencies.join(', ')}` : ''}
                      {item.dependencies.length > 0 && item.evidence ? ' · ' : ''}
                      {item.evidence ? `Evidência: ${item.evidence}` : ''}
                    </small>
                  )}
                </div>
                <span
                  className={
                    'v09-plan-badge status-' +
                    item.status +
                    (item.declaredOnly ? ' declared-only' : item.evidenceVerified ? ' verified' : '')
                  }
                >
                  {planStatusLabel(item)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function SubagentCardItem({ card }: { card: LiveSubagentCard }) {
  const [open, setOpen] = useState(card.status === 'running' || card.status === 'failed' || card.status === 'blocked');
  return (
    <div className={'v09-subagent-card status-' + card.status} data-live-subagent={card.subRunId} data-subagent-role={card.role}>
      <button type="button" className="v09-tool-head" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span className={'v09-tool-state ' + card.status} aria-hidden="true">
          {card.status === 'completed' ? '✓' : card.status === 'running' ? '◌' : card.status === 'blocked' ? '⏸' : '!'}
        </span>
        <span className="v09-tool-action">{roleLabel(card.role)}</span>
        {card.model && <span className="v09-pill-tag" title="Modelo real utilizado pelo subagente">modelo: {card.model}</span>}
        {card.resource && <span className="v09-tool-target">{card.resource}</span>}
        <span className="v09-tool-meta">
          {card.toolCallsCount > 0 ? `${card.toolCallsCount} tool(s) · ` : ''}
          {card.durationMs !== null ? formatMs(card.durationMs) : card.status}
        </span>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
      </button>
      {open && (
        <div className="v09-tool-body">
          <div className="v09-meta-strip">
            <span>run: {card.subRunId}</span>
            <span>pai: {card.parentRunId.slice(0, 12)}</span>
            {card.stopReason && <span>motivo: {card.stopReason}</span>}
          </div>
          {card.evidence && <pre className="v09-tool-output">{card.evidence}</pre>}
        </div>
      )}
    </div>
  );
}

export function LiveIntelligencePanelV09({ run }: { run: LiveRunProjection }) {
  const subagents = run.subagentOrder.map(id => run.subagents[id]).filter((s): s is LiveSubagentCard => Boolean(s));
  const hasMemory = Boolean(run.memorySummary && run.memorySummary.count > 0);
  const hasSkills = run.skills.length > 0;

  if (subagents.length === 0 && !hasMemory && !hasSkills) return null;

  return (
    <div className="v09-intel-panel" data-live-intelligence="1">
      {(hasMemory || hasSkills) && (
        <div className="v09-intel-strip">
          {hasMemory && run.memorySummary && (
            <span className="v09-intel-chip" data-live-memory="1" title={`Camadas: ${run.memorySummary.layers.join(', ')}`}>
              Memória: <strong>{run.memorySummary.count}</strong> ({run.memorySummary.provenance.join(', ') || 'contexto'})
            </span>
          )}
          {run.skills.map((sk, idx) => (
            <span key={`${sk.id}-${sk.action}-${idx}`} className="v09-intel-chip" data-live-skill={sk.id}>
              Skill: <strong>{sk.id}</strong>
              {sk.reference ? ` · ${sk.reference}` : sk.provenance ? ` · ${sk.provenance}` : ''}
            </span>
          ))}
        </div>
      )}

      {subagents.length > 0 && (
        <div className="v09-subagents-group" data-live-subagents-count={subagents.length}>
          <div className="v09-subagents-title">Subagentes ({subagents.length})</div>
          {subagents.map(card => (
            <SubagentCardItem key={card.subRunId} card={card} />
          ))}
        </div>
      )}
    </div>
  );
}

export function LiveGuidanceBarV09({
  run,
  onGuideRun
}: {
  run: LiveRunProjection;
  onGuideRun?: (runId: string, text: string) => Promise<void> | void;
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const canGuide = Boolean(onGuideRun && (RUNNING_JOB_STATES.has(run.state) || run.state === 'paused'));

  if (!canGuide && run.guidance.length === 0) return null;

  async function submitGuidance(e: React.FormEvent) {
    e.preventDefault();
    const clean = text.trim();
    if (!clean || !onGuideRun || sending) return;
    setSending(true);
    try {
      await onGuideRun(run.runId, clean);
      setText('');
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="v09-guidance-box" data-live-guidance="1">
      {run.guidance.length > 0 && (
        <div className="v09-guidance-list">
          {run.guidance.map(g => (
            <div key={g.seq} className={'v09-guidance-item status-' + g.status}>
              <span className="v09-pill-tag">{g.status === 'applied' ? 'Orientação aplicada' : 'Orientação na fila'}</span>
              <span>{g.preview}</span>
            </div>
          ))}
        </div>
      )}
      {canGuide && (
        <form className="v09-guidance-form" onSubmit={e => void submitGuidance(e)}>
          <input
            aria-label="Orientar execução na próxima fronteira segura"
            placeholder={
              run.state === 'paused'
                ? 'Enviar orientação e retomar execução…'
                : 'Enfileirar orientação para o próximo passo sem cancelar…'
            }
            value={text}
            disabled={sending}
            onChange={e => setText(e.target.value)}
          />
          <button type="submit" className="v09-mini-btn" disabled={sending || !text.trim()}>
            {sending ? 'Enviando…' : run.state === 'paused' ? 'Retomar' : 'Enfileirar'}
          </button>
        </form>
      )}
    </div>
  );
}

function CheckpointRow({ cp }: { cp: LiveCheckpointEntry }) {
  const [open, setOpen] = useState(false);
  const diffLines = useMemo(() => (cp.diff ? parseUnifiedDiffLines(cp.diff, 80).lines : []), [cp.diff]);
  return (
    <div className="v09-cp-row" data-live-checkpoint={cp.id}>
      <div className="v09-cp-head">
        <span className="v09-pill-tag">{cp.kind === 'file_edit' ? 'Arquivo' : cp.kind === 'test' ? 'Verificação' : 'Objetivo'}</span>
        <span className="v09-cp-label">{cp.label}</span>
        {cp.sha256 && <code title={cp.sha256}>sha256:{cp.sha256.slice(0, 10)}</code>}
        {cp.diff && (
          <button type="button" className="v09-mini-btn" onClick={() => setOpen(v => !v)}>
            {open ? 'Ocultar diff' : 'Inspecionar diff'}
          </button>
        )}
      </div>
      {open && diffLines.length > 0 && (
        <div className="v09-diff-lines">
          {diffLines.map((line, i) => (
            <div key={i} className={'v09-diff-line kind-' + line.kind}>
              <span className="v09-ln">{line.oldLine ?? ''}</span>
              <span className="v09-ln">{line.newLine ?? ''}</span>
              <span className="v09-diff-sign">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}</span>
              <code className="v09-diff-code">{line.text}</code>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function LiveCheckpointsV09({ run }: { run: LiveRunProjection }) {
  const [open, setOpen] = useState(false);
  if (run.checkpoints.length === 0) return null;

  return (
    <div className="v09-checkpoints-card" data-live-checkpoints-count={run.checkpoints.length}>
      <button type="button" className="v09-section-head" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
        <strong>Checkpoints verificáveis ({run.checkpoints.length})</strong>
        <span className="v09-tool-meta">somente inspeção · sem rollback automático</span>
      </button>
      {open && (
        <div className="v09-cp-list">
          {run.checkpoints.map(cp => (
            <CheckpointRow key={cp.id} cp={cp} />
          ))}
        </div>
      )}
    </div>
  );
}

export function LiveFinalSummaryV09({ run }: { run: LiveRunProjection }) {
  const summary = useMemo(() => computeLiveRunSummary(run), [run]);
  if (RUNNING_JOB_STATES.has(run.state)) return null;

  const hasContent =
    summary.uniqueFilesRead.length > 0 ||
    summary.uniqueFilesChanged.length > 0 ||
    summary.testsPassed > 0 ||
    summary.testsFailed > 0 ||
    summary.capturesCount > 0 ||
    summary.subagentsCount > 0 ||
    summary.blockers.length > 0 ||
    summary.metrics.totalDurationMs !== null ||
    summary.metrics.outputTokens !== null;

  if (!hasContent) return null;

  const heading = summary.declaredSuccessAllowed
    ? 'Resumo da execução'
    : summary.status === 'failed'
    ? 'Execução encerrada com falha'
    : summary.status === 'cancelled'
    ? 'Execução cancelada'
    : summary.status === 'completed'
    ? 'Execução encerrada com pendências'
    : 'Execução bloqueada / pendente';

  return (
    <div
      className={'v09-summary-card status-' + summary.status}
      data-live-summary="1"
      data-live-summary-success={summary.declaredSuccessAllowed ? '1' : '0'}
    >
      <div className="v09-summary-head">
        <strong>{heading}</strong>
        <span className="v09-summary-counts">
          {summary.uniqueFilesRead.length > 0 && <span>{summary.uniqueFilesRead.length} lido(s)</span>}
          {summary.uniqueFilesChanged.length > 0 && <span>{summary.uniqueFilesChanged.length} alterado(s)</span>}
          {summary.confirmedDiffsCount > 0 && <span>{summary.confirmedDiffsCount} diff(s)</span>}
          {(summary.testsPassed > 0 || summary.testsFailed > 0) && (
            <span>
              testes: {summary.testsPassed} ok / {summary.testsFailed} falha(s)
            </span>
          )}
          {summary.capturesCount > 0 && <span>{summary.capturesCount} captura(s)</span>}
          {summary.subagentsCount > 0 && <span>{summary.subagentsCount} subagente(s)</span>}
        </span>
      </div>

      <div className="v09-metrics-row" data-live-metrics="1">
        <span>Total: <strong>{formatMs(summary.metrics.totalDurationMs)}</strong></span>
        <span>Thinking: <strong>{formatMs(summary.metrics.thinkingDurationMs)}</strong></span>
        <span>Ferramentas: <strong>{formatMs(summary.metrics.toolDurationMs)}</strong></span>
        <span>TTFT: <strong>{formatMs(summary.metrics.ttftMs)}</strong></span>
        <span>Tokens in/out: <strong>{formatNum(summary.metrics.inputTokens)} / {formatNum(summary.metrics.outputTokens)}</strong></span>
        <span>Cache: <strong>{formatNum(summary.metrics.cacheTokens)}</strong></span>
        <span>Taxa: <strong>{summary.metrics.tokensPerSec !== null ? `${summary.metrics.tokensPerSec} tok/s` : 'N/D'}</strong></span>
      </div>

      {summary.blockers.length > 0 && (
        <ul className="v09-blocker-list">
          {summary.blockers.map((b, i) => (
            <li key={i}>{b}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
