import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { webRpc, legacyNative } from './transport-v06';
import { Icon, type IconName } from './icons';
import { InspectorV04, eventLabel, type TraceEvent, type Tab as InspectorTab } from './inspector-v04';
import { StudioV05 } from './studio-v05';
import { IntegrationV05 } from './integrations-v05';
import { loadUiState, saveUiState, draftKey, type InspectorFilterState } from './persistence-v07';
import { OnboardingWizardV07, ProjectsHubV07, UniversalSearchModalV07, SettingsV07, type CentralConfig } from './v07-views';
import './styles.css';
import './redesign-v05.css';
import './v07.css';

type Session = { id: string; title: string; workspace: string; createdAt: string; favorite: number | boolean };
type Message = { id: string; role: 'user' | 'assistant'; content: string; createdAt: string };
type Model = {
  id: string;
  label: string;
  provider: string;
  providerId: string;
  source: 'audit' | 'live';
  auditStatus: 'smoke' | 'approved' | 'experimental';
  online: boolean;
  vision?: boolean;
  thinkingSupported: boolean;
  effortLevels: string[];
  effortStatus?: 'verified' | 'advertised' | 'unavailable';
  context: number | null;
  contextSource?: 'verified' | 'advertised' | 'local-catalog' | 'unavailable';
  maxOutput?: number | null;
  maxOutputSource?: 'verified' | 'advertised' | 'local-catalog' | 'unavailable';
};
type ToolReply = { status: string; id?: string; description?: string; output?: unknown };
type Panel = 'conversation' | 'projects' | 'agents' | 'prompts' | 'skills' | 'memory' | 'learning' | 'mcp' | 'automations' | 'settings' | 'tools';
type Execution = { mode: string; permission: string };
type ChatJob = { id: string; sessionId: string; state: string; text: string; error: string | null; streamed: boolean | null };
type AttachedItem = {
  path: string;
  name: string;
  kind: string;
  size?: number;
  src?: string;
  warning?: string;
  processingScope?: string;
};

const defaultExecution: Execution = { mode: 'orchestrate', permission: 'ask' };
const modes = [
  ['orchestrate', 'Orquestrar', 'Coordena passos e ferramentas'],
  ['execute', 'Executar', 'Execução direta de tarefas'],
  ['plan', 'Planejar', 'Estrutura plano antes de agir'],
  ['review', 'Revisar', 'Auditoria técnica e crítica'],
  ['research', 'Pesquisar', 'Investigação e levantamento']
] as const;
const permissions = [
  ['ask', 'Pedir permissão', 'Pedir permissão', 'Confirma escrita e ações sensíveis'],
  ['edits', 'Aceitar edições', 'Aceitar edições', 'Aplica edições automaticamente'],
  ['auto', 'Modo automático', 'Automático', 'Executa ações sem pedir confirmação'],
  ['readonly', 'Somente leitura', 'Somente leitura', 'Apenas leitura e inspeção']
] as const;
const secondaryPanels: Panel[] = ['projects', 'agents', 'prompts', 'skills', 'memory', 'learning', 'mcp', 'automations', 'tools'];

function modeLabel(mode: string): string {
  return modes.find(m => m[0] === mode)?.[1] || mode;
}

function shortPermLabel(perm: string): string {
  return permissions.find(p => p[0] === perm)?.[2] || perm;
}

type NavEntry = { panel: Panel; sessionId: string | null; settingsSection: string };

function savedRoute() {
  try {
    return JSON.parse(localStorage.getItem('kutter-v05-route') || 'null');
  } catch {
    return null;
  }
}

type Startup = {
  workspace: string;
  version?: string;
  profile?: { userName: string; assistantName: string; onboardingCompleted: boolean } | null;
};

async function rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return webRpc<T>(method, params);
}

function folderName(path: string) {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts.at(-1) || path || 'Sem projeto';
}

function resolveEffectiveTheme(theme: 'dark' | 'light' | 'system'): 'dark' | 'light' {
  if (theme !== 'system') return theme;
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function contextSourceLabel(source?: string) {
  if (source === 'verified') return 'verificada';
  if (source === 'advertised') return 'anunciada pelo Noni Router';
  if (source === 'local-catalog') return 'catálogo local (config/noni-routes.json)';
  return 'indisponível';
}

function ErrorBanner({ message, dismiss }: { message: string; dismiss: () => void }) {
  return (
    <div className="notice-error" role="alert">
      <Icon name="alert" size={17} />
      <span>{message}</span>
      <button aria-label="Fechar aviso" className="icon-btn" onClick={dismiss}>
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Falha ao ler arquivo local'));
    reader.readAsDataURL(file);
  });
}

const fallbackClientConfig: CentralConfig = {
  schemaVersion: 2,
  onboardingCompleted: false,
  onboardingMode: null,
  profile: {
    userName: 'Usuário',
    assistantName: 'Kutter',
    language: 'pt-BR',
    theme: 'dark',
    communicationStyle: 'Direto, claro e técnico.',
    personalInstructions: '',
    autonomyLevel: 'ask'
  },
  projects: [],
  providers: [],
  models: { defaultModel: '', showExperimental: false, activePlanId: 'balanced', plans: [] },
  agents: [],
  permissions: { defaultMode: 'orchestrate', defaultPermission: 'ask', allowShell: false },
  memory: { defaultScope: 'project', shareGlobalWithProjects: false },
  ui: { compactComposer: true, showTokenEstimate: true }
};

