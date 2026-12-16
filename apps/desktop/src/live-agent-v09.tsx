import React, { useMemo, useState } from 'react';
import { Icon } from './icons';
import {
  RUNNING_JOB_STATES,
  findPairedBeforeAfterImages,
  getRunFinalText,
  groupConsecutiveReadBlocks,
  type LiveGroupedBlockItem,
  type LiveRunProjection,
  type LiveTimelineBlock,
  type LiveToolCallBlock
} from './live-agent-events';
import { LiveBeforeAfterComparison, LiveToolCardV09 } from './live-agent-tools-v09';
import {
  LiveActivityBarV09,
  LiveCheckpointsV09,
  LiveFinalSummaryV09,
  LiveGuidanceBarV09,
  LiveIntelligencePanelV09,
  LivePlanChecklistV09,
  LiveThinkingTimePanelV09
} from './live-agent-intelligence-v09';
import './live-agent-v09.css';

type Rpc = <T = any>(method: string, params?: Record<string, unknown>) => Promise<T>;

export type LiveSessionPrefs = {
  groupReads: boolean;
  expandAll: boolean;
  showThinking?: boolean;
};

export async function copyTextSafely(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

export function CopyActionButton({
  text,
  label = 'Copiar',
  copiedLabel = 'Copiado',
  title = 'Copiar texto',
  dataAttr
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  title?: string;
  dataAttr?: Record<string, string>;
}) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    const ok = await copyTextSafely(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  }

  return (
    <button
      type="button"
      className={'inspector-quiet-btn v09-copy-btn' + (copied ? ' is-copied' : '')}
      title={title}
      disabled={!text}
      onClick={() => void handleCopy()}
      {...(dataAttr || {})}
    >
      <Icon name={copied ? 'check' : 'copy'} size={12} />
      <span>{copied ? copiedLabel : label}</span>
    </button>
  );
}

function stateLabel(state: string): string {
  if (state === 'queued') return 'Na fila';
  if (state === 'running') return 'Em execução';
  if (state === 'waiting_tool') return 'Executando ferramenta';
  if (state === 'waiting_approval') return 'Aguardando aprovação';
  if (state === 'paused') return 'Pausado';
  if (state === 'completed') return 'Concluído';
  if (state === 'failed') return 'Falhou';
  if (state === 'cancelled') return 'Cancelado';
  if (state === 'interrupted') return 'Interrompido';
  return state;
}

