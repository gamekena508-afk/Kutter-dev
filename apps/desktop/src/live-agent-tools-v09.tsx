import React, { useEffect, useMemo, useState } from 'react';
import { Icon } from './icons';
import {
  describeObservedToolFailure,
  parseUnifiedDiffLines,
  type LiveToolCallBlock
} from './live-agent-events';

type Rpc = <T = any>(method: string, params?: Record<string, unknown>) => Promise<T>;

export type ToolImagePayload = {
  artifactId: string | null;
  path?: string | null;
  name: string;
  kind: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  sha256: string;
  source: 'tool-artifact' | 'workspace';
  src: string;
};

const READ_TOOLS = new Set(['read_file', 'list_files', 'search_text', 'find_files', 'git_diff']);
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch']);
const PROCESS_TOOLS = new Set(['run_command', 'run_script', 'run_test', 'lint', 'typecheck', 'build', 'verify']);
const VISION_TOOLS = new Set(['screenshot', 'analyze_image']);

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toolGlyph(status: LiveToolCallBlock['status']): string {
  if (status === 'completed') return '✓';
  if (status === 'running') return '◌';
  if (status === 'waiting_approval') return '⏸';
  return '!';
}

function toolActionLabel(block: LiveToolCallBlock): string {
  if (block.status === 'denied' || block.status === 'failed') {
    const cause = describeObservedToolFailure(block.status, block.errorCode);
    if (cause) return cause;
  }
  if (block.name === 'read_file') {
    return block.status === 'running' ? 'Lendo arquivo' : block.status === 'completed' ? 'Leu arquivo' : 'Erro ao ler';
  }
  if (block.name === 'list_files') return block.status === 'running' ? 'Listando pasta' : 'Listou pasta';
  if (block.name === 'find_files') return block.status === 'running' ? 'Buscando arquivos' : 'Encontrou arquivos';
  if (block.name === 'search_text') return block.status === 'running' ? 'Pesquisando texto' : 'Pesquisa concluída';
  if (block.name === 'git_diff') return block.status === 'running' ? 'Verificando git diff' : 'Git diff';
  if (WRITE_TOOLS.has(block.name)) {
    if (block.writePhase === 'awaiting_approval') return 'Proposta aguardando aprovação';
    if (block.writePhase === 'confirmed') return block.created ? 'Arquivo criado' : 'Arquivo editado';
    if (block.writePhase === 'conflict') return 'Conflito de edição';
    if (block.writePhase === 'denied') return 'Edição negada';
    if (block.writePhase === 'cancelled') return 'Edição cancelada';
    if (block.writePhase === 'failed') return 'Falha na escrita';
    return 'Preparando alteração';
  }
  if (block.name === 'screenshot') {
    return block.status === 'running' ? 'Capturando imagem' : block.status === 'completed' ? 'Captura registrada' : 'Falha na captura';
  }
  if (block.name === 'analyze_image') {
    return block.status === 'running' ? 'Analisando imagem' : block.status === 'completed' ? 'Imagem analisada' : 'Falha na análise visual';
  }
  if (PROCESS_TOOLS.has(block.name)) {
    return block.status === 'running' ? 'Executando comando' : block.exitCode === 0 ? 'Comando concluído' : 'Comando falhou';
  }
  return block.name;
}

function approvalResolutionLabel(res: LiveToolCallBlock['approvalResolution']): string {
  if (res === 'approved') return 'Aprovado';
  if (res === 'denied') return 'Negado';
  if (res === 'expired') return 'Expirado';
  if (res === 'revoked') return 'Revogado por mudança de política';
  if (res === 'cancelled') return 'Cancelado';
  return 'Aguardando aprovação';
}

