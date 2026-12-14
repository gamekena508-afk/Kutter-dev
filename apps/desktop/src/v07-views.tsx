import React, { useEffect, useState } from 'react';

type Rpc = (method: string, params?: Record<string, unknown>) => Promise<any>;

export interface CentralConfig {
  schemaVersion: 2;
  onboardingCompleted: boolean;
  onboardingMode: 'manual' | 'auto' | 'assisted' | null;
  profile: {
    userName: string;
    assistantName: string;
    language: string;
    theme: 'dark' | 'light' | 'system';
    communicationStyle: string;
    personalInstructions: string;
    autonomyLevel: 'ask' | 'edits' | 'auto' | 'readonly';
  };
  projects: Array<{
    id: string;
    name: string;
    path: string;
    description: string;
    preferredModel: string;
    mode: string;
    permission: string;
    instructions: string;
    pinnedFiles: string[];
    enabledSkills: string[];
    enabledAgents: string[];
    memoryScope: 'isolated' | 'shared';
    archived?: boolean;
    updatedAt?: string;
  }>;
  providers: Array<{
    id: string;
    name: string;
    kind: 'noni' | 'openai-compatible' | 'ollama' | 'gemini' | 'custom';
    baseUrl: string;
    enabled: boolean;
    secretRef?: string;
    defaultModel?: string;
  }>;
  models: {
    defaultModel: string;
    showExperimental: boolean;
    activePlanId: string;
    plans: Array<{
      id: string;
      name: string;
      description?: string;
      roles: {
        orchestrator: string;
        executor: string;
        reviewer: string;
        vision: string;
        research: string;
        fallback: string;
      };
    }>;
  };
  agents: Array<{
    id: string;
    name: string;
    role: string;
    model: string;
    instructions: string;
    skills: string[];
    tools: string[];
    permission: string;
    maxSteps: number;
    maxBudgetUsd: number | null;
    acceptanceCriteria: string;
    enabled: boolean;
    archived?: boolean;
  }>;
  permissions: {
    defaultMode: string;
    defaultPermission: string;
    allowShell: boolean;
  };
  memory: {
    defaultScope: 'global' | 'personal' | 'project' | 'agent';
    shareGlobalWithProjects: boolean;
  };
  ui: {
    compactComposer: boolean;
    showTokenEstimate: boolean;
  };
}