function ReadGroupRow({
  blocks,
  forceExpanded,
  sessionId,
  rpc,
  decidingApprovalId,
  onDecideApproval,
  onOpenFile
}: {
  blocks: LiveToolCallBlock[];
  forceExpanded: boolean;
  sessionId: string | null;
  rpc?: Rpc;
  decidingApprovalId?: string | null;
  onDecideApproval?: (approvalId: string, approved: boolean) => void;
  onOpenFile?: (relativePath: string) => void;
}) {
  const [open, setOpen] = useState(forceExpanded);
  const isOpen = forceExpanded || open;
  const totalMs = blocks.reduce((acc, b) => acc + (b.durationMs ?? 0), 0);
  const previewTargets = blocks
    .map(b => b.relativePath || b.target || b.name)
    .filter(Boolean)
    .slice(0, 3)
    .join(', ');

  return (
    <div className="v09-read-group" data-live-read-group={blocks.length}>
      <button type="button" className="v09-tool-head" aria-expanded={isOpen} onClick={() => setOpen(v => !v)}>
        <span className="v09-tool-state completed" aria-hidden="true">✓</span>
        <span className="v09-tool-action">{blocks.length} leituras/pesquisas agrupadas</span>
        {previewTargets && (
          <span className="v09-tool-target" title={previewTargets}>
            {previewTargets}
          </span>
        )}
        <span className="v09-tool-meta">{totalMs > 0 ? `${totalMs} ms` : 'concluído'}</span>
        <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} size={13} />
      </button>
      {isOpen && (
        <div className="v09-read-group-items">
          {blocks.map(b => (
            <LiveToolCardV09
              key={b.id}
              block={b}
              sessionId={sessionId}
              rpc={rpc}
              forceExpanded={forceExpanded}
              decidingApprovalId={decidingApprovalId}
              onDecideApproval={onDecideApproval}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function LiveAgentRunView({
  run,
  assistantName,
  sessionId = null,
  rpc,
  transportMode = 'idle',
  compactCompleted = false,
  decidingApprovalId = null,
  livePrefs = { groupReads: true, expandAll: false, showThinking: true },
  onChangeLivePrefs,
  onDecideApproval,
  onGuideRun,
  onPauseRun,
  onCancelRun,
  onOpenFile,
  onInspect
}: {
  run: LiveRunProjection;
  assistantName: string;
  sessionId?: string | null;
  rpc?: Rpc;
  transportMode?: 'idle' | 'sse' | 'polling-fallback';
  compactCompleted?: boolean;
  decidingApprovalId?: string | null;
  livePrefs?: LiveSessionPrefs;
  onChangeLivePrefs?: (patch: Partial<LiveSessionPrefs>) => void;
  onDecideApproval?: (approvalId: string, approved: boolean) => void;
  onGuideRun?: (runId: string, text: string) => Promise<void> | void;
  onPauseRun?: (runId: string) => void;
  onCancelRun?: (runId: string) => void;
  onOpenFile?: (relativePath: string) => void;
  onInspect?: () => void;
}) {
  const isLive = RUNNING_JOB_STATES.has(run.state);
  const canControl = isLive || run.state === 'waiting_approval';
  const nonFinalBlocks = compactCompleted && !isLive ? run.blocks.slice(0, Math.max(0, run.blocks.length - 1)) : [];
  const finalBlock = compactCompleted && !isLive ? run.blocks.at(-1) : null;
  // A screenshot is a deliverable, not an internal step. Retain the latest one on replay.
  const latestCapture = nonFinalBlocks.slice().reverse().find(b =>
    b.kind === 'tool' && b.name === 'screenshot' && b.status === 'completed' && Boolean(b.imageMeta?.artifactId)
  );
  const hiddenCount = nonFinalBlocks.length - (latestCapture ? 1 : 0);
  const hasCollapsibleHistory = compactCompleted && !isLive && hiddenCount > 0 && finalBlock?.kind === 'text';
  const [expandedHistory, setExpandedHistory] = useState(false);

  const effectiveExpandedHistory = livePrefs.expandAll || expandedHistory;
  const visibleBlocks = hasCollapsibleHistory
    ? effectiveExpandedHistory
      ? run.blocks
      : latestCapture ? [latestCapture, finalBlock!] : [finalBlock!]
    : run.blocks;

  const groupedItems: LiveGroupedBlockItem[] = useMemo(
    () => groupConsecutiveReadBlocks(visibleBlocks, { groupReads: livePrefs.groupReads && !livePrefs.expandAll }),
    [visibleBlocks, livePrefs.groupReads, livePrefs.expandAll]
  );

  const pairedImages = useMemo(() => findPairedBeforeAfterImages(run.blocks), [run.blocks]);
  const toolCount = run.blocks.filter(b => b.kind === 'tool').length;
  const showThinking = livePrefs.showThinking !== false;
  const copyableOutput = useMemo(() => {
    const finalText = getRunFinalText(run);
    if (finalText) return finalText;
    const segments = run.blocks
      .filter((b): b is Extract<LiveTimelineBlock, { kind: 'text' }> => b.kind === 'text')
      .map(b => b.text.trim())
      .filter(Boolean);
    if (segments.length > 0) return segments.join('\n\n');
    return run.error || '';
  }, [run]);

  function renderBlock(block: LiveTimelineBlock) {
    if (block.kind === 'text') {
      return (
        <p
          key={block.id}
          className={'v09-text-segment' + (block.streaming ? ' is-streaming' : '')}
          data-live-segment-step={block.step}
        >
          {block.text}
        </p>
      );
    }
    if (block.kind === 'tool') {
      return (
        <LiveToolCardV09
          key={block.id}
          block={block}
          sessionId={sessionId}
          rpc={rpc}
          forceExpanded={livePrefs.expandAll}
          decidingApprovalId={decidingApprovalId}
          onDecideApproval={onDecideApproval}
          onOpenFile={onOpenFile}
        />
      );
    }
    return (
      <div key={block.id} className="v09-activity-pill" data-live-activity={block.category}>
        <span>{block.title}</span>
        {block.detail && <small>· {block.detail}</small>}
      </div>
    );
  }

  return (
    <article
      className="message assistant v09-live-message"
      data-live-run-id={run.runId}
      data-live-state={run.state}
    >
      <div className="message-avatar">K</div>
      <div className="message-body v09-live-run">
        <div className="v09-run-header">
          <strong>{assistantName}</strong>
          <span className={'v09-run-badge state-' + run.state}>
            {isLive && <span className="v09-live-dot" aria-hidden="true" />}
            {stateLabel(run.state)}
          </span>
          {run.model && <span>{run.model}</span>}
          {isLive && transportMode === 'polling-fallback' && <span>· fallback poll</span>}
          {toolCount > 0 && <span>· {toolCount} ferramenta(s)</span>}
          <span className="v09-run-controls">
            {toolCount > 1 && onChangeLivePrefs && (
              <button
                type="button"
                className={'v09-mini-btn' + (livePrefs.expandAll ? ' active' : '')}
                onClick={() => onChangeLivePrefs({ expandAll: !livePrefs.expandAll })}
              >
                {livePrefs.expandAll ? 'Recolher tudo' : 'Expandir tudo'}
              </button>
            )}
            {canControl && isLive && onPauseRun && (
              <button type="button" className="v09-mini-btn" onClick={() => onPauseRun(run.runId)}>
                Pausar
              </button>
            )}
            {canControl && onCancelRun && (
              <button type="button" className="v09-mini-btn danger" onClick={() => onCancelRun(run.runId)}>
                Cancelar
              </button>
            )}
          </span>
        </div>

        <LiveActivityBarV09 run={run} />
        <LiveThinkingTimePanelV09
          run={run}
          visible={showThinking}
          onToggleVisible={
            onChangeLivePrefs ? () => onChangeLivePrefs({ showThinking: !showThinking }) : undefined
          }
        />
        <LivePlanChecklistV09 run={run} />
        <LiveIntelligencePanelV09 run={run} />

        {hasCollapsibleHistory && (
          <button
            type="button"
            className="v09-history-toggle"
            aria-expanded={effectiveExpandedHistory}
            onClick={() => setExpandedHistory(v => !v)}
          >
            <Icon name={effectiveExpandedHistory ? 'chevron-down' : 'chevron-right'} size={13} />
            <span>
              {effectiveExpandedHistory
                ? 'Recolher etapas anteriores'
                : `Ver ${hiddenCount} etapa(s) da execução`}
            </span>
          </button>
        )}

        <div className="v09-timeline-blocks" aria-live={isLive ? 'polite' : 'off'}>
          {groupedItems.length > 0 ? (
            groupedItems.map(item =>
              item.kind === 'read_group' ? (
                <ReadGroupRow
                  key={item.id}
                  blocks={item.blocks}
                  forceExpanded={livePrefs.expandAll}
                  sessionId={sessionId}
                  rpc={rpc}
                  decidingApprovalId={decidingApprovalId}
                  onDecideApproval={onDecideApproval}
                  onOpenFile={onOpenFile}
                />
              ) : (
                renderBlock(item.block)
              )
            )
          ) : isLive ? (
            <p className="v09-waiting-placeholder thinking-pulse">Consultando a rota selecionada…</p>
          ) : null}

          {pairedImages && (!hasCollapsibleHistory || effectiveExpandedHistory) && (
            <LiveBeforeAfterComparison
              before={pairedImages.before}
              after={pairedImages.after}
              sessionId={sessionId}
              rpc={rpc}
            />
          )}
        </div>

        <LiveGuidanceBarV09 run={run} onGuideRun={onGuideRun} />
        <LiveCheckpointsV09 run={run} />
        <LiveFinalSummaryV09 run={run} />

        {run.error && (
          <p className="v09-run-error" role="alert">
            {run.error}
          </p>
        )}

        <div className="v09-msg-actions">
          {copyableOutput && (
            <CopyActionButton
              text={copyableOutput}
              label="Copiar output"
              copiedLabel="Output copiado"
              title="Copiar resposta do assistente"
              dataAttr={{ 'data-live-copy-output': '1' }}
            />
          )}
          {!isLive && onInspect && (
            <button
              type="button"
              className="inspector-quiet-btn"
              title="Inspecionar contexto e execução"
              onClick={onInspect}
            >
              Inspecionar execução
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
