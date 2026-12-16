import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './icons';
import { describeObservedToolFailure, observedToolErrorCode } from './live-agent-events';
import { type InspectorFilterState, DEFAULT_INSPECTOR_FILTERS } from './persistence-v07';
import './inspector-v04.css';

type Rpc = (method: string, params?: Record<string, unknown>) => Promise<any>;
export type TraceEvent = {
  id: string;
  seq: number;
  at: string;
  stage: string;
  eventType?: string;
  runId?: string | null;
  callId?: string | null;
  origin: string;
  status: string;
  settledStatus?: string | null;
  settledAt?: string | null;
  durationMs: number | null;
  detail: { input?: any; result?: any; error?: any };
};
type Asset = {
  name: string;
  path: string;
  mime: string;
  kind: string;
  size: number;
  sha256: string;
  src?: string;
  text?: string;
  message?: string;
  source: string;
  phase?: string;
};
export type Tab = 'execution' | 'files' | 'context' | 'agents' | 'changes' | 'browser' | 'computer' | 'images';

type SelectedModelInfo = {
  id: string;
  label: string;
  context: number | null;
  contextSource?: string;
  maxOutput?: number | null;
  maxOutputSource?: string;
};

type Props = {
  rpc: Rpc;
  sessionId: string | null;
  workspace: string;
  draft?: string;
  selectedModel?: SelectedModelInfo | null;
  effort?: string;
  initialTab?: Tab;
  onTabChange?: (tab: Tab) => void;
  refreshKey?: number;
  onClose?: () => void;
  onPreview?: (asset: Asset) => void;
  onNavigate?: (panel: string) => void;
  selectedEventId?: string | null;
  running?: boolean;
  expandedEventIds?: Record<string, boolean>;
  onToggleExpand?: (id: string) => void;
  filters?: InspectorFilterState;
  onFiltersChange?: (next: InspectorFilterState) => void;
  openFilePaths?: string[];
  activeFilePath?: string | null;
  onOpenFilesChange?: (paths: string[], active: string | null) => void;
};

const tabs: { id: Tab; label: string; icon: React.ReactNode }[] = [
  { id: 'execution', label: 'Execução', icon: <Icon name="chart" size={14} /> },
  { id: 'files', label: 'Arquivos', icon: <Icon name="folder" size={14} /> },
  { id: 'context', label: 'Contexto', icon: <Icon name="brain" size={14} /> },
  { id: 'agents', label: 'Agentes', icon: <Icon name="chat" size={14} /> },
  { id: 'changes', label: 'Git', icon: <Icon name="file" size={14} /> },
  { id: 'browser', label: 'Navegador', icon: <Icon name="file" size={14} /> },
  { id: 'computer', label: 'Computador', icon: <Icon name="panel" size={14} /> }
];

const names: Record<string, string> = {
  run: 'Ciclo de execução',
  context: 'Montagem de contexto',
  skill: 'Ativação de Skill',
  permission: 'Permissões',
  tool: 'Ferramenta',
  process: 'Processo local',
  model: 'Requisição ao modelo',
  output: 'Resposta recebida',
  error: 'Erro de execução',
  memory: 'Memória',
  agent: 'Delegação',
  criticism: 'Crítica',
  learning: 'Aprendizado',
  artifact: 'Arquivo visualizado',
  prompt: 'Prompt editado',
  mcp: 'MCP',
  goal: 'Objetivo (/goal)'
};

export function eventLabel(ev: TraceEvent) {
  const path = ev.detail?.input?.path ?? ev.detail?.input?.args?.path;
  if (ev.stage === 'run') {
    return ev.eventType === 'run.end' ? 'Fim do ciclo (run.end)' : 'Início do ciclo (run.started)';
  }
  if (ev.stage === 'process') {
    const code = ev.detail?.result?.exitCode;
    return `${ev.detail?.input?.name ?? 'Processo'} · exit ${code ?? 'N/D'}`;
  }
  if (ev.stage === 'permission') {
    if (ev.eventType === 'permission.changed') {
      const m = ev.detail?.result?.mode ?? ev.detail?.input?.mode;
      const p = ev.detail?.result?.permission ?? ev.detail?.input?.permission;
      const rev = ev.detail?.result?.revision;
      return `Política alterada · ${m}/${p}${rev ? ` (rev ${rev})` : ''}`;
    }
    if (ev.eventType === 'tool.validated') {
      const dec = ev.detail?.result?.decision;
      return `Decisão (${dec ?? ev.status}) · ${ev.detail?.input?.name ?? 'ferramenta'}`;
    }
    return `Permissões · ${ev.detail?.input?.name ?? ev.eventType ?? ev.status}`;
  }
  if (ev.stage === 'goal') {
    const kind = ev.detail?.input?.type || ev.detail?.input?.command || ev.detail?.input?.action || 'atualização';
    return `Objetivo (/goal) · ${kind}`;
  }
  if (ev.stage === 'artifact') {
    const phase = ev.detail?.result?.phase;
    return (
      (phase === 'provider-response-received'
        ? 'Resposta após anexo'
        : phase === 'prepared-for-request'
        ? 'Anexo preparado'
        : 'Prévia local') + (path ? ' · ' + path : '')
    );
  }
  if (ev.stage === 'tool') return (ev.detail?.input?.name ?? 'Ferramenta') + (path ? ' · ' + path : '');
  return names[ev.stage] || ev.stage;
}