function Kutter() {
  const initialUi = useMemo(() => loadUiState(), []);
  const [config, setConfig] = useState<CentralConfig>(fallbackClientConfig);
  const [showWizard, setShowWizard] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const [workspace, setWorkspace] = useState(initialUi.selectedWorkspace);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [provider, setProvider] = useState<string>(() => savedRoute()?.provider || '');
  const [model, setModel] = useState<string>(() => savedRoute()?.model || '');
  const [effort, setEffort] = useState<string>(() => savedRoute()?.effort || '');
  const [showExperimental, setShowExperimental] = useState<boolean>(() => savedRoute()?.experimental === true);
  const [panel, setPanel] = useState<Panel>(
    (['conversation', 'projects', 'agents', 'prompts', 'skills', 'memory', 'learning', 'mcp', 'automations', 'settings', 'tools'] as Panel[]).includes(
      initialUi.panel as Panel
    )
      ? (initialUi.panel as Panel)
      : 'conversation'
  );
  const [settingsSection, setSettingsSection] = useState(initialUi.settingsSection || 'Perfil');
  const [folderPicker, setFolderPicker] = useState<{ path: string; directories: { name: string; path: string }[] } | null>(null);
  const [folderRoots, setFolderRoots] = useState<string[]>([]);
  const [folderInput, setFolderInput] = useState('');

  const [inspectorOpen, setInspectorOpen] = useState(initialUi.inspectorOpen);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>((initialUi.inspectorTab as InspectorTab) || 'execution');
  const [inspectorRevision, setInspectorRevision] = useState(0);
  const [traceEvents, setTraceEvents] = useState<TraceEvent[]>([]);
  const [traceImages, setTraceImages] = useState<Record<string, { src?: string; name: string; phase?: string; error?: string }>>({});
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [expandedEventIds, setExpandedEventIds] = useState<Record<string, boolean>>(initialUi.expandedEventIds);
  const [minimizedImages, setMinimizedImages] = useState<Record<string, boolean>>(initialUi.minimizedImages);
  const [inspectorFilters, setInspectorFilters] = useState<InspectorFilterState>(initialUi.inspectorFilters);
  const [openFilePaths, setOpenFilePaths] = useState<string[]>(initialUi.openFilePaths);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(initialUi.activeFilePath);
  const [inspectedAsset, setInspectedAsset] = useState<{ name: string; kind: string; src?: string; path: string } | null>(null);
  const [assetSession, setAssetSession] = useState<string | null>(null);

  const [sidebarOpen, setSidebarOpen] = useState(initialUi.sidebarOpen);
  const [moreOpen, setMoreOpen] = useState<boolean>(() => secondaryPanels.includes(panel));
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const [navHistory, setNavHistory] = useState<{ stack: NavEntry[]; index: number }>(() => ({
    stack: [{ panel, sessionId: initialUi.selectedSessionId ?? null, settingsSection: initialUi.settingsSection || 'Perfil' }],
    index: 0
  }));
  const navBootstrappedRef = useRef(false);
  const navTraversingRef = useRef(false);
  const [leftWidth, setLeftWidth] = useState(initialUi.leftWidth);
  const [rightWidth, setRightWidth] = useState(initialUi.rightWidth);
  const [searchOpen, setSearchOpen] = useState(initialUi.searchOpen);
  const [search, setSearch] = useState(initialUi.search);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(initialUi.collapsedGroups);
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>(initialUi.draftsBySession);
  const draft = draftsBySession[draftKey(session?.id)] || '';
  function setDraft(next: string) {
    const key = draftKey(session?.id);
    setDraftsBySession(prev => (prev[key] === next ? prev : { ...prev, [key]: next }));
  }

  const [working, setWorking] = useState(false);
  const [execution, setExecution] = useState<Execution>({
    mode: initialUi.executionMode || defaultExecution.mode,
    permission: initialUi.executionPermission || defaultExecution.permission
  });
  const [executionSaving, setExecutionSaving] = useState(false);
  const [job, setJob] = useState<ChatJob | null>(null);
  const [streamText, setStreamText] = useState('');
  const [failedDraft, setFailedDraft] = useState('');
  const [attachments, setAttachments] = useState<AttachedItem[]>([]);
  const [attachOpen, setAttachOpen] = useState(false);
  const [attachmentPath, setAttachmentPath] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [contextTokens, setContextTokens] = useState<number | null>(null);
  const [contextPlanningTokens, setContextPlanningTokens] = useState<number | null>(null);
  const contextReqSeqRef = useRef(0);
  function clearContextEstimate() {
    contextReqSeqRef.current += 1;
    setContextTokens(null);
    setContextPlanningTokens(null);
  }

  const jobRef = useRef<ChatJob | null>(null);
  const [loadingModels, setLoadingModels] = useState(true);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('Iniciando…');
  const [routeOnline, setRouteOnline] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light' | 'system'>(() => {
    try {
      const saved = localStorage.getItem('kutter-v02-theme');
      return saved === 'light' || saved === 'system' ? saved : 'dark';
    } catch {
      return 'dark';
    }
  });

  // Manual project tools panel
  const [tool, setTool] = useState('read_file');
  const [toolPath, setToolPath] = useState('');
  const [toolText, setToolText] = useState('');
  const [toolOutput, setToolOutput] = useState('');
  const [approval, setApproval] = useState<{ id: string; description: string; sessionId?: string } | null>(null);

  const draftRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const conversationRef = useRef<HTMLElement | null>(null);
  const atBottomRef = useRef(true);
  const prevMsgCountRef = useRef(0);
  const [unreadMessages, setUnreadMessages] = useState(0);

  const selected = models.find(x => x.id === model) || null;
  const liveCount = models.filter(x => x.online).length;
  const availableModels = useMemo(() => models.filter(x => showExperimental || x.source === 'audit' || x.id === model || !models.some(m => m.online && m.source === 'audit')), [models, showExperimental, model]);
  const providers = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of availableModels) if (!map.has(item.providerId)) map.set(item.providerId, item.provider);
    return [...map].map(([id, label]) => ({ id, label }));
  }, [availableModels]);
  const providerModels = useMemo(() => availableModels.filter(x => x.providerId === provider), [availableModels, provider]);

  const filtered = useMemo(
    () => sessions.filter(s => (s.title + ' ' + s.workspace).toLocaleLowerCase('pt-BR').includes(search.toLocaleLowerCase('pt-BR'))),
    [sessions, search]
  );
  const favorites = filtered.filter(x => Boolean(x.favorite));
  const groups = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const item of filtered) {
      const list = map.get(item.workspace) || [];
      list.push(item);
      map.set(item.workspace, list);
    }
    return [...map.entries()];
  }, [filtered]);

  const sessionsCountByWorkspace = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of sessions) counts[s.workspace] = (counts[s.workspace] || 0) + 1;
    return counts;
  }, [sessions]);

  // Persist complete UI state on every relevant change (V07-01)
  useEffect(() => {
    saveUiState({
      version: 1,
      selectedSessionId: session?.id ?? null,
      selectedWorkspace: workspace,
      panel,
      settingsSection,
      sidebarOpen,
      inspectorOpen,
      inspectorTab,
      leftWidth,
      rightWidth,
      draftsBySession,
      collapsedGroups,
      expandedEventIds,
      minimizedImages,
      openFilePaths,
      activeFilePath,
      search,
      searchOpen,
      executionMode: execution.mode,
      executionPermission: execution.permission,
      inspectorFilters
    });
  }, [
    session?.id,
    workspace,
    panel,
    settingsSection,
    sidebarOpen,
    inspectorOpen,
    inspectorTab,
    leftWidth,
    rightWidth,
    draftsBySession,
    collapsedGroups,
    expandedEventIds,
    minimizedImages,
    openFilePaths,
    activeFilePath,
    search,
    searchOpen,
    execution.mode,
    execution.permission,
    inspectorFilters
  ]);

  useEffect(() => {
    try {
      localStorage.setItem('kutter-v02-theme', theme);
    } catch {}
  }, [theme]);

  useEffect(() => {
    if (secondaryPanels.includes(panel)) {
      setMoreOpen(true);
    }
  }, [panel]);

  useEffect(() => {
    const currentSessionId = session?.id ?? null;
    if (!navBootstrappedRef.current) {
      setNavHistory(prev => {
        const cur = prev.stack[prev.index];
        if (cur && cur.panel === panel && cur.sessionId === currentSessionId && cur.settingsSection === settingsSection) {
          return prev;
        }
        const nextStack = [...prev.stack];
        nextStack[prev.index] = { panel, sessionId: currentSessionId, settingsSection };
        return { stack: nextStack, index: prev.index };
      });
      return;
    }
    if (navTraversingRef.current) {
      navTraversingRef.current = false;
      return;
    }
    setNavHistory(prev => {
      const cur = prev.stack[prev.index];
      if (cur && cur.panel === panel && cur.sessionId === currentSessionId && cur.settingsSection === settingsSection) {
        return prev;
      }
      const base = prev.stack.slice(0, prev.index + 1);
      base.push({ panel, sessionId: currentSessionId, settingsSection });
      const trimmed = base.length > 60 ? base.slice(base.length - 60) : base;
      return { stack: trimmed, index: trimmed.length - 1 };
    });
  }, [panel, session?.id, settingsSection]);

  useEffect(() => {
    if (!modeMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (modeMenuRef.current && !modeMenuRef.current.contains(e.target as Node)) {
        setModeMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [modeMenuOpen]);

  async function applyHistoryEntry(target: NavEntry): Promise<boolean> {
    const currentSessionId = session?.id ?? null;
    if (target.sessionId !== currentSessionId) {
      if (working) {
        setError('Cancele ou aguarde a execução atual antes de trocar de sessão.');
        return false;
      }
      if (target.sessionId === null) {
        if (target.panel !== panel || currentSessionId !== null || target.settingsSection !== settingsSection) {
          navTraversingRef.current = true;
        }
        setExecution(defaultExecution);
        setAttachments([]);
        setFailedDraft('');
        setTraceImages({});
        setTraceEvents([]);
        setSelectedEventId(null);
        setSession(null);
        setInspectedAsset(null);
        setMessages([]);
        setSettingsSection(target.settingsSection);
        setPanel(target.panel);
        setError('');
        return true;
      }
      const found = sessions.find(s => s.id === target.sessionId);
      if (found) {
        const [exec, msgs] = await Promise.all([
          rpc<Execution>('sessions.execution', { sessionId: found.id }).catch(() => defaultExecution),
          rpc<Message[]>('sessions.messages', { sessionId: found.id }).catch(() => [])
        ]);
        navTraversingRef.current = true;
        setExecution(exec);
        setAttachments([]);
        setFailedDraft('');
        setTraceImages({});
        setTraceEvents([]);
        setSelectedEventId(null);
        setSession(found);
        setWorkspace(found.workspace);
        setInspectedAsset(null);
        setMessages(msgs);
        setSettingsSection(target.settingsSection);
        setPanel(target.panel);
        setError('');
        void attachToActiveJob(found);
        return true;
      }
    }
    if (target.panel !== panel || target.settingsSection !== settingsSection) {
      navTraversingRef.current = true;
    }
    setSettingsSection(target.settingsSection);
    setPanel(target.panel);
    setError('');
    return true;
  }

  async function goHistory(delta: -1 | 1) {
    const nextIndex = navHistory.index + delta;
    if (nextIndex < 0) {
      if (delta === -1 && panel !== 'conversation') {
        setPanel('conversation');
      }
      return;
    }
    if (nextIndex >= navHistory.stack.length) return;
    const target = navHistory.stack[nextIndex];
    const ok = await applyHistoryEntry(target);
    if (ok) {
      setNavHistory(prev => ({ ...prev, index: nextIndex }));
    }
  }

  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      setModeMenuOpen(false);
      setPaletteOpen(v => !v);
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowLeft') {
      if (!showWizard && !paletteOpen && !folderPicker && !approval) {
        e.preventDefault();
        setModeMenuOpen(false);
        void goHistory(-1);
      }
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowRight') {
      if (!showWizard && !paletteOpen && !folderPicker && !approval) {
        e.preventDefault();
        setModeMenuOpen(false);
        void goHistory(1);
      }
      return;
    }
    if (e.key === 'Escape') {
      if (modeMenuOpen) {
        e.preventDefault();
        setModeMenuOpen(false);
        return;
      }
      if (attachOpen) {
        e.preventDefault();
        setAttachOpen(false);
        return;
      }
      if (!paletteOpen && !showWizard && !folderPicker && !approval && panel !== 'conversation') {
        e.preventDefault();
        setPanel('conversation');
      }
    }
  };

  // Global shortcuts: Ctrl+K, Alt+Left/Right history, Escape return to conversation
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Smart scroll on conversation (V07-01)
  const conversationItems = useMemo(
    () =>
      [
        ...messages.map(message => ({ kind: 'message' as const, time: message.createdAt, order: 0, message })),
        ...traceEvents.filter(ev => ev.stage !== 'output').map(ev => ({ kind: 'trace' as const, time: ev.at, order: ev.seq, event: ev }))
      ].sort((a, b) => a.time.localeCompare(b.time) || a.order - b.order),
    [messages, traceEvents]
  );

  useEffect(() => {
    const delta = conversationItems.length - prevMsgCountRef.current;
    prevMsgCountRef.current = conversationItems.length;
    const el = conversationRef.current;
    if (!el || panel !== 'conversation') return;
    if (atBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setUnreadMessages(0);
    } else if (delta > 0) {
      setUnreadMessages(n => n + delta);
    }
  }, [conversationItems.length, working, streamText, panel]);

  function onConversationScroll() {
    const el = conversationRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    atBottomRef.current = nearBottom;
    if (nearBottom) setUnreadMessages(0);
  }

  function jumpConversationToBottom() {
    const el = conversationRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottomRef.current = true;
    setUnreadMessages(0);
  }

  // Poll/attach to an already-running job without re-sending prompt (V07-01)
  async function attachToActiveJob(activeSession: Session) {
    try {
      const running = await rpc<ChatJob | null>('chat.active', { sessionId: activeSession.id });
      if (!running || running.state !== 'running') return;
      setWorking(true);
      jobRef.current = running;
      setJob(running);
      setStreamText(running.text || '');
      let latest = running;
      while (latest.state === 'running') {
        await new Promise(r => setTimeout(r, 350));
        latest = await rpc<ChatJob>('chat.poll', { sessionId: activeSession.id, id: running.id });
        jobRef.current = latest;
        setJob(latest);
        setStreamText(latest.text || '');
        setInspectorRevision(n => n + 1);
      }
      setMessages(await rpc<Message[]>('sessions.messages', { sessionId: activeSession.id }).catch(() => []));
      setInspectorRevision(n => n + 1);
    } catch {
    } finally {
      setWorking(false);
      setJob(null);
      jobRef.current = null;
      setStreamText('');
    }
  }

  // Initial bootstrap: status, central config, sessions (with persisted restore!), models
  useEffect(() => {
    void (async () => {
      const [statusRes, cfgRes, sessRes] = await Promise.allSettled([
        rpc<Startup>('status'),
        rpc<CentralConfig>('config.get'),
        rpc<Session[]>('sessions.list')
      ]);

      let fallbackWs = '';
      if (statusRes.status === 'fulfilled') {
        fallbackWs = statusRes.value.workspace;
        setStatus('Kutter Web Local · online');
      } else {
        setStatus('Runtime indisponível');
        setError(String(statusRes.reason));
      }

      let loadedCfg: CentralConfig | null = null;
      if (cfgRes.status === 'fulfilled') {
        loadedCfg = cfgRes.value;
        setConfig(loadedCfg);
        setTheme(loadedCfg.profile.theme || 'dark');
        if (!loadedCfg.onboardingCompleted && !initialUi.selectedSessionId && localStorage.getItem('kutter-v07-wizard-dismissed') !== '1') {
          setShowWizard(true);
        }
      }

      if (sessRes.status === 'fulfilled') {
        const list = sessRes.value;
        setSessions(list);
        const restored = initialUi.selectedSessionId ? list.find(s => s.id === initialUi.selectedSessionId) : null;
        if (restored) {
          setSession(restored);
          setWorkspace(restored.workspace);
          const [exec, msgs] = await Promise.all([
            rpc<Execution>('sessions.execution', { sessionId: restored.id }).catch(() => defaultExecution),
            rpc<Message[]>('sessions.messages', { sessionId: restored.id }).catch(() => [])
          ]);
          setExecution(exec);
          setMessages(msgs);
          void attachToActiveJob(restored);
        } else {
          setWorkspace(initialUi.selectedWorkspace || fallbackWs);
        }
      } else {
        setWorkspace(initialUi.selectedWorkspace || fallbackWs);
      }
      navBootstrappedRef.current = true;

      await refreshModels(loadedCfg?.models?.defaultModel || '');
    })();
  }, []);

  // Context token estimate near model selector (V07-14)
  useEffect(() => {
    const reqId = ++contextReqSeqRef.current;
    let cancelled = false;
    const timer = setTimeout(() => {
      void rpc<{
        totalEstimatedTokens?: number | null;
        planningEstimatedTokens?: number | null;
        effectiveEstimatedTokens?: number | null;
      }>('context.analyze', {
        sessionId: session?.id ?? null,
        workspace,
        draft,
        model,
        effort
      })
        .then(res => {
          if (cancelled || reqId !== contextReqSeqRef.current) return;
          const effective =
            typeof res.effectiveEstimatedTokens === 'number'
              ? res.effectiveEstimatedTokens
              : typeof res.totalEstimatedTokens === 'number'
              ? res.totalEstimatedTokens
              : null;
          const planning =
            typeof res.planningEstimatedTokens === 'number'
              ? res.planningEstimatedTokens
              : typeof res.totalEstimatedTokens === 'number'
              ? res.totalEstimatedTokens
              : null;
          setContextTokens(effective);
          setContextPlanningTokens(planning);
        })
        .catch(() => {
          if (cancelled || reqId !== contextReqSeqRef.current) return;
          setContextTokens(null);
          setContextPlanningTokens(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [session?.id, workspace, draft, messages.length, inspectorRevision, model, effort]);

  useEffect(() => {
    if (!loadingModels) {
      try {
        localStorage.setItem('kutter-v05-route', JSON.stringify({ provider, model, effort, experimental: showExperimental }));
      } catch {}
    }
  }, [provider, model, effort, showExperimental, loadingModels]);

  async function changeExecution(next: Execution) {
    if (executionSaving) return;
    setExecutionSaving(true);
    try {
      if (session) await rpc('sessions.setExecution', { sessionId: session.id, ...next });
      setExecution(next);
      setInspectorRevision(n => n + 1);
    } catch (e) {
      setError(String(e));
    } finally {
      setExecutionSaving(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    if (!session) {
      setTraceEvents([]);
      setTraceImages({});
      setSelectedEventId(null);
      return;
    }
    const sessionId = session.id;
    async function refreshTrace() {
      try {
        const events = await rpc<TraceEvent[]>('inspector.events', { sessionId, limit: 200 });
        if (cancelled) return;
        setTraceEvents(events);
        for (const ev of events.filter(
          e => e.stage === 'artifact' && e.status === 'completed' && String(e.detail?.result?.mime || '').startsWith('image/')
        )) {
          if (traceImages[ev.id]) continue;
          try {
            const asset = await rpc<{ src?: string; name: string; phase?: string }>('artifacts.observed', { sessionId, eventId: ev.id });
            if (!cancelled) setTraceImages(prev => ({ ...prev, [ev.id]: asset }));
          } catch (e) {
            if (!cancelled) setTraceImages(prev => ({ ...prev, [ev.id]: { name: ev.detail?.input?.path ?? 'Imagem', error: String(e) } }));
          }
        }
      } catch (e) {
        if (!cancelled) setError('Inspector: ' + String(e));
      }
    }
    void refreshTrace();
    return () => {
      cancelled = true;
    };
  }, [session?.id, inspectorRevision]);

  function openTrace(ev: TraceEvent) {
    setSelectedEventId(ev.id);
    setInspectorTab(ev.stage === 'artifact' ? 'files' : 'execution');
    setInspectorOpen(true);
  }

  async function refreshSessions() {
    try {
      setSessions(await rpc<Session[]>('sessions.list'));
    } catch (e) {
      setError('Sessões: ' + String(e));
    }
  }

  async function refreshModels(configDefaultModel = config?.models?.defaultModel || '') {
    setLoadingModels(true);
    try {
      const entries = await rpc<Model[]>('models.list');
      setModels(entries);
      setRouteOnline(entries.some(x => x.online));
      const online = entries.filter(x => x.online && (showExperimental || x.source === 'audit'));
      const preferred =
        online.find(x => x.id === model) ||
        (configDefaultModel ? online.find(x => x.id === configDefaultModel) : undefined) ||


        online.find(x => x.thinkingSupported) ||
        online[0] ||
        entries.find(x => x.online);
      if (preferred) {
        if (preferred.id !== model) clearContextEstimate();
        setProvider(preferred.providerId);
        setModel(preferred.id);
        if (effort && !preferred.effortLevels.includes(effort)) setEffort('');
      } else {
        clearContextEstimate();
        setModel('');
        setEffort('');
      }
      setError('');
    } catch (e) {
      setRouteOnline(false);
      setError('Catálogo de modelos: ' + String(e));
    } finally {
      setLoadingModels(false);
    }
  }

  function resetConversation() {
    if (working) {
      setError('Cancele ou aguarde a execução atual antes de trocar de sessão.');
      return;
    }
    setExecution(defaultExecution);
    setAttachments([]);
    setFailedDraft('');
    setTraceImages({});
    setTraceEvents([]);
    setSelectedEventId(null);
    setPanel('conversation');
    setSession(null);
    setInspectedAsset(null);
    setMessages([]);
    setError('');
    requestAnimationFrame(() => draftRef.current?.focus());
  }

  async function selectSession(item: Session) {
    if (working) {
      setError('Cancele ou aguarde a execução atual antes de trocar de sessão.');
      return;
    }
    setExecution(await rpc<Execution>('sessions.execution', { sessionId: item.id }));
    setAttachments([]);
    setFailedDraft('');
    setTraceImages({});
    setTraceEvents([]);
    setSelectedEventId(null);
    setPanel('conversation');
    setSession(item);
    setWorkspace(item.workspace);
    setInspectedAsset(null);
    setMessages(await rpc<Message[]>('sessions.messages', { sessionId: item.id }).catch(() => []));
    setError('');
    void attachToActiveJob(item);
  }

  async function chooseFolder() {
    try {
      if (!legacyNative()) {
        const roots = await rpc<string[]>('workspace.roots');
        setFolderRoots(roots);
        const path = workspace || roots[0];
        const dirs = await rpc<{ path: string; directories: { name: string; path: string }[] }>('workspace.folders', { path });
        setFolderPicker(dirs);
        setFolderInput(dirs.path);
        return;
      }
      const { open } = await import('@tauri-apps/plugin-dialog');
      const chosen = await open({ directory: true, multiple: false, title: 'Pasta do projeto do Kutter' });
      if (typeof chosen === 'string' && chosen) {
        if (session && chosen !== session.workspace) {
          setError('Abra uma nova sessão para mudar a pasta autorizada.');
          return;
        }
        setWorkspace(chosen);
      }
    } catch (e) {
      setError('Seleção de pasta: ' + String(e));
    }
  }

  async function browseFolder(path: string) {
    try {
      const dirs = await rpc<{ path: string; directories: { name: string; path: string }[] }>('workspace.folders', { path });
      setFolderPicker(dirs);
      setFolderInput(dirs.path);
    } catch (e) {
      setError(String(e));
    }
  }

  async function acceptFolder() {
    try {
      const path = await rpc<string>('workspace.validate', { path: folderInput });
      if (session && path !== session.workspace) throw Error('Abra uma nova sessão para mudar a pasta autorizada.');
      setWorkspace(path);
      setFolderPicker(null);
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleFilesUpload(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (!files.length) return;
    setError('');
    for (const file of files) {
      if (attachments.length >= 4) {
        setError('Limite de 4 anexos por mensagem.');
        break;
      }
      if (file.size > 4 * 1024 * 1024) {
        setError(`"${file.name}" excede o limite de 4 MB.`);
        continue;
      }
      try {
        const dataBase64 = await readFileAsBase64(file);
        const uploaded = await rpc<AttachedItem>('attachments.upload', {
          sessionId: session?.id ?? null,
          name: file.name,
          mime: file.type,
          dataBase64
        });
        setAttachments(prev => (prev.some(x => x.path === uploaded.path) ? prev : [...prev, uploaded].slice(0, 4)));
      } catch (e) {
        setError(`Anexo "${file.name}": ` + String(e));
      }
    }
  }

  async function ensureSession(): Promise<Session> {
    if (session) return session;
    if (!workspace) throw Error('Selecione primeiro uma pasta de projeto');
    const created = await rpc<Session>('sessions.create', { workspace });
    await rpc('sessions.setExecution', { sessionId: created.id, ...execution });
    setSession(created);
    setSessions(await rpc<Session[]>('sessions.list'));
    return created;
  }

  async function toggleFavorite(item: Session) {
    try {
      await rpc('sessions.favorite', { sessionId: item.id, favorite: !Boolean(item.favorite) });
      await refreshSessions();
    } catch (e) {
      setError(String(e));
    }
  }

  async function send() {
    const text = draft.trim();
    if (working || !text) return;
    if (!selected?.online) {
      setError('Selecione um provedor e um modelo online antes de enviar.');
      return;
    }
    if (effort && !selected.effortLevels.includes(effort)) {
      setError('Esse nível de thinking não é anunciado para a rota.');
      return;
    }
    if (attachments.some(a => a.kind === 'image') && !selected.vision) {
      setError('O modelo selecionado não anuncia suporte a visão para os anexos de imagem.');
      return;
    }
    setWorking(true);
    setError('');
    setFailedDraft('');
    setStreamText('');
    let current: Session | null = null;
    try {
      const active = await ensureSession();
      current = active;
      setDraft('');
      const started = await rpc<ChatJob>('chat.start', {
        sessionId: active.id,
        model: selected.id,
        text,
        attachments: attachments.map(a => a.path),
        ...(effort ? { effort } : {})
      });
      setAttachments([]);
      jobRef.current = started;
      setJob(started);
      setMessages(await rpc<Message[]>('sessions.messages', { sessionId: active.id }));
      let latest = started;
      while (latest.state === 'running') {
        await new Promise(r => setTimeout(r, 300));
        latest = await rpc<ChatJob>('chat.poll', { sessionId: active.id, id: started.id });
        jobRef.current = latest;
        setJob(latest);
        setStreamText(latest.text);
        setInspectorRevision(n => n + 1);
      }
      if (latest.state !== 'completed') {
        setFailedDraft(text);
        throw Error(latest.error || latest.state);
      }
      setMessages(await rpc<Message[]>('sessions.messages', { sessionId: active.id }));
      const updated = await rpc<Session[]>('sessions.list');
      setSessions(updated);
      setSession(updated.find(x => x.id === active.id) || active);
      setInspectorRevision(n => n + 1);
    } catch (e) {
      setError('Não foi possível concluir o envio: ' + String(e));
      if (current) {
        const result = await rpc<Message[]>('sessions.messages', { sessionId: current.id }).catch(() => []);
        setMessages(result);
        if (!result.some(m => m.role === 'user' && m.content === text)) setDraft(text);
        await refreshSessions();
      } else setDraft(text);
    } finally {
      setWorking(false);
      setJob(null);
      jobRef.current = null;
      setStreamText('');
    }
  }

  async function cancelChat() {
    const j = jobRef.current;
    if (j) {
      try {
        await rpc('chat.cancel', { sessionId: j.sessionId, id: j.id });
      } catch (e) {
        setError(String(e));
      }
    }
  }

  async function prepareTool() {
    setToolOutput('');
    try {
      const s = await ensureSession();
      const args =
        tool === 'search_text'
          ? { query: toolPath }
          : tool === 'write_file'
          ? { path: toolPath, content: toolText }
          : tool === 'run_test' || tool === 'git_diff'
          ? {}
          : { path: toolPath };
      const result = await rpc<ToolReply>('tools.prepare', { sessionId: s.id, name: tool, args });
      if (result.status === 'approval_required' && result.id)
        setApproval({ id: result.id, description: result.description || tool, sessionId: s.id });
      else setToolOutput(JSON.stringify(result.status === 'completed' ? result.output : result, null, 2));
      setInspectorRevision(n => n + 1);
    } catch (e) {
      setError(String(e));
    }
  }

  async function decideTool(approved: boolean) {
    if (!approval) return;
    try {
      const result = await rpc<ToolReply>('tools.confirm', { id: approval.id, approved, sessionId: approval.sessionId });
      setToolOutput(JSON.stringify(result, null, 2));
    } catch (e) {
      setError(String(e));
    } finally {
      setApproval(null);
      setInspectorRevision(n => n + 1);
    }
  }

  const panelLabels: Record<Panel, string> = {
    conversation: session?.title || 'Nova conversa',
    projects: 'Projetos',
    agents: 'Agentes',
    prompts: 'Prompts',
    skills: 'Skills',
    memory: 'Memória',
    learning: 'Evolution',
    mcp: 'Integrações',
    automations: 'Automações',
    settings: 'Configurações',
    tools: 'Ferramentas'
  };

  function navButton(id: Panel, label: string, icon: IconName) {
    return (
      <button key={id} className={'nav-btn ' + (panel === id ? 'active' : '')} onClick={() => { setPanel(id); setError(''); }} aria-label={label}>
        <Icon name={icon} />
        <span>{label}</span>
      </button>
    );
  }

  function sessionButton(item: Session, isFavorite = false) {
    return (
      <div className={'session-item ' + (session?.id === item.id && panel === 'conversation' ? 'selected' : '')} key={item.id + (isFavorite ? '-star' : '')}>
        <button className="session-main" title={item.title} onClick={() => void selectSession(item)}>
          <Icon name="chat" size={15} />
          <span>{item.title}</span>
        </button>
        <button
          className={'favorite-btn ' + (item.favorite ? 'on' : '')}
          title={item.favorite ? 'Desafixar favorito' : 'Adicionar aos favoritos'}
          aria-label={(item.favorite ? 'Desafixar ' : 'Favoritar ') + item.title}
          onClick={() => void toggleFavorite(item)}
        >
          <Icon name="star" size={14} />
        </button>
      </div>
    );
  }

  const contextCapacity = typeof selected?.context === 'number' && selected.context > 0 ? selected.context : null;
  const contextUsed = typeof contextTokens === 'number' ? contextTokens : null;
  const contextPercent = contextCapacity != null && contextUsed != null ? (contextUsed / contextCapacity) * 100 : null;
  const contextRemaining = contextCapacity != null && contextUsed != null ? contextCapacity - contextUsed : null;
  const contextBarLevel =
    contextPercent == null
      ? 'neutral'
      : contextPercent > 100 || contextPercent >= 85
      ? 'danger'
      : contextPercent >= 70
      ? 'warn'
      : 'ok';

  function resize(side: 'left' | 'right', e: React.PointerEvent<HTMLDivElement>) {
    const start = e.clientX;
    const initial = side === 'left' ? leftWidth : rightWidth;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    target.onpointermove = ev => {
      const delta = (ev.clientX - start) * (side === 'left' ? 1 : -1);
      const max = Math.max(
        180,
        Math.min(side === 'left' ? 380 : 620, window.innerWidth - (side === 'left' ? (inspectorOpen ? rightWidth : 0) : sidebarOpen ? leftWidth : 0) - 360)
      );
      (side === 'left' ? setLeftWidth : setRightWidth)(Math.max(180, Math.min(max, initial + delta)));
    };
    target.onpointerup = target.onpointercancel = () => {
      target.onpointermove = null;
    };
  }

  function handleResizeKey(side: 'left' | 'right', e: React.KeyboardEvent) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const delta = (e.key === 'ArrowRight' ? 12 : -12) * (side === 'left' ? 1 : -1);
    (side === 'left' ? setLeftWidth : setRightWidth)(n => Math.max(180, Math.min(side === 'left' ? 380 : 620, n + delta)));
  }

  const userName = config?.profile?.userName || 'Usuário';
  const assistantName = config?.profile?.assistantName || 'Kutter';
  const effectiveTheme = resolveEffectiveTheme(theme);
  const canGoBack = navHistory.index > 0;
  const canGoForward = navHistory.index < navHistory.stack.length - 1;
  const isMoreActive = secondaryPanels.includes(panel);

  const quickWorkspaces = useMemo(() => {
    const map = new Map<string, { path: string; label: string }>();
    const add = (p: string, customLabel?: string) => {
      const trimmed = (p || '').trim();
      if (!trimmed) return;
      const norm = trimmed.replace(/[\\/]+$/, '').toLowerCase();
      if (!map.has(norm)) {
        map.set(norm, { path: trimmed, label: customLabel?.trim() || folderName(trimmed) });
      }
    };
    if (workspace) add(workspace);
    for (const proj of config?.projects || []) {
      if (!proj.archived && proj.path) add(proj.path, proj.name);
    }
    for (const s of sessions) {
      if (s.workspace) add(s.workspace);
      if (map.size >= 5) break;
    }
    return [...map.values()].slice(0, 5);
  }, [workspace, config?.projects, sessions]);

  return (
    <div className={'app theme-' + effectiveTheme} style={{ '--left-width': leftWidth + 'px', '--right-width': rightWidth + 'px' } as React.CSSProperties}>
      <header className={'v05-header' + (sidebarOpen ? ' has-sidebar' : '')}>
        <div className="v07-topbar-left">
          <span className="brand-mark" title={assistantName}>
            K
          </span>
          <button
            type="button"
            className="icon-btn v07-top-icon"
            aria-label={sidebarOpen ? 'Recolher menu' : 'Expandir menu'}
            title="Alternar navegação"
            onClick={() => setSidebarOpen(x => !x)}
          >
            <Icon name="panel" size={16} />
          </button>
          <div className="v07-history-btns">
            <button
              type="button"
              className="icon-btn v07-top-icon"
              aria-label="Voltar"
              title="Voltar (Alt+←)"
              disabled={!canGoBack && panel === 'conversation'}
              onClick={() => void goHistory(-1)}
            >
              <Icon name="chevron-left" size={15} />
            </button>
            <button
              type="button"
              className="icon-btn v07-top-icon"
              aria-label="Avançar"
              title="Avançar (Alt+→)"
              disabled={!canGoForward}
              onClick={() => void goHistory(1)}
            >
              <Icon name="chevron-right" size={15} />
            </button>
          </div>
        </div>

        <div className="v05-project v07-breadcrumb">
          {panel === 'conversation' ? (
            <>
              <span className="v07-crumb-ws">{folderName(workspace)}</span>
              <span className="v07-crumb-sep">/</span>
              <span className="v07-crumb-title">{session ? session.title : 'Nova sessão'}</span>
            </>
          ) : (
            <>
              <button
                type="button"
                className="icon-btn v07-top-icon v07-back-chat-btn"
                aria-label="Voltar para a conversa"
                title="Voltar para a conversa (Esc)"
                onClick={() => setPanel('conversation')}
              >
                <Icon name="arrow-left" size={15} />
              </button>
              <span className="v07-crumb-title">{panelLabels[panel]}</span>
            </>
          )}
        </div>

        <div className="v07-topbar-right">
          <button
            type="button"
            className="v07-header-btn"
            aria-label="Pesquisa universal (Ctrl+K)"
            onClick={() => setPaletteOpen(true)}
          >
            <Icon name="search" size={13} />
            <span>Comandos</span>
            <kbd className="v07-kbd">Ctrl+K</kbd>
          </button>

          <div className="v07-exec-wrap" ref={modeMenuRef}>
            <button
              type="button"
              className={'v07-header-btn v07-exec-trigger perm-' + execution.permission + (modeMenuOpen ? ' active' : '')}
              aria-label="Modo e permissões de execução"
              aria-expanded={modeMenuOpen}
              onClick={() => setModeMenuOpen(v => !v)}
            >
              <span className={'v07-perm-dot perm-' + execution.permission} aria-hidden="true" />
              <span>
                {shortPermLabel(execution.permission)} · {modeLabel(execution.mode)}
              </span>
              <Icon name="chevron-down" size={12} />
            </button>

            {modeMenuOpen && (
              <div className="v07-exec-popover" role="dialog" aria-label="Selecionar modo e permissões">
                <div className="v07-exec-section">
                  <div className="v07-exec-heading">Permissão de edição</div>
                  {permissions.map(([id, full, , desc]) => {
                    const active = execution.permission === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        className={'v07-exec-option' + (active ? ' selected' : '')}
                        disabled={working || executionSaving}
                        onClick={() => void changeExecution({ ...execution, permission: id })}
                      >
                        <span className={'v07-perm-dot perm-' + id} aria-hidden="true" />
                        <span className="v07-exec-copy">
                          <strong>{full}</strong>
                          <small>{desc}</small>
                        </span>
                        {active && <Icon name="check" size={14} className="v07-exec-check" />}
                      </button>
                    );
                  })}
                </div>
                <div className="v07-exec-divider" />
                <div className="v07-exec-section">
                  <div className="v07-exec-heading">Modo de operação</div>
                  <div className="v07-exec-modes">
                    {modes.map(([id, label, desc]) => {
                      const active = execution.mode === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          className={'v07-exec-option compact' + (active ? ' selected' : '')}
                          disabled={working || executionSaving}
                          onClick={() => void changeExecution({ ...execution, mode: id })}
                        >
                          <span className="v07-exec-copy">
                            <strong>{label}</strong>
                            <small>{desc}</small>
                          </span>
                          {active && <Icon name="check" size={14} className="v07-exec-check" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            className={'v07-header-btn' + (inspectorOpen ? ' active' : '')}
            aria-label="Abrir Inspector"
            aria-pressed={inspectorOpen}
            title="Alternar Inspector"
            onClick={() => {
              if (panel !== 'conversation' && !inspectorOpen) {
                setPanel('conversation');
                setInspectorOpen(true);
                return;
              }
              setInspectorOpen(x => !x);
            }}
          >
            <Icon name="panel" size={14} />
            <span>Inspector</span>
          </button>
        </div>
      </header>

      <div className="v05-shell">
        <aside className={'sidebar ' + (!sidebarOpen ? 'collapsed' : '')}>
          <div className="nav-top">
            <button type="button" className="nav-btn primary-new" onClick={resetConversation}>
              <Icon name="plus" size={16} />
              <span>Nova sessão</span>
            </button>
            <button type="button" className="nav-btn" onClick={() => setPaletteOpen(true)}>
              <Icon name="search" size={15} />
              <span>Procurar</span>
              <kbd className="v07-side-kbd">Ctrl+K</kbd>
            </button>
            <button
              type="button"
              className={'nav-btn v07-more-toggle' + (isMoreActive ? ' active' : '')}
              aria-expanded={moreOpen}
              aria-label="Mais"
              onClick={() => setMoreOpen(v => !v)}
            >
              <Icon name="more" size={16} />
              <span>Mais</span>
              <Icon name={moreOpen ? 'chevron-down' : 'chevron-right'} size={13} className="v07-more-chevron" />
            </button>
            {moreOpen && (
              <div className="v07-more-list" role="group" aria-label="Mais áreas">
                {navButton('projects', 'Projetos', 'folder')}
                {navButton('agents', 'Agentes', 'chat')}
                {navButton('prompts', 'Prompts', 'book')}
                {navButton('skills', 'Skills', 'sparkles')}
                {navButton('memory', 'Memória', 'brain')}
                {navButton('learning', 'Evolution', 'chart')}
                {navButton('mcp', 'Integrações', 'plug')}
                {navButton('automations', 'Automações', 'refresh')}
                {navButton('tools', 'Ferramentas', 'tools')}
              </div>
            )}
          </div>

          <div className="sidebar-sessions">
            {searchOpen && sidebarOpen && (
              <input
                className="session-search"
                aria-label="Filtrar sessões"
                placeholder="Filtrar conversas…"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
            )}
            {favorites.length > 0 && (
              <>
                <div className="side-section-title">
                  <Icon name="star" size={13} /> Fixados
                </div>
                {favorites.map(s => sessionButton(s, true))}
              </>
            )}
            <div className="side-section-title">
              <span>Sessões</span>
              {sessions.length > 0 && <span className="muted-count">{sessions.length}</span>}
              <button
                type="button"
                className={'icon-btn v07-filter-toggle' + (searchOpen ? ' active' : '')}
                style={{ marginLeft: sessions.length > 0 ? 4 : 'auto' }}
                title="Filtrar lista de sessões"
                aria-label="Filtrar lista de sessões"
                onClick={() => setSearchOpen(v => !v)}
              >
                <Icon name="search" size={12} />
              </button>
            </div>
            {groups.map(([path, items]) => (
              <div key={path} className="project-group">
                <button
                  type="button"
                  className="project-heading"
                  title={path}
                  aria-expanded={!collapsedGroups[path]}
                  onClick={() => setCollapsedGroups(prev => ({ ...prev, [path]: !prev[path] }))}
                >
                  <Icon name={collapsedGroups[path] ? 'chevron-right' : 'chevron-down'} size={13} />
                  <Icon name="folder" size={14} />
                  <span>{folderName(path)}</span>
                  <small>{items.length}</small>
                </button>
                {!collapsedGroups[path] && items.map(s => sessionButton(s))}
              </div>
            ))}
            {!sessions.length && <p className="sidebar-hint">Suas sessões aparecerão aqui, agrupadas por pasta.</p>}
          </div>

          <div className="sidebar-bottom">
            <button
              type="button"
              className="v05-profile"
              data-initial={(userName.trim()[0] || 'U').toUpperCase()}
              title="Abrir perfil"
              onClick={() => {
                setPanel('settings');
                setSettingsSection('Perfil');
              }}
            >
              <span className="v07-profile-name">{userName}</span>
            </button>
            <button
              type="button"
              className={'v07-side-settings-btn' + (panel === 'settings' ? ' active' : '')}
              aria-label="Configurações"
              title="Configurações"
              onClick={() => {
                setPanel('settings');
                setError('');
              }}
            >
              <Icon name="settings" size={15} />
            </button>
          </div>
        </aside>

        {sidebarOpen && (
          <div
            className="v05-resizer"
            role="separator"
            aria-label="Redimensionar navegação"
            aria-orientation="vertical"
            tabIndex={0}
            onPointerDown={e => resize('left', e)}
            onKeyDown={e => handleResizeKey('left', e)}
          />
        )}

        <main className="main">
          {panel === 'conversation' && (
            <>
              <section
                ref={conversationRef}
                onScroll={onConversationScroll}
                className={'conversation ' + (!messages.length ? 'is-empty' : '')}
                aria-label="Conversa"
              >
                {!messages.length && (
                  <div className="v07-empty-stage">
                    <div className="v07-empty-head">
                      <span className="welcome-mark v07-empty-mark" aria-hidden="true">
                        K
                      </span>
                    </div>
                    <div className="v07-empty-card" role="group" aria-label="Selecionar ambiente de trabalho">
                      <div className="v07-ws-list">
                        {quickWorkspaces.map(item => {
                          const isCurrent =
                            Boolean(workspace) &&
                            item.path.replace(/[\\/]+$/, '').toLowerCase() === workspace.replace(/[\\/]+$/, '').toLowerCase();
                          return (
                            <button
                              key={item.path}
                              type="button"
                              className={'v07-ws-option' + (isCurrent ? ' active' : '')}
                              disabled={working}
                              onClick={() => {
                                if (session && session.workspace !== item.path) {
                                  setSession(null);
                                  setMessages([]);
                                  setTraceEvents([]);
                                  setTraceImages({});
                                  setSelectedEventId(null);
                                }
                                setWorkspace(item.path);
                                setError('');
                              }}
                            >
                              <Icon name="folder" size={15} />
                              <span className="v07-ws-name">{item.label}</span>
                              {isCurrent && <Icon name="check" size={14} className="v07-ws-check" />}
                            </button>
                          );
                        })}
                      </div>
                      <button
                        type="button"
                        className="v07-ws-choose"
                        disabled={working}
                        onClick={() => void chooseFolder()}
                      >
                        <span>Escolher pasta</span>
                        <Icon name="chevron-down" size={13} />
                      </button>
                    </div>

                    <button
                      type="button"
                      className={'v07-empty-mode-pill perm-' + execution.permission + (execution.permission === 'auto' ? ' is-auto' : '')}
                      disabled={working || executionSaving}
                      onClick={() => {
                        const nextPerm = execution.permission === 'auto' ? 'ask' : 'auto';
                        void changeExecution({ ...execution, permission: nextPerm });
                      }}
                    >
                      <Icon name="bolt" size={14} />
                      <span>
                        {execution.permission === 'auto' ? (
                          <strong>Modo automático ativo</strong>
                        ) : (
                          'Ativar modo automático'
                        )}
                      </span>
                      <span className={'v07-perm-dot perm-' + execution.permission} aria-hidden="true" />
                    </button>
                  </div>
                )}

                {conversationItems.map(entry => {
                  if (entry.kind === 'trace') {
                    const ev = entry.event;
                    const image = traceImages[ev.id];
                    const isMinimized = Boolean(minimizedImages[ev.id]);
                    return (
                      <article className="v05-chat-event" key={ev.id}>
                        <button className="v05-event-row" onClick={() => openTrace(ev)} aria-label={'Inspecionar ' + eventLabel(ev)}>
                          <span className={'v05-event-state ' + ev.status}>{ev.status === 'completed' ? '✓' : ev.status === 'pending' ? '◷' : '!'}</span>
                          <span>{eventLabel(ev)}</span>
                          <small>{ev.durationMs != null ? ev.durationMs + ' ms' : ev.status}</small>
                          <Icon name="chevron-right" size={14} />
                        </button>
                        {image?.src && (
                          <div className="chat-artifact">
                            <button
                              className="v05-image-toggle"
                              onClick={() => setMinimizedImages(prev => ({ ...prev, [ev.id]: !prev[ev.id] }))}
                            >
                              {image.name}
                              <Icon name={isMinimized ? 'chevron-right' : 'chevron-down'} size={14} />
                            </button>
                            {!isMinimized && (
                              <button className="v05-image-preview" aria-label={'Abrir imagem ' + image.name} onClick={() => openTrace(ev)}>
                                <img src={image.src} alt={image.name} />
                              </button>
                            )}
                            <small>{image.phase === 'provider-response-received' ? 'Anexo enviado; resposta recebida' : 'Prévia local — não enviado ao modelo'}</small>
                          </div>
                        )}
                      </article>
                    );
                  }
                  const item = entry.message;
                  return (
                    <article className={'message ' + item.role} key={item.id}>
                      <div className="message-avatar">{item.role === 'user' ? userName.slice(0, 2).toUpperCase() : 'K'}</div>
                      <div className="message-body">
                        <strong>{item.role === 'user' ? userName : assistantName}</strong>
                        <p>{item.content}</p>
                        {item.role === 'assistant' && (
                          <button
                            className="inspector-quiet-btn"
                            title="Inspecionar contexto e execução"
                            onClick={() => {
                              setSelectedEventId(null);
                              setInspectorTab('execution');
                              setInspectorOpen(true);
                            }}
                          >
                            Inspecionar execução
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}

                {inspectedAsset && assetSession === session?.id && !traceEvents.some(e => e.stage === 'artifact' && e.detail?.input?.path === inspectedAsset.path) && (
                  <article className="message assistant">
                    <span className="message-avatar">K</span>
                    <div className="message-body">
                      <strong>Prévia local — Inspector</strong>
                      <div className="chat-artifact">
                        {inspectedAsset.kind === 'image' && inspectedAsset.src && <img src={inspectedAsset.src} alt={inspectedAsset.name} />}
                        <small>{inspectedAsset.name} · aberto no workspace · não enviado ao modelo</small>
                      </div>
                    </div>
                  </article>
                )}

                {working && (
                  <div className="message assistant">
                    <span className="message-avatar">K</span>
                    <div className="message-body">
                      <strong>{assistantName}</strong>
                      <p className={streamText ? 'streaming-output' : 'thinking-pulse'}>{streamText || 'Consultando a rota selecionada…'}</p>
                    </div>
                  </div>
                )}

                {unreadMessages > 0 && (
                  <div className="v07-scroll-banner" role="status">
                    <span>Você está lendo mensagens anteriores · {unreadMessages} nova(s) atualização(ões)</span>
                    <button onClick={jumpConversationToBottom}>↓ Ir para o final</button>
                  </div>
                )}
              </section>

              <div className="bottom-area">
                {error && <ErrorBanner message={error} dismiss={() => setError('')} />}
                {failedDraft && !working && (
                  <button
                    className="quiet-link"
                    onClick={() => {
                      setDraft(failedDraft);
                      setFailedDraft('');
                    }}
                  >
                    Retomar como nova solicitação
                  </button>
                )}

                <div
                  className={'composer' + (dragOver ? ' drag-over' : '')}
                  onDragOver={e => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={e => {
                    e.preventDefault();
                    setDragOver(false);
                    if (e.dataTransfer?.files?.length) void handleFilesUpload(e.dataTransfer.files);
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    style={{ display: 'none' }}
                    aria-label="Selecionar arquivos para anexar"
                    onChange={e => {
                      if (e.target.files?.length) void handleFilesUpload(e.target.files);
                      e.target.value = '';
                    }}
                  />

                  {attachments.length > 0 && (
                    <div className="v07-attach-chips">
                      {attachments.map(a => (
                        <span className="v07-attach-chip" key={a.path} title={a.warning || a.path}>
                          {a.src && <img src={a.src} alt={a.name} />}
                          <span>{a.name}</span>
                          <small>{a.processingScope === 'local-only' ? 'Local' : 'Enviado'}</small>
                          <button aria-label={'Remover ' + a.name} onClick={() => setAttachments(xs => xs.filter(x => x.path !== a.path))}>
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  {attachOpen && (
                    <div className="v05-attach-form">
                      <input
                        aria-label="Caminho relativo do anexo"
                        placeholder="caminho relativo dentro do projeto"
                        value={attachmentPath}
                        onChange={e => setAttachmentPath(e.target.value)}
                      />
                      <button
                        onClick={() => {
                          const path = attachmentPath.trim();
                          if (path && attachments.length < 4 && !attachments.some(x => x.path === path)) {
                            setAttachments(xs => [...xs, { path, name: path.split(/[\\/]/).at(-1) || path, kind: 'workspace', processingScope: 'sent-with-prompt' }]);
                          }
                          setAttachmentPath('');
                          setAttachOpen(false);
                        }}
                      >
                        Anexar caminho
                      </button>
                      <button onClick={() => fileInputRef.current?.click()}>Escolher do PC…</button>
                      <button onClick={() => setAttachOpen(false)}>Fechar</button>
                    </div>
                  )}

                  <div className="v07-composer-input-row">
                    <button
                      type="button"
                      className="icon-btn v07-plus-btn"
                      aria-label="Anexar arquivo"
                      title="Anexar arquivo (seletor, arraste ou Ctrl+V)"
                      disabled={working}
                      onClick={() => fileInputRef.current?.click()}
                      onContextMenu={e => {
                        e.preventDefault();
                        setAttachOpen(v => !v);
                      }}
                    >
                      <Icon name="plus" size={17} />
                    </button>
                    <textarea
                      ref={draftRef}
                      aria-label="Mensagem para o Kutter"
                      rows={2}
                      placeholder="Descreva uma tarefa ou faça uma pergunta…"
                      value={draft}
                      onChange={e => setDraft(e.target.value)}
                      onPaste={e => {
                        const files = Array.from(e.clipboardData?.files || []);
                        if (files.length) {
                          e.preventDefault();
                          void handleFilesUpload(files);
                        }
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void send();
                        }
                      }}
                      maxLength={20000}
                    />
                  </div>

                  <div className="composer-controls">
                    <div className="composer-controls-left">
                      <label className="compact-field">
                        <span>Provedor</span>
                        <select
                          aria-label="Provedor"
                          value={provider}
                          onChange={e => {
                            clearContextEstimate();
                            setProvider(e.target.value);
                            setModel('');
                            setEffort('');
                          }}
                          disabled={loadingModels}
                        >
                          <option value="">Provedor</option>
                          {providers.map(x => (
                            <option key={x.id} value={x.id}>
                              {x.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="compact-field model-field">
                        <span>Modelo</span>
                        <select
                          aria-label="Modelo"
                          value={model}
                          onChange={e => {
                            clearContextEstimate();
                            setModel(e.target.value);
                            setEffort('');
                          }}
                          disabled={!provider || loadingModels}
                        >
                          <option value="">Modelo</option>
                          {providerModels.map(x => (
                            <option key={x.id} value={x.id} disabled={!x.online}>
                              {x.label}
                              {x.online ? '' : ' · offline'}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="compact-field effort-field">
                        <span>Thinking</span>
                        <select aria-label="Thinking" value={effort} onChange={e => setEffort(e.target.value)} disabled={!selected?.thinkingSupported}>
                          <option value="">{selected?.thinkingSupported ? 'Thinking: Padrão' : 'Thinking: N/D'}</option>
                          {selected?.effortLevels.map(level => (
                            <option key={level} value={level}>
                              {(
                                {
                                  none: 'Desligado',
                                  minimal: 'Mínimo',
                                  low: 'Baixo',
                                  medium: 'Médio',
                                  high: 'Alto',
                                  xhigh: 'Extra alto',
                                  max: 'Máximo',
                                  thinking: 'Ativado'
                                } as Record<string, string>
                              )[level] || level}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="composer-controls-right">
                      <div className="v07-ctx-wrap">
                        <button
                          type="button"
                          className={'v07-token-pill level-' + contextBarLevel}
                          data-context-pill="1"
                          data-model-id={selected?.id || ''}
                          data-context-source={selected?.contextSource || 'unavailable'}
                          aria-label="Janela de contexto"
                          onClick={() => {
                            setInspectorTab('context');
                            setInspectorOpen(true);
                          }}
                        >
                          <span className="v07-ctx-text">
                            {!selected
                              ? 'Escolha um modelo'
                              : contextCapacity != null
                              ? `${contextUsed != null ? '≈ ' + contextUsed.toLocaleString('pt-BR') : 'N/D'} / ${contextCapacity.toLocaleString('pt-BR')} tokens`
                              : `${contextUsed != null ? '≈ ' + contextUsed.toLocaleString('pt-BR') : 'N/D'} / N/D`}
                          </span>
                          {selected && contextPercent != null && (
                            <span className="v07-ctx-pct">
                              {contextPercent >= 10
                                ? Math.round(contextPercent)
                                : contextPercent.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}
                              %
                            </span>
                          )}
                          {selected && contextRemaining != null && contextRemaining < 0 && (
                            <span className="v07-ctx-rem">
                              {'excesso ≈ ' + Math.abs(contextRemaining).toLocaleString('pt-BR')}
                            </span>
                          )}
                          {selected && contextCapacity != null && (
                            <span className="v07-ctx-bar" aria-hidden="true">
                              <span
                                className={'v07-ctx-bar-fill ' + contextBarLevel}
                                style={{
                                  width:
                                    contextPercent == null
                                      ? '0%'
                                      : Math.min(100, Math.max(contextPercent > 0 ? 2 : 0, contextPercent)) + '%'
                                }}
                              />
                            </span>
                          )}
                        </button>

                        <div className="v07-ctx-popover" role="tooltip">
                          <div className="v07-ctx-pop-head">
                            <strong>Janela de contexto</strong>
                            <span>
                              {!selected
                                ? 'N/D'
                                : contextCapacity != null
                                ? `${contextUsed != null ? '≈ ' + contextUsed.toLocaleString('pt-BR') : 'N/D'} / ${contextCapacity.toLocaleString('pt-BR')}`
                                : contextUsed != null
                                ? `≈ ${contextUsed.toLocaleString('pt-BR')} / N/D`
                                : 'N/D'}
                            </span>
                          </div>
                          <div className="v07-ctx-pop-track" aria-hidden="true">
                            <span
                              className={'v07-ctx-bar-fill ' + contextBarLevel}
                              style={{
                                width:
                                  !selected || contextPercent == null
                                    ? '0%'
                                    : Math.min(100, Math.max(contextPercent > 0 ? 2 : 0, contextPercent)) + '%'
                              }}
                            />
                          </div>
                          {selected ? (
                            <div className="v07-ctx-pop-meta">
                              <div>
                                {contextPercent != null
                                  ? `${
                                      contextPercent >= 10
                                        ? Math.round(contextPercent)
                                        : contextPercent.toLocaleString('pt-BR', { maximumFractionDigits: 1 })
                                    }% utilizado`
                                  : 'Capacidade não anunciada'}
                                {contextRemaining != null
                                  ? contextRemaining >= 0
                                    ? ` · restante ≈ ${contextRemaining.toLocaleString('pt-BR')} tokens`
                                    : ` · excesso ≈ ${Math.abs(contextRemaining).toLocaleString('pt-BR')} tokens`
                                  : ''}
                              </div>
                              <div>Fonte: {contextSourceLabel(selected.contextSource)}</div>
                              <div>
                                Envio: {contextUsed != null ? '≈ ' + contextUsed.toLocaleString('pt-BR') : 'N/D'}
                                {contextPlanningTokens != null && contextPlanningTokens !== contextUsed
                                  ? ` · Planejamento: ≈ ${contextPlanningTokens.toLocaleString('pt-BR')}`
                                  : ''}
                              </div>
                            </div>
                          ) : (
                            <div className="v07-ctx-pop-meta">
                              <div>Selecione um provedor e modelo para ver a capacidade e o uso estimado.</div>
                            </div>
                          )}
                          <div className="v07-ctx-pop-foot">Clique para abrir o Context Inspector</div>
                        </div>
                      </div>

                      <button
                        type="button"
                        className="icon-btn"
                        title="Anexar caminho do projeto"
                        aria-label="Anexar caminho do projeto"
                        onClick={() => setAttachOpen(v => !v)}
                      >
                        <Icon name="file" size={15} />
                      </button>
                      <button type="button" className="icon-btn" title="Ferramentas manuais" aria-label="Ferramentas" onClick={() => setPanel('tools')}>
                        <Icon name="tools" size={16} />
                      </button>
                      {working ? (
                        <button type="button" className="send-btn" title="Cancelar execução" aria-label="Cancelar execução" disabled={!job} onClick={() => void cancelChat()}>
                          ■
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="send-btn"
                          title="Enviar mensagem"
                          aria-label="Enviar mensagem"
                          disabled={!draft.trim() || !selected?.online || !workspace}
                          onClick={() => void send()}
                        >
                          <Icon name="arrow-up" size={16} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="composer-foot">
                  <div className="v07-foot-left">
                    <button
                      type="button"
                      className="workspace-pill"
                      title={workspace || 'Selecione pasta'}
                      aria-label="Selecionar pasta do projeto"
                      disabled={working}
                      onClick={() => void chooseFolder()}
                    >
                      <Icon name="folder" size={13} />
                      <span>{folderName(workspace)}</span>
                      <Icon name="chevron-down" size={12} />
                    </button>
                    <span className={'v07-route-status' + (routeOnline ? ' online' : '')}>
                      {routeOnline ? '● Online' : '● Offline'}
                    </span>
                    <button
                      type="button"
                      className="icon-btn v07-refresh-btn"
                      title="Atualizar catálogo"
                      aria-label="Atualizar modelos"
                      disabled={loadingModels}
                      onClick={() => void refreshModels()}
                    >
                      <Icon name="refresh" size={12} />
                    </button>
                  </div>

                  <div className="v07-foot-right">
                    <select
                      className="v07-foot-pill"
                      aria-label="Modo"
                      value={execution.mode}
                      disabled={working || executionSaving}
                      onChange={e => void changeExecution({ ...execution, mode: e.target.value })}
                    >
                      {modes.map(([v, t]) => (
                        <option key={v} value={v}>
                          {t}
                        </option>
                      ))}
                    </select>
                    <select
                      className={'v07-foot-pill perm-' + execution.permission}
                      aria-label="Permissões"
                      value={execution.permission}
                      disabled={working || executionSaving}
                      onChange={e => void changeExecution({ ...execution, permission: e.target.value })}
                    >
                      {permissions.map(([v, t]) => (
                        <option key={v} value={v}>
                          {t}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className={'v07-exp-pill' + (showExperimental ? ' active' : '')}
                      aria-label={showExperimental ? 'Apenas rotas do plano' : 'Exibir rotas experimentais'}
                      onClick={() => {
                        clearContextEstimate();
                        setShowExperimental(!showExperimental);
                        setProvider('');
                        setModel('');
                        setEffort('');
                      }}
                    >
                      {showExperimental ? 'Rotas do plano' : 'Experimentais'}
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}

          {panel === 'projects' && config && (
            <ProjectsHubV07
              rpc={rpc}
              config={config}
              currentWorkspace={workspace}
              sessionsCountByWorkspace={sessionsCountByWorkspace}
              models={models}
              onSelectWorkspace={path => {
                setWorkspace(path);
                setSession(null);
                setMessages([]);
                setPanel('conversation');
              }}
              onChooseFolder={() => void chooseFolder()}
              onConfigChange={setConfig}
            />
          )}

          {(panel === 'prompts' || panel === 'skills' || panel === 'agents') && (
            <StudioV05
              key={panel + ':' + (session?.id ?? workspace)}
              kind={panel}
              rpc={rpc}
              sessionId={session?.id ?? null}
              workspace={workspace}
              model={model}
              models={models}
              onSession={() => setPanel('conversation')}
              onChange={() => setInspectorRevision(n => n + 1)}
            />
          )}

          {['learning', 'automations', 'mcp', 'memory'].includes(panel) && (
            <IntegrationV05
              key={panel + ':' + (session?.id ?? workspace)}
              kind={panel}
              rpc={rpc}
              sessionId={session?.id ?? null}
              workspace={workspace}
              models={models}
              onChange={() => setInspectorRevision(n => n + 1)}
            />
          )}

          {panel === 'settings' && config && (
            <SettingsV07
              rpc={rpc}
              config={config}
              section={settingsSection}
              onSectionChange={setSettingsSection}
              models={models}
              liveCount={liveCount}
              selectedModel={model}
              execution={execution}
              working={working}
              executionSaving={executionSaving}
              onExecutionChange={next => void changeExecution(next)}
              onConfigChange={nextCfg => {
                setConfig(nextCfg);
                setTheme(nextCfg.profile.theme);
              }}
              onRefreshModels={() => void refreshModels()}
              onOpenWizard={() => setShowWizard(true)}
              onNavigate={p => setPanel(p as Panel)}
              onChooseFolder={() => void chooseFolder()}
              workspace={workspace}
              status={status}
            />
          )}

          {panel === 'tools' && (
            <section className="detail-panel">
              <div className="detail-heading">
                <div className="detail-heading-icon">
                  <Icon name="tools" size={23} />
                </div>
                <div>
                  <h1>Ferramentas</h1>
                  <p>Ferramentas isoladas por projeto, com autorização explícita para ações de escrita e testes.</p>
                </div>
              </div>
              {error && <ErrorBanner message={error} dismiss={() => setError('')} />}
              <div className="detail-card">
                <label>
                  Ferramenta
                  <select value={tool} onChange={e => setTool(e.target.value)}>
                    <option value="read_file">Ler arquivo</option>
                    <option value="search_text">Pesquisar texto</option>
                    <option value="write_file">Criar arquivo (aprovação)</option>
                    <option value="run_test">Executar testes npm (aprovação)</option>
                    <option value="git_diff">Ver diff Git</option>
                  </select>
                </label>
                {!['run_test', 'git_diff'].includes(tool) && (
                  <label>
                    {tool === 'search_text' ? 'Texto procurado' : 'Caminho relativo ao projeto'}
                    <input value={toolPath} onChange={e => setToolPath(e.target.value)} placeholder={tool === 'search_text' ? 'Pesquisar…' : 'src/arquivo.ts'} />
                  </label>
                )}
                {tool === 'write_file' && (
                  <label>
                    Conteúdo do arquivo
                    <textarea rows={5} value={toolText} onChange={e => setToolText(e.target.value)} />
                  </label>
                )}
                <button className="action-btn" onClick={() => void prepareTool()}>
                  Executar ferramenta
                </button>
                <pre className="tool-output">{toolOutput || 'Os resultados aparecerão aqui.'}</pre>
              </div>
            </section>
          )}
        </main>

        {inspectorOpen && panel === 'conversation' && (
          <div
            className="v05-resizer"
            role="separator"
            aria-label="Redimensionar Inspector"
            aria-orientation="vertical"
            tabIndex={0}
            onPointerDown={e => resize('right', e)}
            onKeyDown={e => handleResizeKey('right', e)}
          />
        )}

        {inspectorOpen && panel === 'conversation' && (
          <aside className="inspector-drawer" aria-label="Kutter Inspector">
            <InspectorV04
              key={session?.id ?? 'none'}
              rpc={rpc}
              sessionId={session?.id ?? null}
              workspace={session?.workspace || workspace}
              draft={draft}
              selectedModel={selected}
              effort={effort}
              initialTab={inspectorTab}
              onTabChange={setInspectorTab}
              refreshKey={inspectorRevision}
              selectedEventId={selectedEventId}
              running={working}
              expandedEventIds={expandedEventIds}
              onToggleExpand={id => setExpandedEventIds(prev => ({ ...prev, [id]: !prev[id] }))}
              filters={inspectorFilters}
              onFiltersChange={setInspectorFilters}
              openFilePaths={openFilePaths}
              activeFilePath={activeFilePath}
              onOpenFilesChange={(paths, active) => {
                setOpenFilePaths(paths);
                setActiveFilePath(active);
              }}
              onNavigate={p => setPanel(p as Panel)}
              onClose={() => setInspectorOpen(false)}
              onPreview={asset => {
                setInspectedAsset(asset);
                setAssetSession(session?.id ?? null);
                setInspectorRevision(n => n + 1);
              }}
            />
          </aside>
        )}
      </div>

      {showWizard && config && (
        <OnboardingWizardV07
          rpc={rpc}
          config={config}
          workspace={workspace}
          onApplied={nextCfg => {
            setConfig(nextCfg);
            setTheme(nextCfg.profile.theme);
            setShowWizard(false);
            void refreshModels(nextCfg.models.defaultModel);
          }}
          onSkip={() => {
            try {
              localStorage.setItem('kutter-v07-wizard-dismissed', '1');
            } catch {}
            setShowWizard(false);
          }}
        />
      )}

      {paletteOpen && (
        <UniversalSearchModalV07
          rpc={rpc}
          sessionId={session?.id ?? null}
          workspace={workspace}
          onClose={() => setPaletteOpen(false)}
          onOpenSession={id => {
            const found = sessions.find(s => s.id === id);
            if (found) void selectSession(found);
          }}
          onOpenPanel={p => setPanel(p as Panel)}
          onOpenWorkspace={path => {
            setWorkspace(path);
            setSession(null);
            setMessages([]);
            setPanel('conversation');
          }}
          onNewSession={resetConversation}
        />
      )}

      {folderPicker && (
        <div className="modal-layer">
          <div className="approval-modal" role="dialog" aria-label="Selecionar pasta autorizada">
            <h2>Pasta do projeto</h2>
            <p>Raízes locais autorizadas na inicialização.</p>
            {folderRoots.map(r => (
              <button key={r} className="studio-history" onClick={() => void browseFolder(r)}>
                {r}
              </button>
            ))}
            <input aria-label="Caminho da pasta" value={folderInput} onChange={e => setFolderInput(e.target.value)} />
            <button onClick={() => void browseFolder(folderInput)}>Navegar</button>
            <div style={{ maxHeight: 240, overflow: 'auto' }}>
              {folderPicker.directories.map(d => (
                <button key={d.path} className="studio-history" onClick={() => void browseFolder(d.path)}>
                  {d.name}
                </button>
              ))}
            </div>
            <div className="modal-actions">
              <button onClick={() => setFolderPicker(null)}>Cancelar</button>
              <button className="action-btn" onClick={() => void acceptFolder()}>
                Usar pasta
              </button>
            </div>
          </div>
        </div>
      )}

      {approval && (
        <div className="modal-layer">
          <div className="approval-modal" role="dialog" aria-label="Confirmar ferramenta">
            <h2>Autorizar ação</h2>
            <p>{approval.description}</p>
            <div className="modal-actions">
              <button onClick={() => void decideTool(false)}>Negar</button>
              <button className="action-btn" onClick={() => void decideTool(true)}>
                Aprovar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Kutter />);