export function OnboardingWizardV07({
  rpc,
  config,
  workspace,
  onApplied,
  onSkip
}: {
  rpc: Rpc;
  config: CentralConfig;
  workspace: string;
  onApplied: (cfg: CentralConfig) => void;
  onSkip: () => void;
}) {
  const [mode, setMode] = useState<'manual' | 'auto' | 'assisted' | null>(null);
  const [userName, setUserName] = useState(config.profile.userName === 'Usuário' ? '' : config.profile.userName);
  const [assistantName, setAssistantName] = useState(config.profile.assistantName || 'Kutter');
  const [theme, setTheme] = useState<'dark' | 'light' | 'system'>(config.profile.theme || 'dark');
  const [language, setLanguage] = useState(config.profile.language || 'pt-BR');
  const [customUrl, setCustomUrl] = useState('');
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<any>(null);
  const [projectName, setProjectName] = useState(workspace.split(/[\\/]/).at(-1) || 'Meu Projeto');
  const [assistedGoal, setAssistedGoal] = useState('Desenvolvimento de software com revisão rigorosa');
  const [proposal, setProposal] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function runDiscover() {
    setDiscovering(true);
    setError('');
    try {
      const res = await rpc('config.discover', { checkRouter: true, checkOllama: true, checkClis: true, customBaseUrl: customUrl.trim() });
      setDiscovered(res);
    } catch (e) {
      setError(String(e));
    } finally {
      setDiscovering(false);
    }
  }

  function buildProposal() {
    const onlineProviders = (discovered?.services || [])
      .filter((s: any) => s.available)
      .map((s: any) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        baseUrl: s.baseUrl,
        enabled: true,
        defaultModel: s.sampleModels?.[0] || ''
      }));
    const firstModel = onlineProviders.find((p: any) => p.defaultModel)?.defaultModel || config.models.defaultModel || '';
    setProposal({
      profile: {
        userName: userName.trim() || 'Usuário',
        assistantName: assistantName.trim() || 'Kutter',
        language,
        theme,
        communicationStyle: assistedGoal
      },
      providers: onlineProviders.length ? onlineProviders : config.providers,
      models: { ...config.models, defaultModel: firstModel },
      projects: workspace
        ? [
            {
              id: 'initial-project',
              name: projectName.trim() || 'Projeto Atual',
              path: workspace,
              description: 'Cadastrado na primeira inicialização (referência direta sem cópia).',
              preferredModel: firstModel,
              mode: 'orchestrate',
              permission: 'ask',
              instructions: '',
              pinnedFiles: [],
              enabledSkills: [],
              enabledAgents: ['orchestrator', 'executor', 'reviewer'],
              memoryScope: 'isolated'
            }
          ]
        : config.projects
    });
  }

  async function applySetup(patch: Record<string, unknown>, selectedMode: 'manual' | 'auto' | 'assisted') {
    setBusy(true);
    setError('');
    try {
      const res = await rpc('config.update', {
        patch: { ...patch, onboardingCompleted: true, onboardingMode: selectedMode },
        reason: 'onboarding:' + selectedMode
      });
      onApplied(res.config);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-layer">
      <div className="v07-wizard-modal" role="dialog" aria-label="Bem-vindo ao Kutter">
        <div className="v07-wizard-head">
          <div className="v07-wizard-brand">
            <span className="brand-mark" style={{ width: 34, height: 34, fontSize: 20 }}>K</span>
            <div>
              <h2>Bem-vindo ao Kutter</h2>
              <p>Sua inteligência. Seus projetos. Suas regras. Como deseja configurar seu ambiente?</p>
            </div>
          </div>
          <button className="subtle-action" onClick={onSkip}>
            Configurar depois
          </button>
        </div>
        {error && (
          <p role="alert" className="studio-error">
            {error}
          </p>
        )}

        <div className="v07-card-grid">
          <button className={'v07-card ' + (mode === 'manual' ? 'selected' : '')} onClick={() => setMode('manual')}>
            <strong>Configuração manual</strong>
            <small>Escolha seu nome, idioma, tema, provedores e projeto diretamente.</small>
          </button>
          <button
            className={'v07-card ' + (mode === 'auto' ? 'selected' : '')}
            onClick={() => {
              setMode('auto');
              void runDiscover();
            }}
          >
            <strong>Configuração automática</strong>
            <small>Descubra serviços locais autorizados (router, Ollama, CLIs) e importe modelos.</small>
          </button>
          <button className={'v07-card ' + (mode === 'assisted' ? 'selected' : '')} onClick={() => setMode('assisted')}>
            <strong>Configuração assistida por IA</strong>
            <small>Responda poucas perguntas, revise a proposta gerada e aprove antes de aplicar.</small>
          </button>
        </div>

        {mode && (
          <div className="inspector-stack" style={{ marginTop: 14 }}>
            <label className="studio-label">
              Como deseja ser chamado?
              <input value={userName} onChange={e => setUserName(e.target.value)} placeholder="Seu nome ou apelido" />
            </label>
            <div className="v07-cli-row">
              <label className="studio-label" style={{ flex: 1 }}>
                Nome do assistente
                <input value={assistantName} onChange={e => setAssistantName(e.target.value)} />
              </label>
              <label className="studio-label" style={{ flex: 1 }}>
                Tema
                <select value={theme} onChange={e => setTheme(e.target.value as 'dark' | 'light' | 'system')}>
                  <option value="dark">Escuro</option>
                  <option value="light">Claro</option>
                  <option value="system">Sistema</option>
                </select>
              </label>
              <label className="studio-label" style={{ flex: 1 }}>
                Idioma
                <select value={language} onChange={e => setLanguage(e.target.value)}>
                  <option value="pt-BR">Português (BR)</option>
                  <option value="en-US">English</option>
                  <option value="es">Español</option>
                </select>
              </label>
            </div>

            {mode !== 'manual' && (
              <>
                <label className="studio-label">
                  Endpoint adicional compatível com OpenAI (opcional)
                  <input value={customUrl} onChange={e => setCustomUrl(e.target.value)} placeholder="http://127.0.0.1:8080" />
                </label>
                <div className="v07-cli-row">
                  <button disabled={discovering} onClick={() => void runDiscover()}>
                    {discovering ? 'Verificando serviços autorizados…' : 'Verificar serviços locais autorizados'}
                  </button>
                </div>
                {discovered && (
                  <pre className="v05-code">
                    {JSON.stringify(
                      {
                        servicos: discovered.services.map((s: any) => ({
                          nome: s.name,
                          online: s.available,
                          modelos: s.modelsCount,
                          amostra: s.sampleModels.slice(0, 4)
                        })),
                        clis: discovered.clis
                      },
                      null,
                      2
                    )}
                  </pre>
                )}
              </>
            )}

            {mode === 'assisted' && (
              <>
                <label className="studio-label">
                  Qual seu foco principal com o Kutter?
                  <input value={assistedGoal} onChange={e => setAssistedGoal(e.target.value)} />
                </label>
                <label className="studio-label">
                  Nome para cadastrar a pasta atual como projeto ({workspace || 'nenhuma pasta'})
                  <input value={projectName} onChange={e => setProjectName(e.target.value)} />
                </label>
                <button className="subtle-action" onClick={buildProposal}>
                  Gerar proposta de configuração para revisão
                </button>
                {proposal && (
                  <div className="context-piece">
                    <strong>Proposta pronta — revise antes de aprovar</strong>
                    <pre className="v05-code">{JSON.stringify(proposal, null, 2)}</pre>
                    <button className="action-btn" disabled={busy} onClick={() => void applySetup(proposal, 'assisted')}>
                      Aprovar e aplicar configuração
                    </button>
                  </div>
                )}
              </>
            )}

            {mode !== 'assisted' && (
              <div className="modal-actions">
                <button
                  className="action-btn"
                  disabled={busy}
                  onClick={() => {
                    const onlineProviders = (discovered?.services || [])
                      .filter((s: any) => s.available)
                      .map((s: any) => ({
                        id: s.id,
                        name: s.name,
                        kind: s.kind,
                        baseUrl: s.baseUrl,
                        enabled: true,
                        defaultModel: s.sampleModels?.[0] || ''
                      }));
                    void applySetup(
                      {
                        profile: { userName: userName.trim() || 'Usuário', assistantName: assistantName.trim() || 'Kutter', language, theme },
                        ...(onlineProviders.length ? { providers: onlineProviders } : {})
                      },
                      mode
                    );
                  }}
                >
                  {busy ? 'Salvando…' : 'Concluir configuração'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function ProjectsHubV07({
  rpc,
  config,
  currentWorkspace,
  sessionsCountByWorkspace,
  models,
  onSelectWorkspace,
  onChooseFolder,
  onConfigChange
}: {
  rpc: Rpc;
  config: CentralConfig;
  currentWorkspace: string;
  sessionsCountByWorkspace: Record<string, number>;
  models: Array<{ id: string; label: string; online: boolean }>;
  onSelectWorkspace: (path: string) => void;
  onChooseFolder: () => void;
  onConfigChange: (cfg: CentralConfig) => void;
}) {
  const activeProjects = config.projects.filter(p => !p.archived);
  const [selectedId, setSelectedId] = useState<string>(activeProjects[0]?.id || '');
  const current = activeProjects.find(p => p.id === selectedId) || null;
  const [name, setName] = useState('');
  const [path, setPath] = useState(currentWorkspace);
  const [description, setDescription] = useState('');
  const [preferredModel, setPreferredModel] = useState('');
  const [mode, setMode] = useState('orchestrate');
  const [permission, setPermission] = useState('ask');
  const [instructions, setInstructions] = useState('');
  const [pinnedFiles, setPinnedFiles] = useState('');
  const [memoryScope, setMemoryScope] = useState<'isolated' | 'shared'>('isolated');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (current) {
      setName(current.name);
      setPath(current.path);
      setDescription(current.description || '');
      setPreferredModel(current.preferredModel || '');
      setMode(current.mode || 'orchestrate');
      setPermission(current.permission || 'ask');
      setInstructions(current.instructions || '');
      setPinnedFiles((current.pinnedFiles || []).join(', '));
      setMemoryScope(current.memoryScope || 'isolated');
    }
  }, [selectedId]);

  function startNew() {
    setSelectedId('');
    setName(currentWorkspace.split(/[\\/]/).at(-1) || '');
    setPath(currentWorkspace);
    setDescription('');
    setPreferredModel('');
    setMode('orchestrate');
    setPermission('ask');
    setInstructions('');
    setPinnedFiles('');
    setMemoryScope('isolated');
  }

  async function save() {
    setBusy(true);
    setError('');
    try {
      const res = await rpc('projects.upsert', {
        project: {
          ...(selectedId ? { id: selectedId } : {}),
          name: name.trim(),
          path: path.trim(),
          description: description.trim(),
          preferredModel,
          mode,
          permission,
          instructions,
          pinnedFiles: pinnedFiles
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
          memoryScope
        }
      });
      onConfigChange(res.config);
      if (res.project?.id) setSelectedId(res.project.id);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function archive() {
    if (!selectedId) return;
    setBusy(true);
    setError('');
    try {
      const res = await rpc('projects.archive', { id: selectedId, archived: true });
      onConfigChange(res.config);
      startNew();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="studio-page">
      <h2>Projetos</h2>
      <p className="studio-caption">
        Gerencie ambientes de trabalho por referência às pastas originais — o Kutter nunca copia seus arquivos para dentro do harness.
      </p>
      {error && (
        <p role="alert" className="studio-error">
          {error}
        </p>
      )}
      <div className="studio-layout">
        <nav className="studio-nav">
          <button className={!selectedId ? 'active' : ''} onClick={startNew}>
            ＋ Cadastrar projeto
          </button>
          {activeProjects.map(p => (
            <button key={p.id} className={selectedId === p.id ? 'active' : ''} onClick={() => setSelectedId(p.id)}>
              {p.name}
              <small>
                {sessionsCountByWorkspace[p.path] || 0} sessões · {p.permission}
              </small>
            </button>
          ))}
        </nav>
        <section className="studio-detail">
          <h3>{selectedId ? 'Editar projeto' : 'Novo projeto'}</h3>
          <label className="studio-label">
            Nome do projeto
            <input value={name} onChange={e => setName(e.target.value)} placeholder="Ex.: Meu App" />
          </label>
          <label className="studio-label">
            Pasta de trabalho (referência original)
            <div className="v07-cli-row">
              <input value={path} onChange={e => setPath(e.target.value)} placeholder="C:\caminho\do\projeto" />
              <button onClick={onChooseFolder}>Escolher pasta</button>
            </div>
          </label>
          <label className="studio-label">
            Descrição
            <input value={description} onChange={e => setDescription(e.target.value)} placeholder="Resumo curto do projeto" />
          </label>
          <div className="v07-cli-row">
            <label className="studio-label" style={{ flex: 1 }}>
              Modelo preferencial
              <select value={preferredModel} onChange={e => setPreferredModel(e.target.value)}>
                <option value="">Usar padrão global</option>
                {models.map(m => (
                  <option key={m.id} value={m.id}>
                    {m.label} {m.online ? '' : '· offline'}
                  </option>
                ))}
              </select>
            </label>
            <label className="studio-label" style={{ flex: 1 }}>
              Modo padrão
              <select value={mode} onChange={e => setMode(e.target.value)}>
                <option value="orchestrate">Orquestrar</option>
                <option value="execute">Executar</option>
                <option value="plan">Planejar</option>
                <option value="review">Revisar</option>
                <option value="research">Pesquisar</option>
              </select>
            </label>
            <label className="studio-label" style={{ flex: 1 }}>
              Permissão
              <select value={permission} onChange={e => setPermission(e.target.value)}>
                <option value="ask">Pedir permissão</option>
                <option value="edits">Aceitar edições</option>
                <option value="auto">Automático no escopo</option>
                <option value="readonly">Somente leitura</option>
              </select>
            </label>
          </div>
          <label className="studio-label">
            Escopo de memória
            <select value={memoryScope} onChange={e => setMemoryScope(e.target.value as 'isolated' | 'shared')}>
              <option value="isolated">Isolada no projeto</option>
              <option value="shared">Compartilhada mediante autorização</option>
            </select>
          </label>
          <label className="studio-label">
            Arquivos importantes fixados (separados por vírgula)
            <input value={pinnedFiles} onChange={e => setPinnedFiles(e.target.value)} placeholder="README.md, package.json" />
          </label>
          <label className="studio-label">
            Instruções específicas do projeto
            <textarea rows={4} value={instructions} onChange={e => setInstructions(e.target.value)} />
          </label>
          <div className="studio-actions">
            <button className="action-btn" disabled={busy || !name.trim() || !path.trim()} onClick={() => void save()}>
              {busy ? 'Salvando…' : 'Salvar projeto'}
            </button>
            {current && (
              <>
                <button className="subtle-action" onClick={() => onSelectWorkspace(current.path)}>
                  Abrir pasta na conversa
                </button>
                <button className="subtle-action" disabled={busy} onClick={() => void archive()}>
                  Arquivar projeto
                </button>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

export function UniversalSearchModalV07({
  rpc,
  sessionId,
  workspace,
  onClose,
  onOpenSession,
  onOpenPanel,
  onOpenWorkspace,
  onNewSession
}: {
  rpc: Rpc;
  sessionId: string | null;
  workspace: string;
  onClose: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenPanel: (panel: string) => void;
  onOpenWorkspace: (path: string) => void;
  onNewSession: () => void;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<any>(null);
  const [loading, setLoading] = useState(false);

  const commands = [
    { id: 'new-session', label: 'Nova sessão', run: onNewSession },
    { id: 'projects', label: 'Abrir Projetos', run: () => onOpenPanel('projects') },
    { id: 'agents', label: 'Abrir Agentes', run: () => onOpenPanel('agents') },
    { id: 'prompts', label: 'Abrir Prompt Studio', run: () => onOpenPanel('prompts') },
    { id: 'skills', label: 'Abrir Skill Studio', run: () => onOpenPanel('skills') },
    { id: 'memory', label: 'Abrir Memória', run: () => onOpenPanel('memory') },
    { id: 'learning', label: 'Abrir Evolution', run: () => onOpenPanel('learning') },
    { id: 'mcp', label: 'Abrir Integrações (MCP / Plugins)', run: () => onOpenPanel('mcp') },
    { id: 'settings', label: 'Abrir Configurações', run: () => onOpenPanel('settings') }
  ].filter(c => !query.trim() || c.label.toLocaleLowerCase('pt-BR').includes(query.trim().toLocaleLowerCase('pt-BR')));

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await rpc('search.universal', { query, sessionId, workspace });
        if (!cancelled) setResults(res);
      } catch {
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 140);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, sessionId, workspace]);

  return (
    <div className="v07-palette-backdrop" role="dialog" aria-label="Pesquisa universal" onClick={onClose}>
      <div className="v07-palette" onClick={e => e.stopPropagation()}>
        <input
          className="v07-palette-input"
          autoFocus
          aria-label="Pesquisar arquivos, código, projetos, sessões, Skills, agentes e comandos"
          placeholder="Pesquisar arquivos, código, projetos, sessões, Skills, prompts, agentes ou comandos… (Esc fecha)"
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape') onClose();
          }}
        />
        <div className="v07-palette-body">
          {loading && <small className="inspector-muted">Pesquisando…</small>}

          {commands.length > 0 && (
            <div className="v07-palette-section">
              <h4>Comandos rápidos</h4>
              {commands.map(c => (
                <button
                  key={c.id}
                  className="v07-palette-item"
                  onClick={() => {
                    c.run();
                    onClose();
                  }}
                >
                  <span>{c.label}</span>
                  <small>Comando</small>
                </button>
              ))}
            </div>
          )}

          {results?.projects?.length > 0 && (
            <div className="v07-palette-section">
              <h4>Projetos</h4>
              {results.projects.map((p: any) => (
                <button
                  key={p.id}
                  className="v07-palette-item"
                  onClick={() => {
                    onOpenWorkspace(p.path);
                    onClose();
                  }}
                >
                  <span>{p.name}</span>
                  <small>{p.path}</small>
                </button>
              ))}
            </div>
          )}

          {results?.sessions?.length > 0 && (
            <div className="v07-palette-section">
              <h4>Sessões</h4>
              {results.sessions.map((s: any) => (
                <button
                  key={s.id}
                  className="v07-palette-item"
                  onClick={() => {
                    onOpenSession(s.id);
                    onClose();
                  }}
                >
                  <span>{s.title}</span>
                  <small>Sessão</small>
                </button>
              ))}
            </div>
          )}

          {results?.files?.length > 0 && (
            <div className="v07-palette-section">
              <h4>Arquivos</h4>
              {results.files.slice(0, 8).map((f: any) => (
                <div key={f.path} className="v07-palette-item">
                  <span>{f.name}</span>
                  <small>{f.path}</small>
                </div>
              ))}
            </div>
          )}

          {results?.code?.length > 0 && (
            <div className="v07-palette-section">
              <h4>Conteúdo de código</h4>
              {results.code.slice(0, 6).map((c: any, i: number) => (
                <div key={c.path + ':' + i} className="v07-palette-item">
                  <span>
                    {c.path}:{c.line}
                  </span>
                  <small>{c.snippet.slice(0, 60)}</small>
                </div>
              ))}
            </div>
          )}

          {results?.skills?.length > 0 && (
            <div className="v07-palette-section">
              <h4>Skills</h4>
              {results.skills.map((s: any) => (
                <button
                  key={s.id}
                  className="v07-palette-item"
                  onClick={() => {
                    onOpenPanel('skills');
                    onClose();
                  }}
                >
                  <span>{s.id}</span>
                  <small>v{s.version}</small>
                </button>
              ))}
            </div>
          )}

          {results?.agents?.length > 0 && (
            <div className="v07-palette-section">
              <h4>Agentes</h4>
              {results.agents.map((a: any) => (
                <button
                  key={a.id}
                  className="v07-palette-item"
                  onClick={() => {
                    onOpenPanel('agents');
                    onClose();
                  }}
                >
                  <span>{a.name}</span>
                  <small>{a.role}</small>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function SettingsV07({
  rpc,
  config,
  section,
  onSectionChange,
  models,
  liveCount,
  selectedModel,
  execution,
  working,
  executionSaving,
  onExecutionChange,
  onConfigChange,
  onRefreshModels,
  onOpenWizard,
  onNavigate,
  onChooseFolder,
  workspace,
  status
}: {
  rpc: Rpc;
  config: CentralConfig;
  section: string;
  onSectionChange: (s: string) => void;
  models: Array<{ id: string; label: string; provider: string; online: boolean; effortStatus?: string }>;
  liveCount: number;
  selectedModel: string;
  execution: { mode: string; permission: string };
  working: boolean;
  executionSaving: boolean;
  onExecutionChange: (next: { mode: string; permission: string }) => void;
  onConfigChange: (cfg: CentralConfig) => void;
  onRefreshModels: () => void;
  onOpenWizard: () => void;
  onNavigate: (panel: string) => void;
  onChooseFolder: () => void;
  workspace: string;
  status: string;
}) {
  const [userName, setUserName] = useState(config.profile.userName);
  const [assistantName, setAssistantName] = useState(config.profile.assistantName);
  const [language, setLanguage] = useState(config.profile.language);
  const [theme, setTheme] = useState(config.profile.theme);
  const [commStyle, setCommStyle] = useState(config.profile.communicationStyle);
  const [personalInst, setPersonalInst] = useState(config.profile.personalInstructions);
  const [autonomy, setAutonomy] = useState(config.profile.autonomyLevel);

  const [newProvName, setNewProvName] = useState('');
  const [newProvKind, setNewProvKind] = useState<'openai-compatible' | 'ollama' | 'gemini' | 'noni' | 'custom'>('openai-compatible');
  const [newProvUrl, setNewProvUrl] = useState('');
  const [secretName, setSecretName] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [secretsList, setSecretsList] = useState<Array<{ name: string; configured: boolean }>>([]);
  const [probeResult, setProbeResult] = useState<any>(null);
  const [history, setHistory] = useState<Array<{ id: string; savedAt: string; reason: string }>>([]);
  const [exported, setExported] = useState<any>(null);
  const [metrics, setMetrics] = useState<any>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  useEffect(() => {
    setUserName(config.profile.userName);
    setAssistantName(config.profile.assistantName);
    setLanguage(config.profile.language);
    setTheme(config.profile.theme);
    setCommStyle(config.profile.communicationStyle);
    setPersonalInst(config.profile.personalInstructions);
    setAutonomy(config.profile.autonomyLevel);
  }, [config]);

  useEffect(() => {
    if (section === 'Provedores e modelos') void rpc('config.listSecrets').then(setSecretsList).catch(() => {});
    if (section === 'Histórico e exportação') void rpc('config.history').then(setHistory).catch(() => {});
    if (section === 'Uso e diagnóstico') void rpc('telemetry.summary').then(setMetrics).catch(() => {});
  }, [section]);

  async function savePatch(patch: Record<string, unknown>, reason: string) {
    setErr('');
    setMsg('');
    try {
      const res = await rpc('config.update', { patch, reason });
      onConfigChange(res.config);
      setMsg('Configuração salva na fonte central.');
    } catch (e) {
      setErr(String(e));
    }
  }

  const sections = ['Perfil', 'Provedores e modelos', 'Permissões', 'Atalhos', 'Histórico e exportação', 'Uso e diagnóstico', 'Sobre'];
  const activeSection = sections.includes(section) ? section : 'Perfil';

  return (
    <div className="studio-page">
      <h2>Configurações</h2>
      <p className="studio-caption">
        Fonte única de verdade com schema, validação e histórico. Segredos permanecem isolados fora das configurações exportáveis.
      </p>
      {err && (
        <p role="alert" className="studio-error">
          {err}
        </p>
      )}
      {msg && <p role="status">{msg}</p>}
      <div className="studio-layout">
        <nav className="studio-nav" aria-label="Navegação de configurações">
          {sections.map(s => (
            <button key={s} className={activeSection === s ? 'active' : ''} onClick={() => onSectionChange(s)}>
              {s}
            </button>
          ))}
        </nav>

        <section className="studio-detail settings-v05-detail">
          <h3>{activeSection}</h3>

          {activeSection === 'Perfil' && (
            <>
              <label className="studio-label">
                Como deseja ser chamado?
                <input value={userName} onChange={e => setUserName(e.target.value)} />
              </label>
              <label className="studio-label">
                Nome do assistente
                <input value={assistantName} onChange={e => setAssistantName(e.target.value)} />
              </label>
              <div className="v07-cli-row">
                <label className="studio-label" style={{ flex: 1 }}>
                  Idioma
                  <select value={language} onChange={e => setLanguage(e.target.value)}>
                    <option value="pt-BR">Português (BR)</option>
                    <option value="en-US">English</option>
                    <option value="es">Español</option>
                  </select>
                </label>
                <label className="studio-label" style={{ flex: 1 }}>
                  Aparência
                  <select value={theme} onChange={e => setTheme(e.target.value as 'dark' | 'light' | 'system')}>
                    <option value="dark">Escuro</option>
                    <option value="light">Claro</option>
                    <option value="system">Sistema</option>
                  </select>
                </label>
                <label className="studio-label" style={{ flex: 1 }}>
                  Autonomia padrão
                  <select value={autonomy} onChange={e => setAutonomy(e.target.value as any)}>
                    <option value="ask">Pedir permissão</option>
                    <option value="edits">Aceitar edições</option>
                    <option value="auto">Automático no escopo</option>
                    <option value="readonly">Somente leitura</option>
                  </select>
                </label>
              </div>
              <label className="studio-label">
                Preferência de comunicação
                <input value={commStyle} onChange={e => setCommStyle(e.target.value)} />
              </label>
              <label className="studio-label">
                Instruções pessoais
                <textarea rows={4} value={personalInst} onChange={e => setPersonalInst(e.target.value)} />
              </label>
              <div className="studio-actions">
                <button
                  className="action-btn"
                  onClick={() =>
                    void savePatch(
                      {
                        profile: {
                          userName: userName.trim() || 'Usuário',
                          assistantName: assistantName.trim() || 'Kutter',
                          language,
                          theme,
                          communicationStyle: commStyle,
                          personalInstructions: personalInst,
                          autonomyLevel: autonomy
                        }
                      },
                      'settings:profile'
                    )
                  }
                >
                  Salvar perfil
                </button>
                <button className="subtle-action" onClick={onOpenWizard}>
                  Abrir assistente de configuração inicial
                </button>
              </div>
              <hr className="v07-divider" />
              <p className="studio-caption">Atalhos para áreas dedicadas (sem interfaces duplicadas):</p>
              <div className="v07-shortcuts-row">
                <button className="subtle-action" onClick={() => onNavigate('projects')}>
                  Projetos
                </button>
                <button className="subtle-action" onClick={() => onNavigate('agents')}>
                  Agentes
                </button>
                <button className="subtle-action" onClick={() => onNavigate('mcp')}>
                  Integrações (MCP / Plugins)
                </button>
                <button className="subtle-action" onClick={() => onNavigate('memory')}>
                  Memória
                </button>
                <button className="subtle-action" onClick={() => onNavigate('automations')}>
                  Automações
                </button>
              </div>
            </>
          )}

          {section === 'Provedores e modelos' && (
            <>
              <p>
                {liveCount} rotas online · modelo ativo: <strong>{selectedModel || 'nenhum'}</strong>
              </p>
              <div className="v07-cli-row">
                <button className="subtle-action" onClick={onRefreshModels}>
                  Sincronizar catálogo
                </button>
                <button className="subtle-action" onClick={onOpenWizard}>
                  Descoberta automática / assistida
                </button>
              </div>
              <label className="studio-label">
                Modelo padrão (usado ao abrir o Kutter)
                <select
                  value={config.models.defaultModel}
                  onChange={e => void savePatch({ models: { defaultModel: e.target.value } }, 'settings:defaultModel')}
                >
                  <option value="">Seleção automática validada</option>
                  {models.map(m => (
                    <option key={m.id} value={m.id}>
                      {m.provider} · {m.label} {m.online ? '' : '(offline)'}
                    </option>
                  ))}
                </select>
              </label>

              <h4>Provedores cadastrados</h4>
              {config.providers.map(p => (
                <div className="context-piece" key={p.id}>
                  <strong>
                    {p.name} ({p.kind})
                  </strong>
                  <small>{p.baseUrl}</small>
                  <button
                    className="subtle-action"
                    onClick={async () => {
                      setErr('');
                      try {
                        setProbeResult(await rpc('providers.test', { kind: p.kind, baseUrl: p.baseUrl, secretRef: p.secretRef || '' }));
                      } catch (e) {
                        setErr(String(e));
                      }
                    }}
                  >
                    Testar conexão e consultar modelos
                  </button>
                </div>
              ))}

              <h4>Adicionar provedor</h4>
              <div className="v07-cli-row">
                <input placeholder="Nome (ex.: Ollama Local)" value={newProvName} onChange={e => setNewProvName(e.target.value)} />
                <select value={newProvKind} onChange={e => setNewProvKind(e.target.value as any)}>
                  <option value="openai-compatible">API compatível OpenAI</option>
                  <option value="ollama">Ollama local</option>
                  <option value="gemini">Google Gemini</option>
                  <option value="noni">Router local</option>
                  <option value="custom">Endpoint personalizado</option>
                </select>
                <input placeholder="http://127.0.0.1:11434" value={newProvUrl} onChange={e => setNewProvUrl(e.target.value)} />
                <button
                  disabled={!newProvName.trim() || !newProvUrl.trim()}
                  onClick={() => {
                    const id = newProvName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'provider';
                    void savePatch(
                      {
                        providers: [
                          ...config.providers.filter(x => x.id !== id),
                          { id, name: newProvName.trim(), kind: newProvKind, baseUrl: newProvUrl.trim(), enabled: true }
                        ]
                      },
                      'providers:add'
                    );
                    setNewProvName('');
                    setNewProvUrl('');
                  }}
                >
                  Adicionar
                </button>
              </div>
              {probeResult && <pre className="v05-code">{JSON.stringify(probeResult, null, 2)}</pre>}

              <h4>Cofre local de chaves de API (nunca exportado)</h4>
              <div className="v07-cli-row">
                <input placeholder="Nome do segredo (ex.: gemini_api_key)" value={secretName} onChange={e => setSecretName(e.target.value)} />
                <input type="password" placeholder="Valor da chave" value={secretValue} onChange={e => setSecretValue(e.target.value)} />
                <button
                  disabled={!secretName.trim()}
                  onClick={async () => {
                    try {
                      await rpc('config.setSecret', { name: secretName.trim(), value: secretValue });
                      setSecretName('');
                      setSecretValue('');
                      setSecretsList(await rpc('config.listSecrets'));
                      setMsg('Segredo atualizado no cofre local isolado.');
                    } catch (e) {
                      setErr(String(e));
                    }
                  }}
                >
                  Guardar no cofre
                </button>
              </div>
              {secretsList.length > 0 && (
                <small className="studio-caption">Chaves registradas: {secretsList.map(s => s.name).join(', ')}</small>
              )}
            </>
          )}

          {section === 'Permissões' && (
            <>
              <label className="studio-label">
                Modo da sessão
                <select
                  value={execution.mode}
                  disabled={working || executionSaving}
                  onChange={e => onExecutionChange({ ...execution, mode: e.target.value })}
                >
                  <option value="orchestrate">Orquestrar</option>
                  <option value="execute">Executar</option>
                  <option value="plan">Planejar</option>
                  <option value="review">Revisar</option>
                  <option value="research">Pesquisar</option>
                </select>
              </label>
              <label className="studio-label">
                Permissões da sessão
                <select
                  value={execution.permission}
                  disabled={working || executionSaving}
                  onChange={e => onExecutionChange({ ...execution, permission: e.target.value })}
                >
                  <option value="ask">Pedir permissão</option>
                  <option value="edits">Aceitar edições</option>
                  <option value="auto">Automático no escopo</option>
                  <option value="readonly">Somente leitura</option>
                </select>
              </label>
              <p className="studio-caption">
                Shell arbitrário desativado por padrão. Ações externas e escrita em arquivos respeitam explicitamente o escopo do projeto.
              </p>
            </>
          )}

          {section === 'Atalhos' && (
            <ul>
              <li>
                <strong>Ctrl + K:</strong> Pesquisa universal e comandos rápidos
              </li>
              <li>
                <strong>Enter / Shift + Enter:</strong> Enviar mensagem / nova linha
              </li>
              <li>
                <strong>Ctrl + V no compositor:</strong> Colar imagens ou arquivos direto como anexo
              </li>
              <li>
                <strong>Setas com foco no separador:</strong> Redimensionar barras laterais
              </li>
            </ul>
          )}

          {section === 'Histórico e exportação' && (
            <>
              <div className="studio-actions">
                <button
                  className="subtle-action"
                  onClick={async () => {
                    setExported(await rpc('config.export', { stripPrivatePaths: true }));
                  }}
                >
                  Exportar configuração segura (sem segredos)
                </button>
                <button className="subtle-action" onClick={async () => setHistory(await rpc('config.history'))}>
                  Atualizar histórico
                </button>
              </div>
              {exported && <pre className="v05-code">{JSON.stringify(exported, null, 2)}</pre>}
              <h4>Versões anteriores</h4>
              {history.map(h => (
                <div className="context-piece" key={h.id}>
                  <strong>{h.reason}</strong>
                  <small>{new Date(h.savedAt).toLocaleString('pt-BR')}</small>
                  <button
                    className="subtle-action"
                    onClick={async () => {
                      const res = await rpc('config.restore', { snapshotId: h.id });
                      onConfigChange(res.config);
                      setMsg('Versão restaurada: ' + h.id);
                    }}
                  >
                    Restaurar
                  </button>
                </div>
              ))}
            </>
          )}

          {section === 'Uso e diagnóstico' && (
            <>
              <p>
                Estado: {status} · Pasta ativa: {workspace || 'N/D'}
              </p>
              <div className="studio-actions">
                <button className="subtle-action" onClick={onChooseFolder}>
                  Selecionar pasta do projeto
                </button>
                <button className="subtle-action" onClick={() => void rpc('telemetry.summary').then(setMetrics)}>
                  Atualizar métricas
                </button>
                <button className="subtle-action" onClick={() => onNavigate('tools')}>
                  Ferramentas manuais do projeto
                </button>
              </div>
              <pre className="v05-code">{metrics ? JSON.stringify(metrics, null, 2) : 'Sem medições carregadas.'}</pre>
            </>
          )}

          {section === 'Sobre' && (
            <>
              <p>
                <strong>Kutter V07 — Open Intelligence Harness</strong> (Web Local · Licença MIT).
              </p>
              <p className="studio-caption">
                Baseado no OpenCode como integração interna, com interface, arquitetura de configuração central, Inspector e governança próprios.
              </p>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