function redactText(value: string): string {
  return value.replace(/((?:sk|rk|pk)[-_][A-Za-z0-9]{12,}|AIza[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{12,})/gi, '[REDACTED]');
}

function CodeView({ value, diff = false, highlight = '' }: { value: string; diff?: boolean; highlight?: string }) {
  const needle = highlight.trim().toLowerCase();
  return (
    <pre className="v05-code">
      {value.split('\n').map((line, i) => {
        const hit = needle && line.toLowerCase().includes(needle);
        const cls = diff
          ? line.startsWith('+')
            ? 'diff-add'
            : line.startsWith('-')
            ? 'diff-del'
            : line.startsWith('@@')
            ? 'diff-hunk'
            : ''
          : hit
          ? 'diff-add'
          : '';
        return (
          <div key={i} className={cls}>
            <span className="code-line-number">{i + 1}</span>
            {diff
              ? line
              : line
                  .split(/(\b(?:const|let|var|function|return|import|export|class|local|if|else|end|true|false|null|async|await)\b|"[^"]*"|'[^']*'|\b\d+(?:\.\d+)?\b)/g)
                  .map((t, j) => (
                    <span key={j} className={j % 2 ? 'syntax-token' : ''}>
                      {t}
                    </span>
                  ))}
          </div>
        );
      })}
    </pre>
  );
}

function formatDate(value: string) {
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toLocaleString('pt-BR') : 'Horário indisponível';
}
function formatTime(value: string) {
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toLocaleTimeString('pt-BR') : '--:--:--';
}
function pretty(value: any) {
  if (value === null || value === undefined) return 'Não informado';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}
function Summary({ title, text, kind = 'info' }: { title: string; text: string; kind?: string }) {
  return (
    <div className={'inspector-summary ' + kind}>
      <strong>{title}</strong>
      <span>{text}</span>
    </div>
  );
}
function Detail({ label, value }: { label: string; value: any }) {
  return (
    <div className="inspector-detail">
      <strong>{label}</strong>
      <pre>{redactText(pretty(value))}</pre>
    </div>
  );
}

function traceStatusLabel(ev: TraceEvent): string {
  if (ev.stage !== 'tool' && ev.stage !== 'permission') return ev.status;
  const result = ev.detail?.result;
  const reason = result?.reason ?? ev.detail?.error;
  const code = result?.errorCode ?? result?.reasonCode;
  const rawStatus = result?.status === 'policy_denied' ? result.status : ev.status;
  return describeObservedToolFailure(rawStatus, observedToolErrorCode(
    ev.detail?.input?.name ?? '', rawStatus,
    typeof code === 'string' ? code : null,
    typeof reason === 'string' ? reason : null
  )) ?? ev.status;
}

function matchesCategory(ev: TraceEvent, category: InspectorFilterState['category']): boolean {
  if (category === 'all') return true;
  if (category === 'tool') return ev.stage === 'tool' || ev.stage === 'process' || ev.stage === 'artifact';
  if (category === 'agent') return ev.stage === 'agent' || ev.stage === 'criticism';
  if (category === 'context') return ev.stage === 'context' || ev.stage === 'memory' || ev.stage === 'prompt';
  if (category === 'skill') return ev.stage === 'skill';
  if (category === 'permission') return ev.stage === 'permission';
  if (category === 'goal') return ev.stage === 'goal';
  if (category === 'mcp') return ev.stage === 'mcp';
  if (category === 'error') return ev.stage === 'error' || ev.status === 'failed' || ev.status === 'denied';
  if (category === 'test') return (ev.stage === 'tool' || ev.stage === 'process') && String(ev.detail?.input?.name || '').includes('test');
  return true;
}

export function InspectorV04({
  rpc,
  sessionId,
  workspace,
  draft = '',
  selectedModel = null,
  effort = '',
  initialTab = 'execution',
  onTabChange,
  refreshKey = 0,
  onClose,
  onPreview,
  onNavigate,
  selectedEventId,
  running = false,
  expandedEventIds: controlledExpanded,
  onToggleExpand,
  filters: controlledFilters,
  onFiltersChange,
  openFilePaths = [],
  activeFilePath = null,
  onOpenFilesChange
}: Props) {
  const normalizedInitial: Tab = initialTab === 'images' ? 'files' : initialTab;
  const [tab, setTabState] = useState<Tab>(normalizedInitial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [hasMoreEvents, setHasMoreEvents] = useState(false);
  const [nextBeforeSeq, setNextBeforeSeq] = useState<number | null>(null);
  const [totalEvents, setTotalEvents] = useState(0);
  const [policyState, setPolicyState] = useState<any>(null);
  const [localExpanded, setLocalExpanded] = useState<Record<string, boolean>>({});
  const [localFilters, setLocalFilters] = useState<InspectorFilterState>({ ...DEFAULT_INSPECTOR_FILTERS });
  const [context, setContext] = useState<any>(null);
  const [contextAnalysis, setContextAnalysis] = useState<any>(null);
  const [folder, setFolder] = useState('');
  const [files, setFiles] = useState<Array<{ name: string; path: string; kind: string; bytes: number | null }>>([]);
  const [asset, setAsset] = useState<Asset | null>(null);
  const [compare, setCompare] = useState<Asset | null>(null);
  const [zoom, setZoom] = useState(false);
  const [fileQuery, setFileQuery] = useState('');
  const [onlyImages, setOnlyImages] = useState(initialTab === 'images');
  const [openAssets, setOpenAssets] = useState<Asset[]>([]);
  const [editMode, setEditMode] = useState(false);
  const [editBuffer, setEditBuffer] = useState('');
  const [editOriginal, setEditOriginal] = useState('');
  const [inFileSearch, setInFileSearch] = useState('');
  const [saveConfirm, setSaveConfirm] = useState(false);
  const [saveStatus, setSaveStatus] = useState('');
  const [diff, setDiff] = useState<{ code: number | null; output: string } | null>(null);
  const [rollback, setRollback] = useState<{ id: string; path: string; sha256: string; action: string } | null>(null);
  const [rollbackStatus, setRollbackStatus] = useState('');
  const [agents, setAgents] = useState<any>(null);
  const [inspectStatus, setInspectStatus] = useState('Nenhum evento ainda.');

  // Browser / Computer Use inside Inspector (V07-15)
  const [webUrl, setWebUrl] = useState(() => {
    const location = window.location;
    return location.protocol === 'http:' && location.hostname === '127.0.0.1'
      ? new URL('/', location.origin).href
      : '';
  });
  const [webSelector, setWebSelector] = useState('');
  const [pointX, setPointX] = useState('100');
  const [pointY, setPointY] = useState('100');
  const [webApproved, setWebApproved] = useState(false);
  const [webEvidence, setWebEvidence] = useState<any>(null);
  const [webHistory, setWebHistory] = useState<Array<{ at: string; action: string; detail: string }>>([]);

  // Smart scroll for Inspector execution list
  const contentRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);
  const prevEventCountRef = useRef(0);
  const [unreadEvents, setUnreadEvents] = useState(0);
  const contextSeqRef = useRef(0);

  const expanded = controlledExpanded ?? localExpanded;
  const filters = controlledFilters ?? localFilters;

  function setTab(next: Tab) {
    setTabState(next);
    onTabChange?.(next);
  }
  function setFilters(patch: Partial<InspectorFilterState>) {
    const next = { ...filters, ...patch };
    if (onFiltersChange) onFiltersChange(next);
    else setLocalFilters(next);
  }
  function toggleEvent(id: string) {
    if (onToggleExpand) onToggleExpand(id);
    else setLocalExpanded(prev => ({ ...prev, [id]: !prev[id] }));
  }

  const load = async (active = tab) => {
    setLoading(true);
    setError('');
    try {
      if (active === 'execution' && sessionId) {
        const [page, execSt] = await Promise.all([
          rpc('inspector.eventsPage', { sessionId, limit: 200 }),
          rpc('sessions.executionState', { sessionId }).catch(() => null)
        ]);
        const items: TraceEvent[] = Array.isArray(page?.items) ? page.items : [];
        setEvents(items);
        setHasMoreEvents(Boolean(page?.hasMore));
        setNextBeforeSeq(typeof page?.nextBeforeSeq === 'number' ? page.nextBeforeSeq : null);
        setTotalEvents(typeof page?.total === 'number' ? page.total : items.length);
        setPolicyState(execSt);
        setInspectStatus(items.length ? `${items.length}/${page?.total ?? items.length} eventos registrados` : 'Nenhum evento registrado para esta sessão.');
      }
      if (active === 'context') {
        const reqSeq = ++contextSeqRef.current;
        const modelId = selectedModel?.id ?? '';
        const analysis = await rpc('context.analyze', { sessionId, workspace, draft, model: modelId, effort }).catch(() => null);
        if (reqSeq !== contextSeqRef.current) return;
        setContextAnalysis(analysis);
        if (sessionId) {
          const next = await rpc('inspector.context', { sessionId, draft });
          const trace = await rpc('inspector.events', { sessionId, limit: 150 });
          if (reqSeq !== contextSeqRef.current) return;
          setContext({
            ...next,
            observed: trace.find((e: TraceEvent) => e.stage === 'context')?.detail?.result,
            usage: trace.find((e: TraceEvent) => e.stage === 'output')?.detail?.result
          });
        }
      }
      if (active === 'files' && sessionId) {
        setFiles(await rpc('artifacts.files', { sessionId, folder }));
      }
      if (active === 'changes' && sessionId) {
        setDiff(await rpc('inspector.diff', { sessionId }));
        setEvents(await rpc('inspector.events', { sessionId, limit: 200 }));
      }
      if (active === 'agents') {
        setAgents(await rpc('agents.list', { sessionId, workspace }));
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const mapped: Tab = initialTab === 'images' ? 'files' : initialTab;
    setTabState(mapped);
    if (initialTab === 'images') setOnlyImages(true);
    setError('');
  }, [initialTab]);

  useEffect(() => {
    if (tab === 'context') {
      contextSeqRef.current += 1;
      setContextAnalysis(null);
    }
    void load(tab);
  }, [sessionId, workspace, tab, selectedModel?.id, effort]);

  useEffect(() => {
    if (tab === 'execution' || tab === 'context' || tab === 'agents') void load(tab);
  }, [refreshKey]);

  useEffect(() => {
    if (!running || !sessionId || tab !== 'execution') return;
    const timer = setInterval(() => void load('execution'), 800);
    return () => clearInterval(timer);
  }, [running, sessionId, tab]);

  // Restore persisted open files when session becomes available
  useEffect(() => {
    if (!sessionId || !openFilePaths.length) return;
    let cancelled = false;
    (async () => {
      const restored: Asset[] = [];
      for (const path of openFilePaths.slice(-8)) {
        try {
          const preview = await rpc('artifacts.preview', { sessionId, path });
          restored.push(preview);
        } catch {}
      }
      if (cancelled || !restored.length) return;
      setOpenAssets(restored);
      const active = restored.find(a => a.path === activeFilePath) || restored.at(-1) || null;
      if (active) setAsset(active);
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || !selectedEventId) return;
    let cancelled = false;
    (async () => {
      try {
        const list: TraceEvent[] = await rpc('inspector.events', { sessionId, limit: 200 });
        if (cancelled) return;
        setEvents(list);
        const ev = list.find(e => e.id === selectedEventId);
        if (!ev) return;
        if (!expanded[ev.id]) toggleEvent(ev.id);
        if (ev.stage === 'artifact') {
          const a = await rpc('artifacts.observed', { sessionId, eventId: ev.id });
          if (cancelled) return;
          setAsset(a);
          setOpenAssets(prev => {
            const next = [...prev.filter(x => x.path !== a.path), a].slice(-8);
            onOpenFilesChange?.(next.map(x => x.path), a.path);
            return next;
          });
          setOnlyImages(a.kind === 'image');
          setTab('files');
        } else {
          setTab('execution');
        }
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, selectedEventId]);

  // Smart scroll tracking for execution events
  useEffect(() => {
    const delta = events.length - prevEventCountRef.current;
    prevEventCountRef.current = events.length;
    if (tab !== 'execution' || delta <= 0) return;
    const el = contentRef.current;
    if (!el) return;
    if (filters.autoScroll && atBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setUnreadEvents(0);
    } else {
      setUnreadEvents(n => n + delta);
    }
  }, [events.length, tab, filters.autoScroll]);

  function onScrollContent() {
    const el = contentRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    atBottomRef.current = nearBottom;
    if (nearBottom) setUnreadEvents(0);
  }

  function jumpToLatest() {
    const el = contentRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottomRef.current = true;
    setUnreadEvents(0);
    setFilters({ autoScroll: true });
  }

  const filteredEvents = useMemo(() => {
    const q = filters.query.trim().toLocaleLowerCase('pt-BR');
    return events.filter(ev => {
      if (!matchesCategory(ev, filters.category)) return false;
      if (!q) return true;
      const hay = (eventLabel(ev) + ' ' + ev.origin + ' ' + ev.stage + ' ' + ev.status + ' ' + JSON.stringify(ev.detail || {})).toLocaleLowerCase('pt-BR');
      return hay.includes(q);
    });
  }, [events, filters.category, filters.query]);

  const groupedEvents = useMemo(() => {
    if (filters.groupBy === 'none') return [['', filteredEvents] as [string, TraceEvent[]]];
    const map = new Map<string, TraceEvent[]>();
    for (const ev of filteredEvents) {
      const key = filters.groupBy === 'stage' ? names[ev.stage] || ev.stage : ev.origin || 'runtime';
      const arr = map.get(key) || [];
      arr.push(ev);
      map.set(key, arr);
    }
    return [...map.entries()];
  }, [filteredEvents, filters.groupBy]);

  async function loadMoreEvents() {
    if (!sessionId || !hasMoreEvents || nextBeforeSeq == null || loading) return;
    setLoading(true);
    setError('');
    try {
      const page = await rpc('inspector.eventsPage', { sessionId, limit: 100, beforeSeq: nextBeforeSeq });
      const older: TraceEvent[] = Array.isArray(page?.items) ? page.items : [];
      setEvents(prev => {
        const seen = new Set(prev.map(x => x.id));
        return [...prev, ...older.filter(x => !seen.has(x.id))];
      });
      setHasMoreEvents(Boolean(page?.hasMore));
      setNextBeforeSeq(typeof page?.nextBeforeSeq === 'number' ? page.nextBeforeSeq : null);
      if (typeof page?.total === 'number') setTotalEvents(page.total);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  async function exportEvents(format: 'txt' | 'json') {
    let payload = '';
    if (sessionId) {
      try {
        const res = await rpc('inspector.export', { sessionId, format, limit: 200, query: filters.query || '' });
        if (typeof res?.content === 'string') payload = res.content;
      } catch {}
    }
    if (!payload) {
      const sanitized = filteredEvents.map(ev => ({
        ...ev,
        detail: JSON.parse(redactText(JSON.stringify(ev.detail || {})))
      }));
      payload =
        format === 'json'
          ? JSON.stringify({ exportedAt: new Date().toISOString(), sessionId, count: sanitized.length, events: sanitized }, null, 2)
          : sanitized
              .map(
                ev =>
                  `[${formatTime(ev.at)}] ${ev.eventType || ev.stage.toUpperCase()} (${ev.status}) ${eventLabel(ev)} · origin=${ev.origin}` +
                  (ev.durationMs != null ? ` · ${ev.durationMs}ms` : '') +
                  (ev.detail?.error ? `\n  ERROR: ${redactText(String(ev.detail.error))}` : '')
              )
              .join('\n');
    }
    const blob = new Blob([payload], { type: format === 'json' ? 'application/json;charset=utf-8' : 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kutter-inspector-${(sessionId || 'sessao').slice(0, 8)}.${format}`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function chooseFile(path: string, kind: string) {
    if (!sessionId) return;
    try {
      if (kind === 'folder') {
        setFolder(path);
        setAsset(null);
        setEditMode(false);
        setFiles(await rpc('artifacts.files', { sessionId, folder: path }));
        return;
      }
      const preview = await rpc('artifacts.preview', { sessionId, path });
      setAsset(preview);
      setEditMode(false);
      setSaveConfirm(false);
      setSaveStatus('');
      setOpenAssets(prev => {
        const next = [...prev.filter(x => x.path !== preview.path), preview].slice(-8);
        onOpenFilesChange?.(next.map(x => x.path), preview.path);
        return next;
      });
      onPreview?.(preview);
    } catch (e) {
      setError(String(e));
    }
  }

  async function openFolder(path: string) {
    if (!sessionId) return;
    try {
      setFolder(path);
      setFiles(await rpc('artifacts.files', { sessionId, folder: path }));
    } catch (e) {
      setError(String(e));
    }
  }

  async function startEditing() {
    if (!asset || asset.kind !== 'text') return;
    try {
      const data = await rpc('editor.read', { sessionId, workspace, path: asset.path });
      setEditBuffer(data.content);
      setEditOriginal(data.content);
      setEditMode(true);
      setSaveConfirm(false);
      setSaveStatus('');
    } catch (e) {
      setError(String(e));
    }
  }

  async function saveEditedFile() {
    if (!asset || !saveConfirm) return;
    try {
      const res = await rpc('editor.save', { sessionId, workspace, path: asset.path, content: editBuffer, confirmed: true });
      setEditOriginal(editBuffer);
      setSaveConfirm(false);
      setSaveStatus('Salvo com segurança' + (res.backup ? ' (backup em ' + res.backup + ')' : '') + '.');
      if (sessionId) {
        const preview = await rpc('artifacts.preview', { sessionId, path: asset.path });
        setAsset(preview);
      }
    } catch (e) {
      setError(String(e));
    }
  }

  async function runBrowserAction(action: string, extra: Record<string, unknown> = {}) {
    if (!sessionId) {
      setError('Abra uma sessão para registrar evidências de navegador/computador.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await rpc('integrations.browser', { sessionId, action, approved: webApproved, ...extra });
      setWebEvidence(res);
      setWebHistory(prev => [{ at: new Date().toLocaleTimeString('pt-BR'), action, detail: res.url || JSON.stringify(extra) }, ...prev].slice(0, 30));
      setWebApproved(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  const isDirty = editMode && editBuffer !== editOriginal;

  return (
    <div className="inspector-v04">
      <div className="inspector-header">
        <div>
          <div className="inspector-eyebrow">KUTTER / OPEN INTELLIGENCE</div>
          <h2>
            Inspector <small>V07</small>
          </h2>
          <p>{workspace || 'Nenhum projeto escolhido'}</p>
        </div>
        {onClose && (
          <button className="inspector-icon-btn" title="Fechar Inspector" aria-label="Fechar Inspector" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        )}
      </div>

      <div className="inspector-tabs" role="tablist" aria-label="Áreas do Inspector">
        {tabs.map(item => (
          <button
            key={item.id}
            role="tab"
            aria-selected={tab === item.id}
            className={tab === item.id ? 'selected' : ''}
            onClick={() => setTab(item.id)}
          >
            {!onClose && item.icon}
            {item.label}
          </button>
        ))}
      </div>

      <div className="inspector-content" ref={contentRef} onScroll={onScrollContent}>
        <div className="inspector-toolbar">
          <span>
            <span className={'inspector-light ' + (sessionId ? 'on' : '')} />{' '}
            {sessionId ? 'Sessão ' + sessionId.slice(0, 8) : 'Sem sessão ativa'}
          </span>
          <button className="inspector-quiet-btn" disabled={loading} onClick={() => void load()}>
            <Icon name="refresh" size={14} />
            {loading ? 'Carregando…' : 'Atualizar'}
          </button>
        </div>

        {error && (
          <div className="inspector-error" role="alert">
            {error}
            <button onClick={() => setError('')}>
              <Icon name="close" size={14} />
            </button>
          </div>
        )}

        {/* ABA EXECUÇÃO — Inspector CLI Profissional (V07-02) */}
        {tab === 'execution' && (
          <div className="inspector-stack">
            {!sessionId ? (
              <Summary
                title="Sem sessão ativa"
                text="Abra ou inicie uma conversa para acompanhar eventos reais de ferramentas, agentes, contexto e erros."
              />
            ) : (
              <>
                {policyState && (
                  <div className="context-piece" data-policy-banner="1">
                    <strong>
                      Política efetiva (rev {policyState.revision ?? 1}): {policyState.effective?.modeLabel || policyState.mode} ·{' '}
                      {policyState.effective?.permissionLabel || policyState.permission}
                    </strong>
                    <small>
                      {policyState.effective?.effectiveReadOnly
                        ? 'Somente leitura efetivo. Alterações e execução estão suspensas.'
                        : `Permissão efetiva: ${policyState.effective?.effectivePermission || policyState.permission}`}
                    </small>
                  </div>
                )}

                <div className="v07-cli-controls">
                  <div className="v07-cli-chips" role="group" aria-label="Filtros de eventos">
                    {(
                      [
                        ['all', 'Tudo'],
                        ['tool', 'Ferramentas'],
                        ['permission', 'Política'],
                        ['agent', 'Agentes'],
                        ['context', 'Contexto'],
                        ['skill', 'Skills'],
                        ['goal', 'Goal'],
                        ['mcp', 'MCP'],
                        ['error', 'Erros'],
                        ['test', 'Testes']
                      ] as const
                    ).map(([cat, label]) => (
                      <button
                        key={cat}
                        className={filters.category === cat ? 'active' : ''}
                        onClick={() => setFilters({ category: cat })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="v07-cli-row">
                    <input
                      aria-label="Pesquisar eventos do Inspector"
                      placeholder="Pesquisar conteúdo ou metadados…"
                      value={filters.query}
                      onChange={e => setFilters({ query: e.target.value })}
                    />
                    <select
                      aria-label="Agrupar eventos"
                      value={filters.groupBy}
                      onChange={e => setFilters({ groupBy: e.target.value as InspectorFilterState['groupBy'] })}
                    >
                      <option value="none">Sem agrupamento</option>
                      <option value="stage">Agrupar por etapa</option>
                      <option value="origin">Agrupar por origem</option>
                    </select>
                  </div>
                  <div className="v07-cli-row">
                    <button onClick={() => void exportEvents('txt')}>Exportar TXT</button>
                    <button onClick={() => void exportEvents('json')}>Exportar JSON</button>
                    <button onClick={() => setFilters({ autoScroll: !filters.autoScroll })}>
                      {filters.autoScroll ? 'Rolagem auto: ON' : 'Rolagem auto: PAUSADA'}
                    </button>
                    <small style={{ marginLeft: 'auto', opacity: 0.75 }}>
                      {filteredEvents.length}/{totalEvents || events.length} eventos
                    </small>
                  </div>
                </div>

                {!filteredEvents.length && <p className="inspector-muted">{inspectStatus}</p>}

                {groupedEvents.map(([groupName, groupList]) => (
                  <div key={groupName || 'all'} className="inspector-stack">
                    {groupName && <div className="v07-event-group-title">{groupName} ({groupList.length})</div>}
                    {groupList.map(ev => {
                      const isOpen = Boolean(expanded[ev.id]);
                      return (
                        <div key={ev.id} className={'v07-event-card status-' + ev.status + (isOpen ? ' expanded' : '')}>
                          <button className="v07-event-head" aria-expanded={isOpen} onClick={() => toggleEvent(ev.id)}>
                            <small>{formatTime(ev.at)}</small>
                            <span className="v07-event-tag">{ev.stage}</span>
                            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {eventLabel(ev)}
                            </span>
                            <span className={'event-status ' + ev.status}>{traceStatusLabel(ev)}</span>
                          </button>
                          {isOpen && (
                            <div className="v07-event-body">
                              <div className="event-metadata">
                                #{ev.seq} · {ev.eventType || ev.stage} · Origem: {ev.origin} · {formatDate(ev.at)} ·{' '}
                                {ev.durationMs == null ? 'Duração não medida' : ev.durationMs + ' ms'}
                                {ev.runId ? ` · run=${ev.runId.slice(0, 12)}` : ''}
                                {ev.callId ? ` · call=${ev.callId.slice(0, 14)}` : ''}
                              </div>
                              <Detail label="Entrada observável" value={ev.detail?.input} />
                              <Detail label="Resultado observado" value={ev.detail?.result} />
                              {ev.detail?.error && <Detail label="Erro" value={ev.detail.error} />}
                              <div className="v07-cli-row">
                                <button
                                  onClick={() =>
                                    navigator.clipboard?.writeText(redactText(JSON.stringify(ev, null, 2))).catch(() => {})
                                  }
                                >
                                  Copiar JSON sanitizado
                                </button>
                                {ev.stage === 'skill' && onNavigate && (
                                  <button onClick={() => onNavigate('skills')}>Abrir em Skills</button>
                                )}
                                {ev.stage === 'prompt' && onNavigate && (
                                  <button onClick={() => onNavigate('prompts')}>Abrir em Prompts</button>
                                )}
                                {ev.stage === 'agent' && onNavigate && (
                                  <button onClick={() => onNavigate('agents')}>Abrir em Agentes</button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}

                {hasMoreEvents && (
                  <button className="inspector-quiet-btn" disabled={loading} onClick={() => void loadMoreEvents()}>
                    {loading ? 'Carregando…' : 'Carregar eventos anteriores'}
                  </button>
                )}

                {unreadEvents > 0 && (
                  <div className="v07-scroll-banner" role="status">
                    <span>
                      Você está lendo eventos anteriores · {unreadEvents} novo(s) evento(s)
                    </span>
                    <button onClick={jumpToLatest}>↓ Ir para os eventos recentes</button>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ABA ARQUIVOS — Explorador, Editor Seguro e Imagens (V07-09) */}
        {tab === 'files' && (
          <div className="inspector-stack">
            {!sessionId ? (
              <Summary title="Explorador" text="Abra uma sessão no projeto desejado para explorar, visualizar e editar arquivos com segurança." />
            ) : (
              <>
                <div className="v07-cli-row">
                  <input
                    aria-label="Buscar arquivo na pasta"
                    placeholder="Filtrar arquivos…"
                    value={fileQuery}
                    onChange={e => setFileQuery(e.target.value)}
                  />
                  <button className={onlyImages ? 'active' : ''} onClick={() => setOnlyImages(v => !v)}>
                    {onlyImages ? 'Só imagens' : 'Todos os arquivos'}
                  </button>
                </div>

                <div className="inspector-breadcrumb">
                  <button onClick={() => void openFolder('')}>Projeto</button> / {folder || 'raiz'}
                </div>

                <div className="inspector-file-list">
                  {files
                    .filter(
                      item =>
                        (!onlyImages || item.kind === 'folder' || item.kind.startsWith('image/')) &&
                        item.name.toLowerCase().includes(fileQuery.toLowerCase())
                    )
                    .map(item => (
                      <button key={item.path} onClick={() => void chooseFile(item.path, item.kind)}>
                        <Icon name={item.kind === 'folder' ? 'folder' : 'file'} size={17} />
                        <span>{item.name}</span>
                        <small>{item.bytes == null ? 'Pasta' : Math.ceil(item.bytes / 1024) + ' KB'}</small>
                      </button>
                    ))}
                </div>

                {openAssets.length > 0 && (
                  <div className="v05-file-tabs">
                    {openAssets.map(a => (
                      <button
                        className={asset?.path === a.path ? 'active' : ''}
                        key={a.path}
                        onClick={() => {
                          setAsset(a);
                          setEditMode(false);
                          onOpenFilesChange?.(openAssets.map(x => x.path), a.path);
                        }}
                      >
                        {a.name}
                      </button>
                    ))}
                  </div>
                )}

                {asset && (
                  <div className="artifact-info">
                    <div className="v07-editor-toolbar">
                      <h3 style={{ margin: 0 }}>{asset.name}</h3>
                      {isDirty && <span className="v07-dirty-badge">Alterações não salvas</span>}
                    </div>
                    <span>
                      {asset.path} · {asset.mime} · {asset.size} bytes
                    </span>

                    {asset.kind === 'image' && (
                      <div className="artifact-view">
                        <img src={asset.src} alt={'Prévia local: ' + asset.name} onClick={() => setZoom(true)} />
                      </div>
                    )}

                    {asset.kind === 'text' && !editMode && (
                      <>
                        <div className="v07-cli-row">
                          <input
                            aria-label="Buscar dentro do arquivo"
                            placeholder="Buscar no arquivo…"
                            value={inFileSearch}
                            onChange={e => setInFileSearch(e.target.value)}
                          />
                          <button onClick={() => void startEditing()}>Editar arquivo</button>
                        </div>
                        <CodeView value={asset.text ?? ''} highlight={inFileSearch} />
                      </>
                    )}

                    {asset.kind === 'text' && editMode && (
                      <>
                        <textarea
                          className="v07-editor-textarea"
                          aria-label="Editor de código"
                          value={editBuffer}
                          onChange={e => setEditBuffer(e.target.value)}
                        />
                        <label className="integration-check">
                          <input type="checkbox" checked={saveConfirm} onChange={e => setSaveConfirm(e.target.checked)} />
                          Confirmar salvamento (cria backup automático em .kutter-quarantine antes de sobrescrever)
                        </label>
                        <div className="artifact-actions">
                          <button disabled={!saveConfirm || !isDirty} onClick={() => void saveEditedFile()}>
                            Salvar alterações
                          </button>
                          <button onClick={() => setEditMode(false)}>Cancelar edição</button>
                        </div>
                      </>
                    )}

                    {saveStatus && <p role="status">{saveStatus}</p>}
                    {asset.kind === 'document' && <p className="inspector-muted">{asset.message}</p>}

                    <div className="artifact-actions">
                      <button onClick={() => setZoom(true)} disabled={asset.kind !== 'image'}>
                        Ampliar
                      </button>
                      <button onClick={() => setCompare(asset)} disabled={asset.kind !== 'image'}>
                        Comparar lado a lado
                      </button>
                      <button onClick={() => navigator.clipboard?.writeText(asset.path).catch(() => {})}>Copiar caminho</button>
                    </div>
                  </div>
                )}

                {compare?.src && asset?.src && compare.path !== asset.path && (
                  <div className="artifact-compare">
                    <div>
                      <small>Referência</small>
                      <img src={compare.src} alt="Referência para comparação" />
                    </div>
                    <div>
                      <small>Atual</small>
                      <img src={asset.src} alt="Imagem atual" />
                    </div>
                  </div>
                )}
                {zoom && asset?.src && (
                  <div className="inspector-image-modal" role="dialog" aria-label="Imagem ampliada" onClick={() => setZoom(false)}>
                    <button>Fechar ×</button>
                    <img src={asset.src} alt={asset.name} />
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ABA CONTEXTO — Context Inspector e Tokens (V07-14) */}
        {tab === 'context' && (() => {
          const cap = contextAnalysis?.modelCapacity;
          const capWindow = typeof cap?.advertisedContextTokens === 'number'
            ? cap.advertisedContextTokens
            : typeof selectedModel?.context === 'number' && selectedModel.context > 0
            ? selectedModel.context
            : null;
          const capSource = cap?.contextSource || selectedModel?.contextSource || 'unavailable';
          const capSourceText =
            capSource === 'verified'
              ? 'Verificada'
              : capSource === 'advertised'
              ? 'Anunciada pelo Noni Router'
              : capSource === 'local-catalog'
              ? 'Catálogo local'
              : 'Indisponível';
          const maxOut = typeof cap?.advertisedMaxOutputTokens === 'number'
            ? cap.advertisedMaxOutputTokens
            : typeof selectedModel?.maxOutput === 'number' && selectedModel.maxOutput > 0
            ? selectedModel.maxOutput
            : null;
          const effectiveEst =
            typeof contextAnalysis?.effectiveEstimatedTokens === 'number'
              ? contextAnalysis.effectiveEstimatedTokens
              : sessionId && typeof context?.estimatedTokens === 'number'
              ? context.estimatedTokens
              : null;
          const planningEst =
            typeof contextAnalysis?.planningEstimatedTokens === 'number'
              ? contextAnalysis.planningEstimatedTokens
              : typeof contextAnalysis?.totalEstimatedTokens === 'number'
              ? contextAnalysis.totalEstimatedTokens
              : null;
          const pct = capWindow != null && effectiveEst != null ? (effectiveEst / capWindow) * 100 : null;
          const rem = capWindow != null && effectiveEst != null ? capWindow - effectiveEst : null;
          const level = pct == null ? 'neutral' : pct > 100 || pct >= 85 ? 'danger' : pct >= 70 ? 'warn' : 'ok';
          const limits = contextAnalysis?.harnessLimits;
          return (
          <div className="inspector-stack">
            <Summary
              title="Context Inspector"
              text="Detalhamento real do contexto preparado. Módulos essenciais de segurança e permissões não podem ser desativados."
            />
            <div className="context-piece v07-ctx-summary">
              <strong>{selectedModel ? selectedModel.label : 'Nenhum modelo selecionado'}</strong>
              <span>
                Janela conhecida: {capWindow != null ? capWindow.toLocaleString('pt-BR') + ' tokens' : 'N/D'} · Fonte: {capSourceText}
              </span>
              <span>
                Reserva máxima de saída: {maxOut != null ? maxOut.toLocaleString('pt-BR') + ' tokens' : 'Não informada'}
              </span>
              {capWindow != null && (
                <div className="v07-ctx-meter-bar" aria-hidden="true">
                  <div
                    className={'v07-ctx-bar-fill ' + level}
                    style={{ width: pct == null ? '0%' : Math.min(100, Math.max(pct > 0 ? 2 : 0, pct)) + '%' }}
                  />
                </div>
              )}
              <span>
                Uso da janela: {pct != null ? pct.toLocaleString('pt-BR', { maximumFractionDigits: 2 }) + '%' : 'N/D'} ·{' '}
                {rem != null
                  ? rem >= 0
                    ? 'Restante estimado: ≈ ' + rem.toLocaleString('pt-BR') + ' tokens'
                    : 'Excesso estimado: ≈ ' + Math.abs(rem).toLocaleString('pt-BR') + ' tokens'
                  : 'Restante: N/D'}
              </span>
              {cap?.effortNote && <small>{cap.effortNote}</small>}
              <small>
                Limites efetivos do harness:{' '}
                {limits
                  ? `até ${limits.maxMessages} mensagens · ${limits.maxMessageChars.toLocaleString('pt-BR')} chars/msg · histórico ${limits.historyBudgetChars.toLocaleString('pt-BR')} chars / ${limits.maxHistoryMessages} msgs`
                  : 'orçamentos locais de histórico e payload'}
                . A janela anunciada do modelo não garante envio integral em uma única chamada.
              </small>
            </div>
            {contextAnalysis && (
              <>
                <div className="token-meter">
                  <strong>{effectiveEst != null ? '≈ ' + effectiveEst.toLocaleString('pt-BR') : 'N/D'}</strong>
                  <span>tokens estimados de envio efetivo (próxima requisição otimizada)</span>
                </div>
                <div className="context-piece">
                  <strong>Inventário de planejamento (total armazenado)</strong>
                  <span>
                    {planningEst != null ? '≈ ' + planningEst.toLocaleString('pt-BR') + ' tokens' : 'N/D'}
                    {contextAnalysis.effectiveOmittedHistory > 0 || contextAnalysis.effectiveOmittedMemories > 0
                      ? ` · fora do orçamento da chamada: ${contextAnalysis.effectiveOmittedHistory || 0} msgs, ${contextAnalysis.effectiveOmittedMemories || 0} memórias`
                      : ''}
                  </span>
                </div>
                {contextAnalysis.warnings?.map((w: any, i: number) => (
                  <div key={i} className="v07-warning-box">
                    <strong>Alerta ({w.kind}):</strong> {w.message}
                  </div>
                ))}
                {contextAnalysis.components?.map((c: any) => (
                  <div className="context-piece" key={c.id}>
                    <strong>
                      {c.name} {c.protected ? '🔒' : ''}
                    </strong>
                    <span>≈ {c.estimatedTokens} tokens</span>
                  </div>
                ))}
                {onNavigate && (
                  <div className="v07-cli-row">
                    <button onClick={() => onNavigate('prompts')}>Editar em Prompts</button>
                    <button onClick={() => onNavigate('skills')}>Gerenciar Skills</button>
                    <button onClick={() => onNavigate('memory')}>Gerenciar Memória</button>
                  </div>
                )}
              </>
            )}
            {context?.observed?.optimization && (
              <div className="context-piece"><strong>Otimização do contexto</strong>
                <span>Estimativa anterior: {context.observed.optimization.baselineEstimatedTokens ?? 'N/D'} · Enviado: {context.observed.optimization.estimatedTokens ?? 'N/D'}</span>
                {context.observed.catalogCache && <span>Cache do catálogo (processo): {context.observed.catalogCache.hits} acertos · {context.observed.catalogCache.misses} consultas · {context.observed.catalogCache.coalesced} compartilhadas</span>}
                <span>Histórico fora do orçamento: {context.observed.optimization.omittedHistory} · Memórias não selecionadas: {context.observed.optimization.omittedMemories} · Duplicatas: {context.observed.optimization.duplicates} · Recuperadas: {context.observed.optimization.recalledHistory ?? 0}</span>
              </div>
            )}
            {context?.observed && (
              <details className="context-piece">
                <summary>Payload observável da última execução</summary>
                {context.observed.payloadTruncated ? <p>Prévia excedeu o limite do registro. Métricas preservadas; histórico original disponível na sessão.</p> : <pre>{redactText(pretty(context.observed.observablePayload))}</pre>}
              </details>
            )}
            {context?.usage && (
              <div className="context-piece">
                <strong>Consumo efetivo informado pelo provedor</strong>
                <span>
                  Entrada: {context.usage.observedInputTokens ?? 'N/D'} · Saída: {context.usage.observedOutputTokens ?? 'N/D'}
                </span><span>
                  Cache do provedor: {typeof context.usage.observedCacheTokens === 'number' ? context.usage.observedCacheTokens + ' tokens reutilizados' : 'Não informado'} · Novos: {typeof context.usage.observedUncachedTokens === 'number' ? context.usage.observedUncachedTokens : 'N/D'}
                </span><span>
                  Gravação: {typeof context.usage.observedCacheWriteTokens === 'number' ? context.usage.observedCacheWriteTokens : 'N/D'} · Primeiro token: {typeof context.usage.firstTokenMs === 'number' ? context.usage.firstTokenMs + ' ms' : 'N/D'}
                </span>
              </div>
            )}
          </div>
          );
        })()}

        {/* ABA AGENTES — Supervisão somente leitura (V07-12) */}
        {tab === 'agents' && (
          <div className="inspector-stack">
            <Summary
              title="Supervisão de agentes"
              text="Acompanhe tarefas, consumo e evidências reais. Para configurar modelos e permissões dos agentes, use a área Agentes."
            />
            {onNavigate && (
              <button className="inspector-quiet-btn" onClick={() => onNavigate('agents')}>
                Abrir administração de Agentes →
              </button>
            )}
            <p className="inspector-muted">{agents?.message || 'Carregando registros…'}</p>
            {(agents?.missions || []).map((m: any) => (
              <div className="context-piece" key={m.id}>
                <strong>
                  Missão {m.id.slice(0, 8)} · {m.running ? 'em andamento' : 'parada'}
                </strong>
                <small>
                  Executor: {m.model} · Revisor: {m.critic} · {m.jobs?.length || 0} tarefa(s)
                </small>
              </div>
            ))}
            {(agents?.items || []).map((ev: TraceEvent) => (
              <div className="context-piece" key={ev.id}>
                <strong>{formatDate(ev.at)}</strong>
                <pre>{redactText(pretty(ev.detail))}</pre>
              </div>
            ))}
          </div>
        )}

        {/* ABA GIT — Alterações e Rollback Protegido */}
        {tab === 'changes' && (
          <div className="inspector-stack">
            {!sessionId ? (
              <Summary title="Git" text="Abra uma sessão para consultar o Git diff real e o rollback controlado." />
            ) : (
              <>
                <Summary title="Git diff" text="Diferenças reais do repositório. Nunca executa reset nem destrói alterações do usuário." />
                <button className="inspector-quiet-btn" onClick={() => void load('changes')}>
                  Atualizar diff
                </button>
                {diff && (
                  <>
                    <p className="inspector-muted">Código Git: {diff.code ?? 'N/D'}</p>
                    <CodeView diff value={diff.output || 'Nenhuma diferença de arquivos rastreados.'} />
                  </>
                )}
                <h3>Rollback protegido</h3>
                <p className="inspector-muted">Arquiva apenas arquivos criados pelo Kutter em .kutter-quarantine; sem deleção.</p>
                {events
                  .filter(e => e.stage === 'tool' && e.status === 'completed' && e.detail?.result?.output?.path && e.detail?.result?.output?.sha256)
                  .map(e => (
                    <button
                      className="subtle-action"
                      key={e.id}
                      onClick={async () => {
                        try {
                          setRollback(await rpc('artifacts.rollbackPreview', { sessionId, eventId: e.id }));
                          setRollbackStatus('');
                        } catch (err) {
                          setError(String(err));
                        }
                      }}
                    >
                      Preparar rollback · {String(e.detail.result.output.path).split(/[\\/]/).at(-1)}
                    </button>
                  ))}
                {rollback && (
                  <div className="artifact-info">
                    <strong>{rollback.path}</strong>
                    <p>{rollback.action}</p>
                    <small>SHA-256: {rollback.sha256}</small>
                    <div className="artifact-actions">
                      <button
                        onClick={async () => {
                          await rpc('artifacts.rollbackConfirm', { sessionId, id: rollback.id, approved: false });
                          setRollback(null);
                        }}
                      >
                        Cancelar
                      </button>
                      <button
                        onClick={async () => {
                          const res = await rpc('artifacts.rollbackConfirm', { sessionId, id: rollback.id, approved: true });
                          setRollbackStatus('Arquivado: ' + res.archive);
                          setRollback(null);
                          await load('changes');
                        }}
                      >
                        Confirmar arquivamento
                      </button>
                    </div>
                  </div>
                )}
                {rollbackStatus && <p role="status">{rollbackStatus}</p>}
              </>
            )}
          </div>
        )}

        {/* ABAS NAVEGADOR E COMPUTADOR — Evidências reais (V07-15) */}
        {(tab === 'browser' || tab === 'computer') && (
          <div className="inspector-stack">
            <Summary
              title={tab === 'browser' ? 'Navegador isolado' : 'Computer Use isolado'}
              text={
                tab === 'browser'
                  ? 'Acompanhamento com capturas reais de Chrome/Edge headless em origem HTTP local autorizada. Transmissão contínua de vídeo não está ativa.'
                  : 'Cliques por coordenada apenas no navegador headless isolado. Controle nativo da área de trabalho Windows não está habilitado nesta versão.'
              }
            />
            <label className="inspector-label">
              URL local autorizada
              <input value={webUrl} onChange={e => setWebUrl(e.target.value)} placeholder="http://127.0.0.1:PORT/" />
            </label>
            <label className="integration-check">
              <input type="checkbox" checked={webApproved} onChange={e => setWebApproved(e.target.checked)} />
              Autorizar explicitamente a próxima ação
            </label>
            <div className="v07-cli-row">
              <button disabled={loading || !webApproved} onClick={() => void runBrowserAction('open', { url: webUrl })}>
                Abrir página
              </button>
              <button disabled={loading} onClick={() => void runBrowserAction('inspect')}>
                Capturar estado
              </button>
              <button disabled={loading} onClick={() => void runBrowserAction('close')}>
                Pausar / fechar
              </button>
            </div>
            {tab === 'browser' ? (
              <div className="v07-cli-row">
                <input value={webSelector} onChange={e => setWebSelector(e.target.value)} placeholder="Seletor CSS" />
                <button disabled={loading || !webApproved || !webSelector} onClick={() => void runBrowserAction('click', { selector: webSelector })}>
                  Clicar elemento
                </button>
              </div>
            ) : (
              <div className="v07-cli-row">
                <input type="number" value={pointX} onChange={e => setPointX(e.target.value)} aria-label="Coordenada X" />
                <input type="number" value={pointY} onChange={e => setPointY(e.target.value)} aria-label="Coordenada Y" />
                <button
                  disabled={loading || !webApproved}
                  onClick={() => void runBrowserAction('point', { x: Number(pointX), y: Number(pointY) })}
                >
                  Clicar coordenada
                </button>
              </div>
            )}
            {webEvidence?.src && (
              <div className="artifact-info">
                <img src={webEvidence.src} alt="Captura real" style={{ width: '100%', borderRadius: 6 }} />
                <small>
                  {webEvidence.url} · SHA-256: {webEvidence.sha256}
                </small>
              </div>
            )}
            {webHistory.length > 0 && (
              <div className="context-piece">
                <strong>Histórico de ações</strong>
                {webHistory.map((h, i) => (
                  <small key={i} style={{ display: 'block' }}>
                    {h.at} · {h.action} · {h.detail}
                  </small>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
