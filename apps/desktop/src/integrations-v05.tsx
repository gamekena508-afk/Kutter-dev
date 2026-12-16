import React, { useEffect, useState } from 'react';

type Rpc = (method: string, params?: Record<string, unknown>) => Promise<any>;
type Props = { kind: string; rpc: Rpc; sessionId: string | null; workspace: string; models: any[]; onChange: () => void };
const json = (x: any) => JSON.stringify(x, null, 2);

export function IntegrationV05({ kind, rpc, sessionId, workspace, models, onChange }: Props) {
  const [subTab, setSubTab] = useState<'mcp' | 'plugins'>('mcp');
  const [data, setData] = useState<any>(null);
  const [pluginData, setPluginData] = useState<any>(null);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [id, setId] = useState('');
  const [url, setUrl] = useState('');
  const [mcpTransport, setMcpTransport] = useState<'http' | 'stdio'>('http');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpProcessArgs, setMcpProcessArgs] = useState('[]');
  const [mcpCwd, setMcpCwd] = useState('');
  const [mcpProtocol, setMcpProtocol] = useState('auto');
  const [mcpTasks, setMcpTasks] = useState(true);
  const [mcpTaskId, setMcpTaskId] = useState('');
  const [mcpWaitForTask, setMcpWaitForTask] = useState(true);
  const [mcpTaskInput, setMcpTaskInput] = useState('{}');
  const [name, setName] = useState('');
  const [args, setArgs] = useState('{}');
  const [path, setPath] = useState('');
  const [when, setWhen] = useState('');
  const [interval, setIntervalValue] = useState('');
  const [runs, setRuns] = useState('1');
  const [approved, setApproved] = useState(false);
  const [tools, setTools] = useState<any[]>([]);
  const [text, setText] = useState('');
  const [layer, setLayer] = useState<'USER' | 'PROJECT' | 'AGENT'>('PROJECT');
  const [events, setEvents] = useState<any[]>([]);
  const [model, setModel] = useState('');
  const [eventId, setEventId] = useState('');
  const [base, setBase] = useState('0');

  const activeKind = kind === 'mcp' ? subTab : kind;
  const scope = sessionId ? { sessionId } : { workspace };
  const call = (m: string, p: Record<string, unknown> = {}) => rpc(m, { ...scope, ...p });
  const integrate = (target: string, action: string, p: Record<string, unknown> = {}) =>
    rpc('integrations.' + target, { sessionId, action, approved, ...p });

  async function refresh() {
    if (kind === 'memory') {
      setData(await call('memory.list'));
      return;
    }
    if (kind === 'learning') {
      setData(await call('learning.list'));
      if (sessionId) {
        setEvents((await rpc('inspector.events', { sessionId, limit: 200 })).filter((e: any) => e.status === 'failed'));
      } else {
        setEvents([]);
      }
      return;
    }
    if (!sessionId) return;
    if (kind === 'mcp') {
      setData(await integrate('mcp', 'list'));
      setPluginData(await integrate('plugin', 'list'));
    } else if (kind === 'automations') {
      setData(await integrate('schedule', 'list'));
    }
  }

  useEffect(() => {
    setData(null);
    setResult(null);
    setError('');
    setApproved(false);
    setId('');
    setTools([]);
    void refresh().catch(e => setError(String(e)));
  }, [kind, sessionId, workspace]);

  async function act(fn: () => Promise<any>, reload = true) {
    setBusy(true);
    setError('');
    try {
      setResult(await fn());
      if (reload) await refresh();
      onChange();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      setApproved(false);
    }
  }

  const confirm = (
    <label className="integration-check">
      <input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} /> Autorizar explicitamente a próxima ação indicada
    </label>
  );
  const action = (label: string, fn: () => Promise<any>, needsApproval = false, reload = true) => (
    <button disabled={busy || (needsApproval && !approved)} className="subtle-action" onClick={() => void act(fn, reload)}>
      {label}
    </button>
  );

  const title = ({ mcp: 'Integrações (MCP e Plugins)', automations: 'Automações', memory: 'Memória', learning: 'Evolution' } as Record<string, string>)[kind] || kind;

  if (!sessionId && (kind === 'mcp' || kind === 'automations')) {
    return (
      <div className="studio-page integration-page">
        <h2>{title}</h2>
        <p className="studio-caption">Abra ou crie uma sessão no projeto desejado para registrar e autorizar integrações de runtime.</p>
      </div>
    );
  }

  return (
    <div className="studio-page integration-page">
      <h2>{title}</h2>
      {error && (
        <p role="alert" className="studio-error">
          {error}
        </p>
      )}
      {kind === 'mcp' && (
        <div className="v07-cli-row" style={{ marginBottom: 10 }}>
          <button className={subTab === 'mcp' ? 'action-btn' : 'subtle-action'} onClick={() => setSubTab('mcp')}>
            Servidores MCP
          </button>
          <button className={subTab === 'plugins' ? 'action-btn' : 'subtle-action'} onClick={() => setSubTab('plugins')}>
            Plugins internos
          </button>
        </div>
      )}
      {action('Atualizar', refresh, false, false)}

      {activeKind === 'mcp' && (
        <>
          <p className="studio-caption">
            HTTP ou processo local stdio. O cadastro e a conexão exigem confirmação e respeitam a política da sessão.
          </p>
          <label className="studio-label">Transporte MCP
            <select aria-label="Transporte MCP" value={mcpTransport} onChange={e => setMcpTransport(e.target.value as 'http' | 'stdio')}>
              <option value="http">HTTP</option><option value="stdio">Processo local (stdio)</option>
            </select>
          </label>
          <label className="studio-label">
            ID do endpoint
            <input aria-label="ID do endpoint" value={id} onChange={e => { setId(e.target.value); setTools([]); }} />
          </label>
          {mcpTransport === 'http' ? (
            <label className="studio-label">URL MCP
              <input aria-label="URL MCP" value={url} onChange={e => setUrl(e.target.value)} placeholder="http://127.0.0.1:PORT/mcp" />
            </label>
          ) : (<>
            <label className="studio-label">Executável MCP
              <input aria-label="Executável MCP" value={mcpCommand} onChange={e => setMcpCommand(e.target.value)} placeholder="node" />
            </label>
            <label className="studio-label">Argumentos do processo MCP (lista JSON)
              <textarea aria-label="Argumentos do processo MCP" value={mcpProcessArgs} onChange={e => setMcpProcessArgs(e.target.value)} rows={3} />
            </label>
            <label className="studio-label">Diretório de trabalho opcional
              <input aria-label="Diretório de trabalho MCP" value={mcpCwd} onChange={e => setMcpCwd(e.target.value)} />
            </label>
          </>)}
          <label className="studio-label">Versão de protocolo
            <select aria-label="Protocolo MCP" value={mcpProtocol} onChange={e => setMcpProtocol(e.target.value)}>
              <option value="auto">Automática</option><option value="2025-11-25">2025-11-25</option><option value="2026-07-28">2026-07-28</option><option value="2025-06-18">2025-06-18</option>
            </select>
          </label>
          <label className="integration-check"><input aria-label="Habilitar Tasks MCP" type="checkbox" checked={mcpTasks} onChange={e => setMcpTasks(e.target.checked)} /> Habilitar Tasks quando suportado pelo servidor</label>
          {confirm}
          <div className="studio-actions">
            {action('Registrar endpoint', () => {
              const processArgs = mcpTransport === 'stdio' ? JSON.parse(mcpProcessArgs) : [];
              if (!Array.isArray(processArgs) || processArgs.some(value => typeof value !== 'string')) throw Error('Argumentos devem ser uma lista JSON de textos');
              return integrate('mcp', 'register', { id, transport: mcpTransport, protocolVersion: mcpProtocol, tasksEnabled: mcpTasks, ...(mcpTransport === 'stdio' ? { command: mcpCommand, args: processArgs, ...(mcpCwd.trim() ? { cwd: mcpCwd.trim() } : {}) } : { url }) });
            }, true)}
            {action('Conectar MCP', () => integrate('mcp', 'start', { id }), true)}
            {action('Desconectar MCP', () => integrate('mcp', 'stop', { id }))}
            {action('Listar ferramentas MCP', async () => {
              const r = await integrate('mcp', 'tools', { id });
              setTools(r);
              return r;
            })}
          </div>
          {data?.endpoints?.map((e: any) => (
            <button className="studio-history" key={e.id} onClick={() => { setId(e.id); setUrl(e.url || ''); setMcpTransport(e.transport === 'stdio' ? 'stdio' : 'http'); setMcpCommand(e.command || ''); setMcpProtocol(e.protocolVersion || 'auto'); setTools([]); }}>
              {e.id} · {e.transport || 'http'}
              <small>{e.status}</small>
            </button>
          ))}
          <label className="studio-label">
            Ferramenta MCP
            <select aria-label="Ferramenta MCP" value={name} onChange={e => setName(e.target.value)}>
              <option value="">Escolher</option>
              {tools.map(t => (
                <option key={t.name}>{t.name}</option>
              ))}
            </select>
          </label>
          <label className="studio-label">
            Argumentos JSON
            <textarea value={args} onChange={e => setArgs(e.target.value)} rows={3} />
          </label>
          <label className="integration-check"><input aria-label="Aguardar conclusão da Task" type="checkbox" checked={mcpWaitForTask} onChange={e => setMcpWaitForTask(e.target.checked)} /> Aguardar conclusão da Task</label>
          {action('Executar ferramenta MCP', async () => { const response = await integrate('mcp', 'call', { id, name, args: JSON.parse(args), waitForTask: mcpWaitForTask }); if (response?.task?.taskId) setMcpTaskId(response.task.taskId); return response; }, true)}
          <h3>Tasks MCP</h3>
          <label className="studio-label">ID da Task
            <input aria-label="ID da Task MCP" value={mcpTaskId} onChange={e => setMcpTaskId(e.target.value)} />
          </label>
          <label className="studio-label">Respostas da Task (JSON)
            <textarea aria-label="Respostas da Task MCP" value={mcpTaskInput} onChange={e => setMcpTaskInput(e.target.value)} rows={3} />
          </label>
          <div className="studio-actions">
            {action('Consultar Task', () => integrate('mcp', 'taskGet', { id, taskId: mcpTaskId }))}
            {action('Responder Task', () => integrate('mcp', 'taskUpdate', { id, taskId: mcpTaskId, inputResponses: JSON.parse(mcpTaskInput) }), true)}
            {action('Cancelar Task', () => integrate('mcp', 'taskCancel', { id, taskId: mcpTaskId }), true)}
          </div>
        </>
      )}

      {activeKind === 'plugins' && (
        <>
          <p className="studio-caption">
            Extensão interna auditada: runtime-audit. Plugins externos não são instalados nem executados automaticamente.
          </p>
          {confirm}
          <div className="studio-actions">
            {action('Registrar plugin interno', () => integrate('plugin', 'install'), true)}
            {action('Ativar plugin interno', () => integrate('plugin', 'enable'), true)}
            {action('Desativar plugin interno', () => integrate('plugin', 'disable'), true)}
          </div>
          <pre className="v05-code">{json(pluginData)}</pre>
        </>
      )}

      {kind === 'automations' && (
        <>
          <p className="studio-caption">
            Agendamento persistente de inspeção somente leitura enquanto o gateway está aberto; não instala serviço de sistema.
          </p>
          <label className="studio-label">
            Arquivo relativo
            <input aria-label="Arquivo agendado" value={path} onChange={e => setPath(e.target.value)} />
          </label>
          <label className="studio-label">
            Data/hora ISO com fuso
            <input aria-label="Data do agendamento" value={when} onChange={e => setWhen(e.target.value)} placeholder="2026-12-12T22:00:00-03:00" />
          </label>
          <label className="studio-label">
            Intervalo em segundos (opcional)
            <input type="number" value={interval} onChange={e => setIntervalValue(e.target.value)} />
          </label>
          <label className="studio-label">
            Máximo de execuções
            <input type="number" value={runs} onChange={e => setRuns(e.target.value)} />
          </label>
          {confirm}
          {action('Agendar inspeção', () => integrate('schedule', 'add', { path, runAt: when, intervalMs: interval ? Number(interval) * 1000 : null, maxRuns: Number(runs) }), true)}
          {data?.items?.map((s: any) => (
            <div className="studio-job" key={s.id}>
              <strong>
                {s.args.path} · {s.state}
              </strong>
              <p>
                {s.completedRuns}/{s.maxRuns} · {new Date(s.nextAt).toLocaleString('pt-BR')}
              </p>
              <pre className="v05-code">{json(s.runs)}</pre>
              {action('Cancelar agendamento', () => integrate('schedule', 'cancel', { id: s.id }))}
              {['failed', 'interrupted'].includes(s.state) && action('Confirmar encerramento e rearmar', () => integrate('schedule', 'rearm', { id: s.id }), true)}
            </div>
          ))}
        </>
      )}

      {kind === 'memory' && (
        <>
          <p className="studio-caption">
            Conhecimento explícito com escopos separados (Pessoal, Projeto, Agente), revisões auditáveis e arquivamento reversível.
          </p>
          <div className="v07-cli-row">
            <label className="studio-label" style={{ flex: 1 }}>
              Chave da memória
              <input value={name} onChange={e => setName(e.target.value)} placeholder="Ex.: padrao-commits" />
            </label>
            <label className="studio-label" style={{ width: 170 }}>
              Escopo
              <select value={layer} onChange={e => setLayer(e.target.value as any)}>
                <option value="PROJECT">Projeto</option>
                <option value="USER">Pessoal</option>
                <option value="AGENT">Agente</option>
              </select>
            </label>
          </div>
          <label className="studio-label">
            Conteúdo
            <textarea rows={4} value={text} onChange={e => setText(e.target.value)} />
          </label>
          {confirm}
          <div className="studio-actions">
            {action('Guardar memória', () => call('memory.write', { key: name, text, layer }))}
            {sessionId && action('Revisar selecionada', () => call('memory.revise', { id, text }))}
            {sessionId && action('Arquivar selecionada', () => call('memory.archive', { id, approved }), true)}
            {sessionId && action('Histórico', () => call('memory.history', { id }), false, false)}
          </div>
          {Array.isArray(data) &&
            data.map((m: any) => (
              <button className="studio-history" key={m.id} onClick={() => { setId(m.id); setName(m.key); setText(m.text); }}>
                {m.key} · v{m.revision}
                <small>
                  {m.layer} · {m.source}
                </small>
              </button>
            ))}
        </>
      )}

      {kind === 'learning' && (
        <>
          <p className="studio-caption">
            Propostas baseadas em falhas observadas, revisão independente e aprovação explícita do usuário. Nunca altera permissões, prompts principais ou Skills silenciosamente.
          </p>
          {sessionId ? (
            <>
              <label className="studio-label">
                Falha observada
                <select value={eventId} onChange={e => setEventId(e.target.value)}>
                  <option value="">Selecionar</option>
                  {events.map(e => (
                    <option key={e.id} value={e.id}>
                      {e.stage} · {e.detail?.error || e.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="studio-label">
                Título da proposta
                <input value={name} onChange={e => setName(e.target.value)} />
              </label>
              <label className="studio-label">
                Procedimento proposto
                <textarea value={text} onChange={e => setText(e.target.value)} rows={4} />
              </label>
              <label className="studio-label">
                Versão base
                <input type="number" value={base} onChange={e => setBase(e.target.value)} />
              </label>
              {action('Propor melhoria', () => call('learning.propose', { eventId, title: name, procedure: text, expectedBase: Number(base) }))}
            </>
          ) : (
            <p className="studio-caption">Visualizando propostas do projeto. Abra uma sessão com falha registrada para criar ou verificar novas propostas.</p>
          )}
          {Array.isArray(data) &&
            data.map((p: any) => (
              <button className="studio-history" key={p.id} onClick={() => { setId(p.id); setName(p.title); setText(p.procedure); }}>
                {p.title}
                <small>{p.state}</small>
              </button>
            ))}
          {sessionId && (
            <>
              <label className="studio-label">
                Modelo revisor independente
                <select value={model} onChange={e => setModel(e.target.value)}>
                  <option value="">Escolher</option>
                  {models
                    .filter(m => m.online)
                    .map(m => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                </select>
              </label>
              <label className="studio-label">
                Arquivo de evidência relativo
                <input value={path} onChange={e => setPath(e.target.value)} />
              </label>
              {confirm}
              <div className="studio-actions">
                {action('Verificar proposta', () => call('learning.verify', { id, model, path }))}
                {action('Aprovar proposta', () => call('learning.approve', { id, approved }), true)}
              </div>
            </>
          )}
        </>
      )}

      {result != null && <pre className="v05-code integration-result">{json(result)}</pre>}
    </div>
  );
}
