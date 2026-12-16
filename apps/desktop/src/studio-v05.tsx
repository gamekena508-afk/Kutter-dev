import React, { useEffect, useState } from 'react';
import { Icon } from './icons';

type Rpc = (method: string, params?: Record<string, unknown>) => Promise<any>;
type Model = { id: string; label: string; provider: string; online: boolean; source: string };
type Props = {
  kind: 'prompts' | 'skills' | 'agents';
  rpc: Rpc;
  sessionId: string | null;
  workspace: string;
  models: Model[];
  model: string;
  onSession: () => void;
  onChange: () => void;
};

function split(value: string) {
  return value
    .split(/[\n,]/)
    .map(x => x.trim())
    .filter(Boolean);
}

function Json({ value }: { value: unknown }) {
  return <pre className="v05-code">{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>;
}

function Route({ label, value, onChange, models }: { label: string; value: string; onChange: (value: string) => void; models: Model[] }) {
  return (
    <label className="studio-label">
      {label}
      <select aria-label={label} value={value} onChange={e => onChange(e.target.value)}>
        <option value="">Selecionar rota online</option>
        {models
          .filter(m => m.online)
          .map(m => (
            <option key={m.id} value={m.id}>
              {m.provider} · {m.label}
            </option>
          ))}
      </select>
    </label>
  );
}

function PromptStudio({ rpc, sessionId, workspace, models, model, onChange }: Props) {
  const [items, setItems] = useState<any[]>([]);
  const [selected, setSelected] = useState('soul');
  const [history, setHistory] = useState<any[]>([]);
  const [text, setText] = useState('');
  const [version, setVersion] = useState<number | null>(null);
  const [route, setRoute] = useState(model);
  const [testText, setTestText] = useState('');
  const [comparison, setComparison] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const scope = sessionId ? { sessionId } : { workspace };
  const current = items.find(x => x.id === selected);

  async function refresh(id = selected) {
    const list = await rpc('prompts.list', scope);
    setItems(list);
    const item = list.find((x: any) => x.id === id) || list[0];
    if (item) {
      setSelected(item.id);
      setText(item.draft?.content ?? item.content);
      setVersion(item.draft?.version ?? null);
      setHistory(await rpc('prompts.history', { ...scope, moduleId: item.id }));
    }
  }

  useEffect(() => {
    void refresh().catch(e => setError(String(e)));
  }, [sessionId, workspace]);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
      onChange();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="studio-page">
      <h2>Prompt Studio</h2>
      <p className="studio-caption">
        Administre prompts globais e do projeto mesmo sem sessão aberta · políticas críticas permanecem protegidas.
      </p>
      {error && (
        <p role="alert" className="studio-error">
          {error}
        </p>
      )}
      <div className="studio-layout">
        <nav className="studio-nav">
          {items.map(x => (
            <button key={x.id} className={x.id === selected ? 'active' : ''} onClick={() => void act(() => refresh(x.id))}>
              {x.name}
              <small>
                v{x.version}
                {x.enabled ? '' : ' · inativo'}
              </small>
            </button>
          ))}
        </nav>
        <section className="studio-detail">
          {current && (
            <>
              <h3>{current.name}</h3>
              <p className="studio-caption">
                Versão ativa {current.version} · {current.enabled ? 'habilitado' : 'desabilitado'} · escopo {sessionId ? 'sessão/projeto' : 'projeto (sem sessão)'}
              </p>
              <label className="studio-label">
                Instrução editável
                <textarea aria-label="Instrução editável" value={text} onChange={e => setText(e.target.value)} maxLength={6000} rows={9} />
              </label>
              <div className="studio-actions">
                <button
                  disabled={busy || !text.trim()}
                  onClick={() =>
                    void act(async () => {
                      await rpc('prompts.save', { ...scope, moduleId: selected, content: text });
                      await refresh();
                    })
                  }
                >
                  Salvar rascunho
                </button>
                <button
                  disabled={busy || version == null}
                  onClick={() =>
                    void act(async () => {
                      await rpc('prompts.activate', { ...scope, moduleId: selected, version, enabled: true });
                      await refresh();
                    })
                  }
                >
                  Ativar rascunho
                </button>
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await rpc('prompts.activate', { ...scope, moduleId: selected, version: current.version, enabled: !current.enabled });
                      await refresh();
                    })
                  }
                >
                  {current.enabled ? 'Desativar módulo' : 'Ativar módulo'}
                </button>
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await rpc('prompts.activate', { ...scope, moduleId: selected, version: 0, enabled: true });
                      await refresh();
                    })
                  }
                >
                  Restaurar original
                </button>
              </div>
              <details>
                <summary>Diferença entre versão ativa e editor</summary>
                <div className="studio-compare">
                  <div>
                    <small>Ativa v{current.version}</small>
                    <pre className="v05-code diff-del">{current.content}</pre>
                  </div>
                  <div>
                    <small>Editor{version != null ? ' v' + version : ''}</small>
                    <pre className="v05-code diff-add">{text}</pre>
                  </div>
                </div>
              </details>
              <h3>Histórico</h3>
              {history.map(x => (
                <button
                  key={x.version}
                  className="studio-history"
                  onClick={() => {
                    setText(x.content);
                    setVersion(x.version);
                  }}
                >
                  v{x.version} · {x.state}
                  <small>{new Date(x.createdAt).toLocaleString('pt-BR')}</small>
                </button>
              ))}
              {!history.length && <p className="studio-caption">Nenhuma revisão criada.</p>}
              <h3>Teste comparativo real</h3>
              <Route label="Modelo de teste" value={route} onChange={setRoute} models={models} />
              <label className="studio-label">
                Entrada de teste
                <textarea aria-label="Entrada de teste" value={testText} onChange={e => setTestText(e.target.value)} rows={3} maxLength={2000} />
              </label>
              <button
                className="action-btn"
                disabled={busy || version == null || !route || !testText.trim()}
                onClick={() =>
                  void act(async () => setComparison(await rpc('prompts.compare', { ...scope, moduleId: selected, version, model: route, testText })))
                }
              >
                {busy ? 'Processando…' : 'Comparar respostas'}
              </button>
              {comparison && (
                <div className="studio-compare">
                  <div>
                    <h4>Ativo v{comparison.activeVersion}</h4>
                    <Json value={comparison.baseline.text} />
                    <small>{comparison.baseline.durationMs} ms</small>
                  </div>
                  <div>
                    <h4>Candidato v{comparison.candidateVersion}</h4>
                    <Json value={comparison.variant.text} />
                    <small>{comparison.variant.durationMs} ms</small>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function SkillStudioView({ rpc, sessionId, workspace, onChange }: Props) {
  const [data, setData] = useState<{ authorial: any[]; evolution: any[]; discovered: any[] }>({ authorial: [], evolution: [], discovered: [] });
  const [discovered, setDiscovered] = useState<any>(null);
  const [loadedReference, setLoadedReference] = useState<any>(null);
  const [id, setId] = useState('');
  const [source, setSource] = useState('user-authorial');
  const [search, setSearch] = useState('');
  const [content, setContent] = useState('');
  const [triggers, setTriggers] = useState('');
  const [agents, setAgents] = useState('');
  const [references, setReferences] = useState('');
  const [tools, setTools] = useState('');
  const [revision, setRevision] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [events, setEvents] = useState<any[]>([]);
  const [revisionData, setRevisionData] = useState<any>(null);

  const scope = sessionId ? { sessionId } : { workspace };
  const selected = source === 'user-authorial' ? data.authorial.find(x => x.id === id) : data.evolution.find(x => x.id === id && x.version === revision);

  async function refresh() {
    const next = await rpc('skills.studioList', scope);
    setData(next);
    if (sessionId) {
      setEvents((await rpc('inspector.events', { sessionId, limit: 200 })).filter((x: any) => x.stage === 'skill'));
    } else {
      setEvents([]);
    }
    return next;
  }

  useEffect(() => {
    void refresh().catch(e => setError(String(e)));
  }, [sessionId, workspace]);

  function pick(item: any, origin: string) {
    setDiscovered(null);
    setLoadedReference(null);
    setRevisionData(item);
    setSource(origin);
    setId(item.id);
    setContent(item.content || '');
    setRevision(item.version);
    setTriggers(item.metadata?.triggers?.join(', ') || '');
    setAgents(item.metadata?.agents?.join(', ') || '');
    setReferences(item.metadata?.references?.join(', ') || '');
    setTools(item.metadata?.tools?.join(', ') || '');
  }

  function reset() {
    setDiscovered(null);
    setLoadedReference(null);
    setRevisionData(null);
    setSource('user-authorial');
    setId('');
    setContent('');
    setRevision(null);
    setTriggers('');
    setAgents('');
    setReferences('');
    setTools('');
  }

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
      onChange();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const skillEvents = events.filter(x => !id || String(x.detail?.input?.id || '') === id);
  const activations = skillEvents.filter(x => x.detail?.result?.phase === 'loaded-into-context').length;
  const failures = skillEvents.filter(x => x.status === 'failed' || x.status === 'denied').length;

  return (
    <div className="studio-page">
      <h2>Skill Studio</h2>
      <p className="studio-caption">
        Gerencie competências autorais e Evolution aprovadas sem depender de sessão aberta. Métricas refletem apenas execuções reais.
      </p>
      {error && (
        <p role="alert" className="studio-error">
          {error}
        </p>
      )}
      <div className="studio-layout">
        <nav className="studio-nav">
          <button className={!id ? 'active' : ''} onClick={reset}>
            <Icon name="plus" size={14} /> Nova Skill
          </button>
          <input aria-label="Buscar Skills" placeholder="Buscar Skills" value={search} onChange={e => setSearch(e.target.value)} />
          <small>AUTORAIS</small>
          {data.authorial
            .filter(x => x.id.includes(search.toLowerCase()))
            .map(x => (
              <button key={x.id} className={id === x.id && source === 'user-authorial' ? 'active' : ''} onClick={() => pick(x, 'user-authorial')}>
                {x.id}
                <small>
                  {x.enabled ? 'ativa v' + x.activeVersion : 'não ativa'} · v{x.version}
                </small>
              </button>
            ))}
          <small>DESCOBERTAS</small>
          {(data.discovered || []).filter(x => x.id.includes(search.toLowerCase())).map(x => (
            <button key={'discovered-' + x.id} className={discovered?.id === x.id ? 'active' : ''} onClick={() => { setDiscovered(x); setLoadedReference(null); setId(x.id); }}>
              {x.id}<small>{x.description}</small>
            </button>
          ))}
          <small>EVOLUTION</small>
          {data.evolution
            .filter(x => x.id.includes(search.toLowerCase()))
            .map(x => (
              <button
                key={x.id + x.version}
                className={id === x.id && source === 'evolution' && revision === x.version ? 'active' : ''}
                onClick={() => pick(x, 'evolution')}
              >
                {x.id} · v{x.version}
                <small>
                  {x.state}
                  {x.enabled ? ' · habilitada' : ''}
                </small>
              </button>
            ))}
        </nav>

        <section className="studio-detail">
          {discovered ? (
            <>
              <h3>{discovered.id}</h3>
              <p>{discovered.description}</p>
              <p className="studio-caption">Skill descoberta em arquivos. O carregamento não altera permissões.</p>
              <button disabled={busy} onClick={() => void act(async () => { const loaded = await rpc('skills.load', { ...scope, name: discovered.id }); setLoadedReference({ label: 'SKILL.md', content: loaded.body }); })}>Ler SKILL.md</button>
              <h4>Referências disponíveis</h4>
              {(discovered.references || []).map((ref: any) => (
                <button key={ref.path} className="studio-history" disabled={busy} onClick={() => void act(async () => { const loaded = await rpc('skills.load', { ...scope, name: discovered.id, reference: ref.path }); setLoadedReference({ label: ref.path, content: loaded.content }); })}>{ref.path}</button>
              ))}
              {!(discovered.references || []).length && <p className="studio-caption">Nenhuma referência disponível.</p>}
              {loadedReference && <><h4>{loadedReference.label}</h4><pre className="v05-code">{loadedReference.content}</pre></>}
            </>
          ) : (<>
          <h3>{id || 'Nova Skill autoral'}</h3>
          <div className="metrics-grid">
            <div className="metric">
              <small>Estado</small>
              <strong>{selected?.enabled ? 'Ativa' : 'Inativa'}</strong>
            </div>
            <div className="metric">
              <small>Ativações observadas</small>
              <strong>{activations}</strong>
            </div>
            <div className="metric">
              <small>Falhas / conflitos</small>
              <strong>{failures}</strong>
            </div>
          </div>

          <label className="studio-label">
            Identificador
            <input aria-label="Identificador da Skill" value={id} disabled={source === 'evolution' || Boolean(selected)} onChange={e => setId(e.target.value)} placeholder="minha-skill" />
          </label>
          <label className="studio-label">
            SKILL.md
            <textarea aria-label="Conteúdo SKILL.md" value={content} disabled={source === 'evolution'} onChange={e => setContent(e.target.value)} rows={8} maxLength={8000} />
          </label>
          {source === 'user-authorial' && (
            <>
              <label className="studio-label">
                Gatilhos (separados por vírgula)
                <input aria-label="Gatilhos" value={triggers} onChange={e => setTriggers(e.target.value)} />
              </label>
              <label className="studio-label">
                Agentes declarados
                <input value={agents} onChange={e => setAgents(e.target.value)} placeholder="orchestrator, executor" />
              </label>
              <label className="studio-label">
                Referências relativas ao projeto
                <input value={references} onChange={e => setReferences(e.target.value)} placeholder="docs/exemplo.md" />
              </label>
              <label className="studio-label">
                Ferramentas declaradas
                <input value={tools} onChange={e => setTools(e.target.value)} placeholder="read_file, search_text" />
              </label>
              <div className="studio-actions">
                <button
                  disabled={busy || !id || !content.trim() || !triggers.trim()}
                  onClick={() =>
                    void act(async () => {
                      const saved = await rpc('skills.studioSave', {
                        ...scope,
                        id,
                        content,
                        triggers: split(triggers),
                        agents: split(agents),
                        references: split(references),
                        tools: split(tools)
                      });
                      await refresh();
                      pick(saved, 'user-authorial');
                    })
                  }
                >
                  Salvar rascunho
                </button>
                <button
                  disabled={busy || revision == null}
                  onClick={() =>
                    void act(async () => {
                      await rpc('skills.studioActivate', { ...scope, id, version: revision, enabled: true });
                      await refresh();
                    })
                  }
                >
                  Ativar versão
                </button>
                <button
                  disabled={busy || !selected?.activeVersion || !selected?.enabled}
                  onClick={() =>
                    void act(async () => {
                      await rpc('skills.studioActivate', { ...scope, id, version: selected.activeVersion, enabled: false });
                      await refresh();
                    })
                  }
                >
                  Desabilitar
                </button>
              </div>
              {selected?.history?.map((x: any) => (
                <button
                  key={x.version}
                  className="studio-history"
                  onClick={() => void act(async () => pick(await rpc('skills.studioRevision', { ...scope, id, version: x.version }), 'user-authorial'))}
                >
                  Versão {x.version}
                  <small>{x.sha256.slice(0, 12)}</small>
                </button>
              ))}
            </>
          )}
          {source === 'evolution' && selected?.state === 'active' && (
            <button
              className="subtle-action"
              disabled={busy || Boolean(selected.error)}
              onClick={() =>
                void act(async () => {
                  await rpc('skills.studioActivate', { ...scope, id, version: revision, enabled: !selected.enabled, source: 'evolution' });
                  await refresh();
                })
              }
            >
              {selected.enabled ? 'Desabilitar' : 'Habilitar'}
            </button>
          )}
          {selected && (
            <div className="studio-meta">
              <p>Local: {(revisionData || selected).path || 'N/D'}</p>
              <p>SHA-256: {(revisionData || selected).sha256}</p>
              <p>Versão {revision ?? 'N/D'} · tokens estimados ≈ {Math.ceil(content.length / 4)}</p>
            </div>
          )}
          <h3>Histórico real de utilização</h3>
          {skillEvents.map(x => (
            <details key={x.id}>
              <summary>
                {x.detail?.result?.phase || x.status} · {x.detail?.input?.id || 'Skill'}
              </summary>
              <Json value={x.detail} />
            </details>
          ))}
          {!skillEvents.length && <p className="studio-caption">Sem ativações registradas na sessão atual.</p>}
          </>)}
        </section>
      </div>
    </div>
  );
}

function AgentStudioView({ rpc, sessionId, workspace, models, model, onChange }: Props) {
  const [subTab, setSubTab] = useState<'profiles' | 'missions'>('profiles');
  const [profiles, setProfiles] = useState<any[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [pName, setPName] = useState('');
  const [pRole, setPRole] = useState('');
  const [pModel, setPModel] = useState('');
  const [pInstructions, setPInstructions] = useState('');
  const [pSkills, setPSkills] = useState('');
  const [pTools, setPTools] = useState('read_file, search_text, git_diff');
  const [pPermission, setPPermission] = useState('ask');
  const [pMaxSteps, setPMaxSteps] = useState('20');
  const [pCriteria, setPCriteria] = useState('');
  const [pEnabled, setPEnabled] = useState(true);

  const [data, setData] = useState<any>({ missions: [], items: [] });
  const [selectedMission, setSelectedMission] = useState('');
  const [route, setRoute] = useState(model);
  const [critic, setCritic] = useState('');
  const [tasks, setTasks] = useState('');
  const [taskOptions, setTaskOptions] = useState<Record<number, { role: string; resource: string; profileId: string }>>({});
  const taskLines = tasks.split('\n').map(t => t.trim()).filter(Boolean);
  function updateTaskOption(index: number, patch: Partial<{ role: string; resource: string; profileId: string }>) {
    setTaskOptions(prev => ({ ...prev, [index]: { ...(prev[index] || { role: 'investigator', resource: '.', profileId: '' }), ...patch } }));
  }
  const [criterion, setCriterion] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function refresh() {
    const profs = await rpc('agents.profiles.list');
    setProfiles(profs);
    const next = await rpc('agents.list', { sessionId, workspace });
    setData(next);
  }

  useEffect(() => {
    void refresh().catch(e => setError(String(e)));
  }, [sessionId, workspace]);

  function selectProfile(p: any) {
    setSelectedProfileId(p.id);
    setPName(p.name || '');
    setPRole(p.role || '');
    setPModel(p.model || '');
    setPInstructions(p.instructions || '');
    setPSkills((p.skills || []).join(', '));
    setPTools((p.tools || []).join(', '));
    setPPermission(p.permission || 'ask');
    setPMaxSteps(String(p.maxSteps || 20));
    setPCriteria(p.acceptanceCriteria || '');
    setPEnabled(p.enabled !== false);
  }

  function newProfile() {
    setSelectedProfileId('');
    setPName('');
    setPRole('');
    setPModel('');
    setPInstructions('');
    setPSkills('');
    setPTools('read_file, search_text');
    setPPermission('ask');
    setPMaxSteps('20');
    setPCriteria('');
    setPEnabled(true);
  }

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
      await refresh();
      onChange();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const mission = data.missions?.find((x: any) => x.id === selectedMission);

  return (
    <div className="studio-page">
      <h2>Agentes</h2>
      <p className="studio-caption">
        Configure equipes, modelos, permissões e critérios de aceite sem exigir sessão ativa. Para supervisionar execuções em tempo real, use o Inspector.
      </p>
      <div className="v07-cli-row" style={{ marginBottom: 10 }}>
        <button className={subTab === 'profiles' ? 'action-btn' : 'subtle-action'} onClick={() => setSubTab('profiles')}>
          Perfis de agentes ({profiles.length})
        </button>
        <button className={subTab === 'missions' ? 'action-btn' : 'subtle-action'} onClick={() => setSubTab('missions')}>
          Missões multiagente ({data.missions?.length || 0})
        </button>
      </div>
      {error && (
        <p role="alert" className="studio-error">
          {error}
        </p>
      )}

      {subTab === 'profiles' && (
        <div className="studio-layout">
          <nav className="studio-nav">
            <button className={!selectedProfileId ? 'active' : ''} onClick={newProfile}>
              ＋ Novo agente
            </button>
            {profiles.map(p => (
              <button key={p.id} className={selectedProfileId === p.id ? 'active' : ''} onClick={() => selectProfile(p)}>
                {p.name}
                <small>
                  {p.role} · {p.permission}
                </small>
              </button>
            ))}
          </nav>
          <section className="studio-detail">
            <h3>{selectedProfileId ? 'Editar perfil de agente' : 'Novo perfil de agente'}</h3>
            <label className="studio-label">
              Nome
              <input value={pName} onChange={e => setPName(e.target.value)} placeholder="Ex.: Revisor de Segurança" />
            </label>
            <label className="studio-label">
              Papel / responsabilidade
              <input value={pRole} onChange={e => setPRole(e.target.value)} placeholder="Ex.: Auditoria de diffs e testes" />
            </label>
            <div className="v07-cli-row">
              <div style={{ flex: 1 }}>
                <Route label="Modelo preferencial" value={pModel} onChange={setPModel} models={models} />
              </div>
              <label className="studio-label" style={{ flex: 1 }}>
                Permissão
                <select value={pPermission} onChange={e => setPPermission(e.target.value)}>
                  <option value="ask">Pedir permissão</option>
                  <option value="edits">Aceitar edições</option>
                  <option value="auto">Full permissão</option>
                </select>
              </label>
              <label className="studio-label" style={{ width: 110 }}>
                Máx. passos
                <input type="number" value={pMaxSteps} onChange={e => setPMaxSteps(e.target.value)} />
              </label>
            </div>
            <label className="studio-label">
              Instruções do agente
              <textarea rows={4} value={pInstructions} onChange={e => setPInstructions(e.target.value)} />
            </label>
            <label className="studio-label">
              Skills vinculadas (vírgula)
              <input value={pSkills} onChange={e => setPSkills(e.target.value)} />
            </label>
            <label className="studio-label">
              Ferramentas permitidas (vírgula)
              <input value={pTools} onChange={e => setPTools(e.target.value)} />
            </label>
            <label className="studio-label">
              Critérios de aceite
              <textarea rows={2} value={pCriteria} onChange={e => setPCriteria(e.target.value)} />
            </label>
            <label className="integration-check">
              <input type="checkbox" checked={pEnabled} onChange={e => setPEnabled(e.target.checked)} /> Agente habilitado
            </label>
            <div className="studio-actions">
              <button
                className="action-btn"
                disabled={busy || !pName.trim()}
                onClick={() =>
                  void act(async () => {
                    const res = await rpc('agents.profiles.upsert', {
                      agent: {
                        ...(selectedProfileId ? { id: selectedProfileId } : {}),
                        name: pName.trim(),
                        role: pRole.trim() || 'Assistente',
                        model: pModel,
                        instructions: pInstructions,
                        skills: split(pSkills),
                        tools: split(pTools),
                        permission: pPermission,
                        maxSteps: Number(pMaxSteps) || 20,
                        acceptanceCriteria: pCriteria,
                        enabled: pEnabled
                      }
                    });
                    if (res.agent?.id) setSelectedProfileId(res.agent.id);
                  })
                }
              >
                Salvar perfil
              </button>
              {selectedProfileId && (
                <button
                  className="subtle-action"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await rpc('agents.profiles.archive', { id: selectedProfileId });
                      newProfile();
                    })
                  }
                >
                  Arquivar agente
                </button>
              )}
            </div>
          </section>
        </div>
      )}

      {subTab === 'missions' && (
        !sessionId ? (
          <p className="studio-caption">Abra ou crie uma sessão na conversa para executar missões multiagente com registro no Inspector.</p>
        ) : (
          <div className="studio-layout">
            <nav className="studio-nav">
              <button className={!selectedMission ? 'active' : ''} onClick={() => setSelectedMission('')}>
                ＋ Nova missão
              </button>
              {data.missions?.map((x: any) => (
                <button className={x.id === selectedMission ? 'active' : ''} key={x.id} onClick={() => setSelectedMission(x.id)}>
                  {x.jobs[0]?.task.slice(0, 36) || x.id}
                  <small>
                    {x.running ? 'executando' : x.jobs.filter((j: any) => j.state === 'accepted').length + '/' + x.jobs.length + ' aceitas'}
                  </small>
                </button>
              ))}
            </nav>
            <section className="studio-detail">
              {!mission ? (
                <>
                  <h3>Nova missão de agentes</h3>
                  <Route label="Modelo executor" value={route} onChange={setRoute} models={models} />
                  <Route label="Modelo revisor independente" value={critic} onChange={setCritic} models={models} />
                  <label className="studio-label">
                    Tarefas (uma por linha, dependência sequencial)
                    <textarea aria-label="Tarefas" value={tasks} onChange={e => setTasks(e.target.value)} rows={5} />
                  </label>
                  {taskLines.map((task, i) => (
                    <fieldset key={i} className="studio-detail">
                      <legend>Tarefa {i + 1} · {task}</legend>
                      <label className="studio-label">Papel
                        <select aria-label={'Papel da tarefa ' + (i + 1)} value={taskOptions[i]?.role || 'investigator'} onChange={e => updateTaskOption(i, { role: e.target.value })}>
                          <option value="investigator">Investigador</option><option value="executor">Executor</option><option value="reviewer">Revisor</option>
                        </select>
                      </label>
                      <label className="studio-label">Recurso relativo ao projeto
                        <input aria-label={'Recurso da tarefa ' + (i + 1)} value={taskOptions[i]?.resource ?? '.'} onChange={e => updateTaskOption(i, { resource: e.target.value })} />
                      </label>
                      <label className="studio-label">Perfil
                        <select aria-label={'Perfil da tarefa ' + (i + 1)} value={taskOptions[i]?.profileId || ''} onChange={e => updateTaskOption(i, { profileId: e.target.value })}>
                          <option value="">Sem perfil específico</option>{profiles.filter(p => p.enabled !== false).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                        </select>
                      </label>
                    </fieldset>
                  ))}
                  <label className="studio-label">
                    Critério de aceite
                    <textarea aria-label="Critério de aceite" value={criterion} onChange={e => setCriterion(e.target.value)} rows={3} />
                  </label>
                  <button
                    className="action-btn"
                    disabled={busy || !route || !critic || route === critic || !tasks.trim()}
                    onClick={() =>
                      void act(async () => {
                        const result = await rpc('agents.create', {
                          sessionId,
                          model: route,
                          critic,
                          tasks: tasks
                            .split('\n')
                            .map(t => t.trim())
                            .filter(Boolean)
                            .map((task, i) => ({ task, dependsOn: i ? [i - 1] : [], criterion: criterion.trim() || undefined, role: taskOptions[i]?.role || 'investigator', resource: taskOptions[i]?.resource?.trim() || '.', ...(taskOptions[i]?.profileId ? { profileId: taskOptions[i].profileId } : {}) }))
                        });
                        setSelectedMission(result.id);
                      })
                    }
                  >
                    Criar missão
                  </button>
                </>
              ) : (
                <>
                  <h3>Missão {mission.id.slice(0, 8)}</h3>
                  <p className="studio-caption">
                    Executor: {mission.model} · Revisor: {mission.critic}
                  </p>
                  <div className="studio-actions">
                    <button disabled={busy || mission.running || !mission.jobs.some((j: any) => j.state === 'ready')} onClick={() => void act(async () => { await rpc('agents.start', { sessionId, id: mission.id }); })}>
                      Executar / retomar
                    </button>
                    <button disabled={!mission.running} onClick={() => void act(async () => { await rpc('agents.cancel', { sessionId, id: mission.id }); })}>
                      Cancelar execução
                    </button>
                  </div>
                  <h3>Dependências (DAG) e progresso real</h3>
                  {mission.jobs.map((j: any, i: number) => (
                    <div className="studio-job" key={j.id}>
                      <strong>
                        {i + 1}. {j.task}
                      </strong>
                      <small>
                        {j.state} · tentativa {j.attempt} · {j.meta?.role || 'investigator'} · {j.meta?.resourceRel || '.'}{j.meta?.profileId ? ' · perfil ' + j.meta.profileId : ''}
                      </small>
                      {j.result && (
                        <details>
                          <summary>Resposta e crítica</summary>
                          <Json value={j.result} />
                        </details>
                      )}
                      {['rejected', 'failed', 'interrupted', 'cancelled'].includes(j.state) && (
                        <button
                          className="subtle-action"
                          disabled={mission.running}
                          onClick={() =>
                            void act(async () => {
                              await rpc('agents.retry', { sessionId, id: mission.id, jobId: j.id, verifiedStopped: j.state === 'interrupted' });
                            })
                          }
                        >
                          Solicitar rework
                        </button>
                      )}
                    </div>
                  ))}
                </>
              )}
            </section>
          </div>
        )
      )}
    </div>
  );
}

export function StudioV05(props: Props) {
  return props.kind === 'prompts' ? (
    <PromptStudio {...props} />
  ) : props.kind === 'skills' ? (
    <SkillStudioView {...props} />
  ) : (
    <AgentStudioView {...props} />
  );
}