function DiffCodeView({
  diffText,
  label,
  canCopy = true
}: {
  diffText: string;
  label: string;
  canCopy?: boolean;
}) {
  const parsed = useMemo(() => parseUnifiedDiffLines(diffText, 240), [diffText]);
  const [copied, setCopied] = useState(false);

  if (!parsed.lines.length) return null;

  return (
    <div className="v09-diff-box" data-live-diff="1">
      <div className="v09-diff-bar">
        <span>{label}</span>
        <span className="v09-diff-counts">
          {parsed.addedLines > 0 && <em className="v09-diff-add-count">+{parsed.addedLines}</em>}
          {parsed.removedLines > 0 && <em className="v09-diff-del-count">-{parsed.removedLines}</em>}
        </span>
        {canCopy && (
          <button
            type="button"
            className="v09-mini-btn"
            onClick={() => {
              navigator.clipboard?.writeText(diffText).catch(() => {});
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? 'Copiado' : 'Copiar'}
          </button>
        )}
      </div>
      <div className="v09-diff-lines" role="region" aria-label={label}>
        {parsed.lines.map((line, idx) => (
          <div key={idx} className={'v09-diff-line kind-' + line.kind}>
            <span className="v09-ln">{line.oldLine ?? ''}</span>
            <span className="v09-ln">{line.newLine ?? ''}</span>
            <span className="v09-diff-sign">
              {line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : line.kind === 'context' ? ' ' : ''}
            </span>
            <code className="v09-diff-code">{line.text}</code>
          </div>
        ))}
      </div>
      {parsed.truncated && <small className="v09-trunc-note">Diff limitado às primeiras 240 linhas na timeline.</small>}
    </div>
  );
}

function ToolImageViewer({
  block,
  sessionId,
  rpc
}: {
  block: LiveToolCallBlock;
  sessionId: string | null;
  rpc?: Rpc;
}) {
  const [img, setImg] = useState<ToolImagePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [lightbox, setLightbox] = useState(false);

  const meta = block.imageMeta;
  const artifactId = meta?.artifactId || block.artifactRefs.find(r => r.artifactId)?.artifactId || null;
  const workspacePath = meta?.path || null;

  useEffect(() => {
    if (!sessionId || !rpc || (!artifactId && !workspacePath)) return;
    let cancelled = false;
    setLoading(true);
    setLoadErr('');
    rpc<ToolImagePayload>('artifacts.toolImage', {
      sessionId,
      ...(artifactId ? { artifactId } : { path: workspacePath })
    })
      .then(res => {
        if (!cancelled) setImg(res);
      })
      .catch(err => {
        if (!cancelled) setLoadErr(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, artifactId, workspacePath]);

  const roleBadge =
    meta?.role === 'analyzed'
      ? 'Imagem analisada'
      : meta?.role === 'attachment'
      ? 'Anexo do usuário'
      : 'Captura de ferramenta';

  return (
    <div className="v09-image-block" data-live-image-role={meta?.role || 'capture'}>
      <div className="v09-image-meta-row">
        <span className="v09-pill-tag">{roleBadge}</span>
        {meta?.mime && <span>{meta.mime}</span>}
        {meta?.width && meta?.height && (
          <span>
            {meta.width}×{meta.height}
          </span>
        )}
        {meta?.bytes != null && <span>{formatBytes(meta.bytes)}</span>}
        {meta?.sha256 && <code title={meta.sha256}>sha256:{meta.sha256.slice(0, 10)}</code>}
      </div>

      {loading && <small className="v09-trunc-note">Carregando imagem autorizada…</small>}
      {loadErr && <small className="v09-inline-err">Imagem indisponível: {loadErr}</small>}

      {img?.src && (
        <div className="v09-thumb-wrap">
          <button
            type="button"
            className="v09-thumb-btn"
            aria-label={'Ampliar imagem ' + img.name}
            onClick={() => setLightbox(true)}
          >
            <img src={img.src} alt={meta?.title || img.name} loading="lazy" />
          </button>
          <div className="v09-thumb-caption">
            <span>{meta?.title || img.name}</span>
            <button type="button" className="v09-mini-btn" onClick={() => setLightbox(true)}>
              Zoom
            </button>
          </div>
        </div>
      )}

      {block.visionAnalysis && (
        <div className="v09-vision-analysis" data-live-vision-analysis="1">
          <div className="v09-vision-head">
            <strong>Análise visual</strong>
            {block.visionAnalysis.model && <span>· {block.visionAnalysis.model}</span>}
            {block.visionAnalysis.providerModel && <span>· resposta: {block.visionAnalysis.providerModel}</span>}
          </div>
          <p>{block.visionAnalysis.text}</p>
        </div>
      )}

      {lightbox && img?.src && (
        <div
          className="v09-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={'Visualização ampliada: ' + img.name}
          onClick={() => setLightbox(false)}
        >
          <div className="v09-lightbox-inner" onClick={e => e.stopPropagation()}>
            <div className="v09-lightbox-head">
              <strong>{meta?.title || img.name}</strong>
              <span>
                {img.width && img.height ? `${img.width}×${img.height} · ` : ''}
                {img.mime} · sha256:{img.sha256.slice(0, 12)}
              </span>
              <button type="button" className="v09-mini-btn" onClick={() => setLightbox(false)}>
                Fechar
              </button>
            </div>
            <img src={img.src} alt={meta?.title || img.name} />
          </div>
        </div>
      )}
    </div>
  );
}

export function LiveBeforeAfterComparison({
  before,
  after,
  sessionId,
  rpc
}: {
  before: LiveToolCallBlock;
  after: LiveToolCallBlock;
  sessionId: string | null;
  rpc?: Rpc;
}) {
  const [mode, setMode] = useState<'side-by-side' | 'slider'>('side-by-side');
  const [split, setSplit] = useState(50);
  const [imgs, setImgs] = useState<{ before: ToolImagePayload | null; after: ToolImagePayload | null }>({
    before: null,
    after: null
  });

  const beforeId = before.imageMeta?.artifactId || null;
  const beforePath = before.imageMeta?.path || null;
  const afterId = after.imageMeta?.artifactId || null;
  const afterPath = after.imageMeta?.path || null;

  useEffect(() => {
    if (!sessionId || !rpc) return;
    let cancelled = false;
    Promise.all([
      beforeId || beforePath
        ? rpc<ToolImagePayload>('artifacts.toolImage', {
            sessionId,
            ...(beforeId ? { artifactId: beforeId } : { path: beforePath })
          }).catch(() => null)
        : Promise.resolve(null),
      afterId || afterPath
        ? rpc<ToolImagePayload>('artifacts.toolImage', {
            sessionId,
            ...(afterId ? { artifactId: afterId } : { path: afterPath })
          }).catch(() => null)
        : Promise.resolve(null)
    ]).then(([b, a]) => {
      if (!cancelled) setImgs({ before: b, after: a });
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, beforeId, beforePath, afterId, afterPath]);

  if (!imgs.before?.src || !imgs.after?.src) return null;

  return (
    <div className="v09-compare-card" data-live-before-after="1">
      <div className="v09-compare-head">
        <strong>Comparação visual (antes / depois)</strong>
        <div className="v09-compare-tabs">
          <button
            type="button"
            className={'v09-mini-btn' + (mode === 'side-by-side' ? ' active' : '')}
            onClick={() => setMode('side-by-side')}
          >
            Lado a lado
          </button>
          <button
            type="button"
            className={'v09-mini-btn' + (mode === 'slider' ? ' active' : '')}
            onClick={() => setMode('slider')}
          >
            Slider
          </button>
        </div>
      </div>

      {mode === 'side-by-side' ? (
        <div className="v09-compare-grid">
          <figure>
            <img src={imgs.before.src} alt="Antes" loading="lazy" />
            <figcaption>Antes · sha256:{imgs.before.sha256.slice(0, 8)}</figcaption>
          </figure>
          <figure>
            <img src={imgs.after.src} alt="Depois" loading="lazy" />
            <figcaption>Depois · sha256:{imgs.after.sha256.slice(0, 8)}</figcaption>
          </figure>
        </div>
      ) : (
        <div className="v09-compare-slider-wrap">
          <div className="v09-compare-stage">
            <img src={imgs.after.src} alt="Depois" className="v09-compare-base" />
            <div className="v09-compare-overlay" style={{ width: `${split}%` }}>
              <img src={imgs.before.src} alt="Antes" />
            </div>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            value={split}
            aria-label="Posição do divisor antes e depois"
            onChange={e => setSplit(Number(e.target.value))}
          />
        </div>
      )}
    </div>
  );
}

export function LiveToolCardV09({
  block,
  sessionId,
  rpc,
  forceExpanded = false,
  decidingApprovalId,
  onDecideApproval,
  onOpenFile
}: {
  block: LiveToolCallBlock;
  sessionId: string | null;
  rpc?: Rpc;
  forceExpanded?: boolean;
  decidingApprovalId?: string | null;
  onDecideApproval?: (approvalId: string, approved: boolean) => void;
  onOpenFile?: (relativePath: string) => void;
}) {
  const isWrite = WRITE_TOOLS.has(block.name);
  const isRead = READ_TOOLS.has(block.name);
  const isProcess = PROCESS_TOOLS.has(block.name) || Boolean(block.stdout || block.stderr || block.exitCode !== null);
  const isVision = VISION_TOOLS.has(block.name) || Boolean(block.imageMeta || block.visionAnalysis);
  const isMcp = Boolean(block.mcpServer || block.name.startsWith('mcp__') || block.name.includes(':'));

  const activeDiff = block.diff || (block.writePhase === 'awaiting_approval' ? block.proposalDiff : null);
  const displayPath = block.relativePath || block.target || null;
  const hasDetails = Boolean(
    activeDiff ||
      block.stdout ||
      block.stderr ||
      block.exitCode !== null ||
      block.approvalDescription ||
      block.approvalReason ||
      block.errorMessage ||
      block.errorCode ||
      block.imageMeta ||
      block.visionAnalysis ||
      block.sources.length > 0 ||
      block.mcpPreview ||
      block.mcpServer ||
      block.artifactRefs.length > 0 ||
      block.sha256
  );

  const [open, setOpen] = useState(
    forceExpanded ||
      block.status === 'running' ||
      block.status === 'waiting_approval' ||
      block.status === 'failed' ||
      isVision ||
      Boolean(block.diff) ||
      block.sources.length > 0
  );
  const isOpen = forceExpanded || open;
  const [copiedOut, setCopiedOut] = useState(false);

  const isExpired = Boolean(
    block.status === 'waiting_approval' &&
      block.approvalExpiresAt &&
      Date.now() > block.approvalExpiresAt
  );
  const canDecideInline = Boolean(
    block.status === 'waiting_approval' &&
      block.approvalId &&
      onDecideApproval &&
      !isExpired
  );
  const isDecidingThis = Boolean(block.approvalId && decidingApprovalId === block.approvalId);

  const summaryBits: string[] = [];
  if (isRead && block.count !== null) summaryBits.push(`${block.count} item(ns)`);
  if (block.lines !== null) summaryBits.push(`${block.lines} linhas`);
  if (block.bytes !== null) summaryBits.push(formatBytes(block.bytes));
  if (block.addedLines !== null || block.removedLines !== null) {
    summaryBits.push(`+${block.addedLines ?? 0} / -${block.removedLines ?? 0}`);
  }
  if (block.exitCode !== null) summaryBits.push(`exit ${block.exitCode}`);
  if (block.durationMs !== null) summaryBits.push(`${block.durationMs} ms`);
  else if (block.status === 'running') summaryBits.push('executando…');

  return (
    <div
      className={'v09-tool-card status-' + block.status + (block.writePhase ? ' write-' + block.writePhase : '')}
      data-live-tool={block.name}
      data-live-call-id={block.callId}
      data-live-write-phase={block.writePhase || undefined}
      data-live-retry-of={block.retryOfCallId || undefined}
    >
      <button
        type="button"
        className="v09-tool-head"
        aria-expanded={isOpen}
        onClick={() => hasDetails && setOpen(v => !v)}
      >
        <span className={'v09-tool-state ' + block.status} aria-hidden="true">
          {toolGlyph(block.status)}
        </span>
        <span className="v09-tool-action">{toolActionLabel(block)}</span>
        <span className="v09-tool-name">{isMcp && block.mcpServer ? `${block.mcpServer}:${block.mcpTool || block.name}` : block.name}</span>
        {displayPath && (
          <span className="v09-tool-target" title={displayPath}>
            {displayPath}
          </span>
        )}
        {block.retryOfCallId && <span className="v09-retry-tag">Nova tentativa</span>}
        <span className="v09-tool-meta">{summaryBits.join(' · ') || block.status}</span>
        {hasDetails && <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} size={13} />}
      </button>

      {isOpen && hasDetails && (
        <div className="v09-tool-body">
          {/* File metadata + open in editor for authorized workspace files */}
          {(block.sha256 || block.backup || (displayPath && onOpenFile && (isRead || isWrite))) && (
            <div className="v09-meta-strip">
              {block.sha256 && <code title={block.sha256}>sha256:{block.sha256.slice(0, 12)}</code>}
              {block.backup && <span>backup: {block.backup}</span>}
              {block.engine && <span>motor: {block.engine}</span>}
              {block.truncated && <span>resultado limitado</span>}
              {displayPath && onOpenFile && (isRead || isWrite) && block.name !== 'git_diff' && block.name !== 'search_text' && (
                <button type="button" className="v09-mini-btn" onClick={() => onOpenFile(displayPath)}>
                  Abrir arquivo
                </button>
              )}
            </div>
          )}

          {/* Inline approval box (P04) */}
          {(block.approvalId || block.approvalResolution) && (
            <div
              className={'v09-approval-inline state-' + (isExpired ? 'expired' : block.approvalResolution || 'pending')}
              data-live-approval-id={block.approvalId || undefined}
            >
              <div className="v09-approval-head">
                <strong>{isExpired ? 'Aprovação expirada' : approvalResolutionLabel(block.approvalResolution)}</strong>
                {block.policyScope && (
                  <span>
                    {block.policyScope.mode || ''} / {block.policyScope.permission || ''}
                    {block.policyScope.revision ? ` · rev ${block.policyScope.revision}` : ''}
                  </span>
                )}
              </div>
              {block.approvalDescription && <div className="v09-approval-desc">{block.approvalDescription}</div>}
              {block.approvalReason && <div className="v09-approval-reason">{block.approvalReason}</div>}
              {canDecideInline && (
                <div className="v09-approval-actions">
                  <button
                    type="button"
                    className="v09-approve-btn"
                    disabled={isDecidingThis}
                    onClick={() => onDecideApproval!(block.approvalId!, true)}
                  >
                    {isDecidingThis ? 'Confirmando…' : 'Permitir'}
                  </button>
                  <button
                    type="button"
                    className="v09-deny-btn"
                    disabled={isDecidingThis}
                    onClick={() => onDecideApproval!(block.approvalId!, false)}
                  >
                    Negar
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Diff / proposed code view (P02) */}
          {activeDiff && (
            <DiffCodeView
              diffText={activeDiff}
              label={
                block.writePhase === 'awaiting_approval'
                  ? `Proposta pendente · ${displayPath || block.name}`
                  : block.writePhase === 'confirmed'
                  ? `Alteração confirmada · ${displayPath || block.name}`
                  : `Diff · ${displayPath || block.name}`
              }
            />
          )}

          {/* Terminal / process output (P04) */}
          {isProcess && (block.command || block.cwd || block.stdout || block.stderr || block.exitCode !== null) && (
            <div className="v09-terminal-box" data-live-terminal="1">
              <div className="v09-terminal-bar">
                <code className="v09-terminal-cmd">$ {block.command || block.name}</code>
                {block.cwd && <span className="v09-terminal-cwd">cwd: {block.cwd}</span>}
                {block.exitCode !== null && (
                  <span className={'v09-exit-badge ' + (block.exitCode === 0 ? 'ok' : 'fail')}>
                    exit {block.exitCode}
                  </span>
                )}
                {(block.stdout || block.stderr) && (
                  <button
                    type="button"
                    className="v09-mini-btn"
                    onClick={() => {
                      const combined = [block.stdout, block.stderr].filter(Boolean).join('\n');
                      navigator.clipboard?.writeText(combined).catch(() => {});
                      setCopiedOut(true);
                      setTimeout(() => setCopiedOut(false), 1500);
                    }}
                  >
                    {copiedOut ? 'Copiado' : 'Copiar saída'}
                  </button>
                )}
              </div>
              {block.stdout && <pre className="v09-tool-output">{block.stdout}</pre>}
              {block.stderr && <pre className="v09-tool-output stderr">{block.stderr}</pre>}
              {block.outputTruncated && <small className="v09-trunc-note">Saída truncada ao limite seguro da timeline.</small>}
            </div>
          )}

          {/* Image capture & vision analysis (P05) */}
          {isVision && (block.imageMeta || block.visionAnalysis) && (
            <ToolImageViewer block={block} sessionId={sessionId} rpc={rpc} />
          )}

          {/* Research sources (P06) */}
          {block.sources.length > 0 && (
            <div className="v09-sources-box" data-live-sources="1">
              {block.query && <small className="v09-trunc-note">Consulta: {block.query}</small>}
              <ul className="v09-sources-list">
                {block.sources.map((src, idx) => (
                  <li key={idx}>
                    {src.url ? (
                      <a href={src.url} target="_blank" rel="noopener noreferrer">
                        {src.title}
                      </a>
                    ) : (
                      <span>{src.title}</span>
                    )}
                    {src.snippet && <small>{src.snippet}</small>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* MCP server & sanitized preview (P06) */}
          {isMcp && (block.mcpServer || block.mcpPreview) && (
            <div className="v09-mcp-box" data-live-mcp={block.mcpServer || 'mcp'}>
              {block.mcpServer && (
                <div className="v09-meta-strip">
                  <span className="v09-pill-tag">MCP · {block.mcpServer}</span>
                  {block.mcpTool && <code>{block.mcpTool}</code>}
                </div>
              )}
              {block.mcpPreview && <pre className="v09-tool-output">{block.mcpPreview}</pre>}
            </div>
          )}

          {/* Observed errors (red highlight) */}
          {(block.errorMessage || block.errorCode) && block.status !== 'waiting_approval' && (
            <div className="v09-tool-error-box" role="alert">
              <strong>{describeObservedToolFailure(block.status, block.errorCode) || (block.errorCode ? `Erro (${block.errorCode})` : 'Erro observado')}</strong>
              {block.errorMessage && <span>{block.errorMessage}</span>}
            </div>
          )}

          {block.artifactRefs.length > 0 && !isVision && (
            <small className="v09-trunc-note">
              Artefatos: {block.artifactRefs.map(a => a.path || a.artifactId || a.kind).join(', ')}
            </small>
          )}
        </div>
      )}
    </div>
  );
}
