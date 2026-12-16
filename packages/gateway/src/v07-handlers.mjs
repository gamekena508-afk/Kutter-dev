import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, stat, writeFile, copyFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { CentralConfigStore, discoverLocalServices, testProviderEndpoint } from '../../config/src/store.mjs';
import { HARNESS_CONTEXT_LIMITS, ToolPolicy, composeExecutionSystemPrompt } from './engine.mjs';
import { projectKey, redact } from '../../inspector/src/index.mjs';
import { assembleContext } from '../../inspector/src/context.mjs';

const ALLOWED_TEXT_EXT = new Set([
  '.txt', '.md', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.html', '.htm',
  '.py', '.lua', '.rs', '.go', '.java', '.c', '.cpp', '.h', '.cs', '.rb', '.php', '.sh', '.ps1',
  '.yml', '.yaml', '.toml', '.xml', '.sql', '.csv', '.ini', '.cfg', '.log'
]);
const ALLOWED_IMAGE_MIME = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp']
]);
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'target', '.vite', '.kutter-quarantine', 'backups', 'secrets', 'credentials']);

function safeFileName(name) {
  const base = String(name || 'anexo').replace(/^.*[\\/]/, '').replace(/[^A-Za-z0-9._ -]/g, '_').trim();
  return (base || 'anexo').slice(0, 120);
}

/**
 * Lightweight local PDF text extractor for uncompressed/plain streams and metadata.
 * Reports honestly when a PDF uses compressed object streams or scanned images.
 */
function extractBasicPdfInfo(buffer) {
  const latin = buffer.toString('latin1');
  const pageMatches = latin.match(/\/Type\s*\/Page\b/g);
  const pageCount = pageMatches ? pageMatches.length : null;
  const chunks = [];
  const regex = /\(([^()\\]{2,200})\)\s*Tj/g;
  let m;
  while ((m = regex.exec(latin)) !== null && chunks.length < 250) {
    const cleaned = m[1].replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ').trim();
    if (cleaned.length >= 2) chunks.push(cleaned);
  }
  const text = chunks.join(' ').slice(0, 12000);
  return {
    pageCount,
    extractedText: text,
    extractionNote: text
      ? 'Texto extraído localmente de blocos legíveis do PDF.'
      : 'PDF validado localmente; conteúdo comprimido ou baseado em imagem não pôde ser extraído sem motor OCR/PDF externo.'
  };
}

export function createV07Handlers({
  dataRoot,
  store,
  inspector,
  skillStudio,
  evolution,
  memory,
  gateway,
  getWorkspace,
  event,
  policyFor,
  selectedSession
}) {
  const configStore = new CentralConfigStore(dataRoot);
  const uploadsRoot = join(dataRoot, 'uploads');
  const uploadRegistry = new Map();

  async function resolveWorkspaceTarget(params = {}) {
    if (params.sessionId) {
      const s = selectedSession(params.sessionId);
      return { workspace: s.workspace, projectId: projectKey(s.workspace), sessionId: s.id };
    }
    const ws = resolve(params.workspace || getWorkspace());
    return { workspace: ws, projectId: projectKey(ws), sessionId: null };
  }

  return {
    configStore,
    getUploadedAsset(id) {
      return uploadRegistry.get(id) || null;
    },
    handlers: {
      async 'config.get'() {
        return await configStore.read();
      },
      async 'config.update'({ patch, reason = 'ui-update' }) {
        if (!patch || typeof patch !== 'object') throw new Error('Patch de configuração inválido');
        return await configStore.write(patch, String(reason).slice(0, 80));
      },
      async 'config.history'({ limit = 20 } = {}) {
        return await configStore.history(Math.min(50, Math.max(1, Number(limit) || 20)));
      },
      async 'config.restore'({ snapshotId }) {
        return await configStore.restore(snapshotId);
      },
      async 'config.export'({ stripPrivatePaths = true } = {}) {
        return await configStore.exportSafe({ stripPrivatePaths: Boolean(stripPrivatePaths) });
      },
      async 'config.listSecrets'() {
        return await configStore.listSecrets();
      },
      async 'config.setSecret'({ name, value }) {
        return await configStore.setSecret(name, value);
      },
      async 'config.discover'(params = {}) {
        return await discoverLocalServices({
          checkRouter: params.checkRouter !== false,
          checkOllama: params.checkOllama !== false,
          checkClis: params.checkClis !== false,
          customBaseUrl: typeof params.customBaseUrl === 'string' ? params.customBaseUrl : '',
          apiKey: typeof params.apiKey === 'string' ? params.apiKey : ''
        });
      },
      async 'providers.test'({ kind, baseUrl, secretRef = '', apiKey = '' }) {
        const key = apiKey || (secretRef ? await configStore.getSecretValue(secretRef) : '');
        return await testProviderEndpoint({ kind, baseUrl, apiKey: key });
      },
      async 'projects.upsert'({ project }) {
        const cfg = await configStore.read();
        if (!project || typeof project.name !== 'string' || typeof project.path !== 'string') {
          throw new Error('Projeto requer nome e caminho');
        }
        const id = project.id || createHash('sha256').update(resolve(project.path)).digest('hex').slice(0, 12);
        const nextEntry = { ...project, id, updatedAt: new Date().toISOString() };
        const projects = [...cfg.projects.filter(p => p.id !== id), nextEntry];
        const saved = await configStore.write({ projects }, 'projects.upsert:' + id);
        return { project: saved.config.projects.find(p => p.id === id), config: saved.config };
      },
      async 'projects.archive'({ id, archived = true }) {
        const cfg = await configStore.read();
        const projects = cfg.projects.map(p => (p.id === id ? { ...p, archived: Boolean(archived), updatedAt: new Date().toISOString() } : p));
        return await configStore.write({ projects }, 'projects.archive:' + id);
      },
      async 'agents.profiles.list'() {
        const cfg = await configStore.read();
        return cfg.agents.filter(a => !a.archived);
      },
      async 'agents.profiles.upsert'({ agent }) {
        const cfg = await configStore.read();
        if (!agent || typeof agent.name !== 'string') throw new Error('Agente requer nome');
        const id = agent.id || agent.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || randomUUID().slice(0, 8);
        const nextEntry = { ...agent, id };
        const agents = [...cfg.agents.filter(a => a.id !== id), nextEntry];
        const saved = await configStore.write({ agents }, 'agents.upsert:' + id);
        return { agent: saved.config.agents.find(a => a.id === id), agents: saved.config.agents };
      },
      async 'agents.profiles.archive'({ id }) {
        const cfg = await configStore.read();
        const agents = cfg.agents.map(a => (a.id === id ? { ...a, archived: true, enabled: false } : a));
        return await configStore.write({ agents }, 'agents.archive:' + id);
      },
      async 'attachments.upload'({ sessionId = null, name, mime = '', dataBase64 }) {
        if (typeof dataBase64 !== 'string' || !dataBase64.length) throw new Error('Conteúdo de anexo ausente');
        const cleanBase64 = dataBase64.replace(/^data:[^;]+;base64,/, '');
        const buffer = Buffer.from(cleanBase64, 'base64');
        if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
          throw new Error('Anexo deve ter entre 1 byte e 4 MB');
        }
        const safeName = safeFileName(name);
        const ext = extname(safeName).toLowerCase();
        const sha256 = createHash('sha256').update(buffer).digest('hex');
        const id = 'upl-' + sha256.slice(0, 16) + '-' + randomUUID().slice(0, 6);

        let kind = 'unsupported';
        let normalizedMime = String(mime || '').toLowerCase();
        let text = '';
        let src = '';
        let pdfInfo = null;
        let warning = '';

        if (ALLOWED_IMAGE_MIME.has(normalizedMime) || ['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
          kind = 'image';
          if (!ALLOWED_IMAGE_MIME.has(normalizedMime)) {
            normalizedMime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
          }
          src = 'data:' + normalizedMime + ';base64,' + buffer.toString('base64');
          warning = 'Imagem validada. Será enviada ao provedor apenas se o modelo selecionado suportar visão.';
        } else if (normalizedMime === 'application/pdf' || ext === '.pdf') {
          kind = 'pdf';
          normalizedMime = 'application/pdf';
          pdfInfo = extractBasicPdfInfo(buffer);
          text = pdfInfo.extractedText;
          warning = pdfInfo.extractionNote;
        } else if (ALLOWED_TEXT_EXT.has(ext) || normalizedMime.startsWith('text/') || normalizedMime === 'application/json') {
          kind = 'text';
          normalizedMime = normalizedMime || 'text/plain';
          text = buffer.toString('utf8').slice(0, 16000);
          warning = 'Arquivo de texto/código processado localmente; o trecho anexado será enviado com a mensagem.';
        } else {
          throw new Error('Tipo de anexo não suportado (' + (normalizedMime || ext || 'desconhecido') + '). Use imagens PNG/JPEG/WEBP, PDF ou arquivos de código/texto.');
        }

        await mkdir(uploadsRoot, { recursive: true, mode: 0o700 });
        const storedPath = join(uploadsRoot, id + '-' + safeName);
        await writeFile(storedPath, buffer);

        const record = {
          id,
          name: safeName,
          path: 'upload://' + id + '/' + safeName,
          storedPath,
          kind,
          mime: normalizedMime,
          size: buffer.length,
          sha256,
          src: src || undefined,
          text: text || undefined,
          pageCount: pdfInfo?.pageCount ?? null,
          warning,
          processingScope: kind === 'pdf' && !text ? 'local-only' : 'sent-with-prompt'
        };
        uploadRegistry.set(id, record);
        if (sessionId) {
          event(sessionId, 'artifact', {
            origin: 'upload',
            input: { name: safeName, id, kind },
            result: { sha256, size: buffer.length, mime: normalizedMime, phase: 'local-preview' }
          });
        }
        return {
          id: record.id,
          name: record.name,
          path: record.path,
          kind: record.kind,
          mime: record.mime,
          size: record.size,
          sha256: record.sha256,
          src: record.src,
          textPreview: record.text ? record.text.slice(0, 1200) : undefined,
          pageCount: record.pageCount,
          warning: record.warning,
          processingScope: record.processingScope
        };
      },
      async 'editor.read'(params = {}) {
        const { workspace } = await resolveWorkspaceTarget(params);
        const pol = params.sessionId ? policyFor(params.sessionId) : new ToolPolicy(workspace);
        const target = await pol.resolveFile(params.path);
        const info = await stat(target);
        if (!info.isFile() || info.size > 512 * 1024) throw new Error('Arquivo excede o limite de 512 KB para edição segura');
        const content = await readFile(target, 'utf8');
        const sha256 = createHash('sha256').update(content).digest('hex');
        return { path: relative(await realpath(workspace), target), content, sha256, bytes: info.size };
      },
      async 'editor.save'(params = {}) {
        const { workspace, sessionId } = await resolveWorkspaceTarget(params);
        if (params.confirmed !== true) throw new Error('Confirmação explícita obrigatória para salvar alterações no arquivo');
        if (typeof params.content !== 'string' || Buffer.byteLength(params.content) > 512 * 1024) {
          throw new Error('Conteúdo inválido ou acima de 512 KB');
        }
        if (sessionId) {
          if (store.executionState(sessionId).effective.effectiveReadOnly) {
            throw new Error('Política atual da sessão é somente leitura');
          }
        }
        const pol = sessionId ? policyFor(sessionId) : new ToolPolicy(workspace);
        const root = await realpath(workspace);
        const target = await pol.resolveFile(params.path, true);
        let backupRel = null;
        let previousContent = null;
        try {
          const prevStat = await stat(target);
          if (prevStat.isFile()) {
            previousContent = await readFile(target, 'utf8');
            const quarantineDir = join(root, '.kutter-quarantine', 'editor-backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 6));
            const rel = relative(root, target);
            const backupPath = join(quarantineDir, rel);
            await mkdir(dirname(backupPath), { recursive: true });
            await copyFile(target, backupPath);
            backupRel = relative(root, backupPath);
          }
        } catch {}
        await writeFile(target, params.content, 'utf8');
        const sha256 = createHash('sha256').update(params.content).digest('hex');
        const relPath = relative(root, target);
        if (sessionId) {
          event(sessionId, 'tool', {
            origin: 'code-editor',
            input: { name: 'editor.save', path: relPath },
            result: { status: 'saved', path: relPath, sha256, bytes: Buffer.byteLength(params.content), backup: backupRel }
          });
        }
        return {
          path: relPath,
          sha256,
          bytes: Buffer.byteLength(params.content),
          backup: backupRel,
          changed: previousContent !== params.content
        };
      },
      async 'search.universal'({ query = '', sessionId = null, workspace = '' } = {}) {
        const q = String(query || '').trim().toLocaleLowerCase('pt-BR');
        const target = await resolveWorkspaceTarget({ sessionId, workspace });
        const cfg = await configStore.read();
        const sessions = store.list();
        const results = {
          files: [],
          code: [],
          projects: [],
          sessions: [],
          prompts: [],
          skills: [],
          agents: [],
          events: []
        };

        results.projects = cfg.projects
          .filter(p => !p.archived && (!q || (p.name + ' ' + p.path + ' ' + p.description).toLocaleLowerCase('pt-BR').includes(q)))
          .slice(0, 12)
          .map(p => ({ id: p.id, name: p.name, path: p.path, description: p.description }));

        results.sessions = sessions
          .filter(s => !q || (s.title + ' ' + s.workspace).toLocaleLowerCase('pt-BR').includes(q))
          .slice(0, 12)
          .map(s => ({ id: s.id, title: s.title, workspace: s.workspace }));

        results.agents = cfg.agents
          .filter(a => !a.archived && (!q || (a.name + ' ' + a.role + ' ' + a.instructions).toLocaleLowerCase('pt-BR').includes(q)))
          .slice(0, 12)
          .map(a => ({ id: a.id, name: a.name, role: a.role, model: a.model }));

        const prompts = inspector.modules(target.projectId);
        results.prompts = prompts
          .filter(p => !q || (p.name + ' ' + p.content).toLocaleLowerCase('pt-BR').includes(q))
          .slice(0, 10)
          .map(p => ({ id: p.id, name: p.name, version: p.version, enabled: p.enabled }));

        const authorialSkills = skillStudio.list(target.projectId);
        results.skills = authorialSkills
          .filter(s => !q || (s.id + ' ' + (s.content || '')).toLocaleLowerCase('pt-BR').includes(q))
          .slice(0, 10)
          .map(s => ({ id: s.id, version: s.version, enabled: s.enabled }));

        if (target.sessionId) {
          const evs = inspector.events(target.projectId, target.sessionId, 100);
          results.events = evs
            .filter(e => !q || JSON.stringify(e).toLocaleLowerCase('pt-BR').includes(q))
            .slice(0, 10)
            .map(e => ({ id: e.id, stage: e.stage, origin: e.origin, status: e.status, at: e.at }));
        }

        // Bounded file & code search within authorized workspace
        try {
          const root = await realpath(target.workspace);
          const walk = async (dir, depth = 0) => {
            if (depth > 4 || (results.files.length >= 20 && results.code.length >= 12)) return;
            const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
              if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
              const full = join(dir, entry.name);
              const rel = relative(root, full);
              if (entry.isDirectory()) {
                await walk(full, depth + 1);
                continue;
              }
              if (!entry.isFile()) continue;
              if (results.files.length < 20 && (!q || rel.toLocaleLowerCase('pt-BR').includes(q))) {
                results.files.push({ name: entry.name, path: rel });
              }
              if (q.length >= 2 && results.code.length < 12 && ALLOWED_TEXT_EXT.has(extname(entry.name).toLowerCase())) {
                const st = await stat(full).catch(() => null);
                if (st && st.size <= 128 * 1024) {
                  const content = await readFile(full, 'utf8').catch(() => '');
                  const idx = content.toLocaleLowerCase('pt-BR').indexOf(q);
                  if (idx >= 0) {
                    const line = content.slice(0, idx).split(/\r?\n/).length;
                    const snippet = content.slice(Math.max(0, idx - 30), idx + 90).replace(/\s+/g, ' ').trim();
                    results.code.push({ path: rel, line, snippet });
                  }
                }
              }
            }
          };
          await walk(root);
        } catch {}

        return results;
      },
      async 'context.analyze'({ sessionId = null, workspace = '', draft = '', model = '', effort = '' } = {}) {
        const target = await resolveWorkspaceTarget({ sessionId, workspace });
        const draftText = String(draft || '');
        const components = [];
        const warnings = [];
        const seenHashes = new Map();

        const modules = inspector.modules(target.projectId);
        for (const m of modules) {
          if (!m.enabled) continue;
          const text = String(m.content || '');
          const hash = createHash('sha256').update(text.trim()).digest('hex').slice(0, 12);
          const tokens = Math.ceil(text.length / 4);
          if (seenHashes.has(hash) && text.trim().length > 20) {
            warnings.push({ kind: 'duplicate', severity: 'warning', message: 'Instrução duplicada entre "' + seenHashes.get(hash) + '" e "' + m.name + '"' });
          } else {
            seenHashes.set(hash, m.name);
          }
          components.push({ id: m.id, name: m.name, category: 'instructions', estimatedTokens: tokens, protected: m.id === 'policy' || m.id === 'safety' });
        }

        const memories = memory.list(
          { projectId: target.projectId, ...(target.sessionId ? { sessionId: target.sessionId } : {}) },
          100
        );
        const memTokens = memories.reduce((sum, item) => sum + Math.ceil(String(item.text || '').length / 4), 0);
        components.push({ id: 'memory', name: 'Memória do projeto (' + memories.length + ')', category: 'memory', estimatedTokens: memTokens, protected: false });

        const skills = skillStudio.list(target.projectId).filter(s => s.enabled);
        const skillTokens = skills.reduce((sum, item) => sum + Math.ceil(String(item.content || '').length / 4), 0);
        components.push({ id: 'skills', name: 'Skills ativas (' + skills.length + ')', category: 'skills', estimatedTokens: skillTokens, protected: false });

        const history = target.sessionId ? store.messages(target.sessionId) : [];
        const histTokens = history.reduce((sum, m) => sum + Math.ceil(String(m.content || '').length / 4), 0);
        components.push({ id: 'history', name: 'Histórico da sessão (' + history.length + ' msgs)', category: 'history', estimatedTokens: histTokens, protected: false });

        const draftTokens = Math.ceil(draftText.length / 4);
        components.push({ id: 'draft', name: 'Rascunho atual', category: 'draft', estimatedTokens: draftTokens, protected: false });

        // Always-protected security/policy baseline
        components.unshift({ id: 'security-policy', name: 'Políticas de segurança e permissões (protegido)', category: 'security', estimatedTokens: 120, protected: true });

        const planningEstimatedTokens = components.reduce((s, c) => s + c.estimatedTokens, 0);

        // Compute effective assembled request estimate (same budgets used by chat.send / contextFor)
        let effectiveEstimatedTokens = null;
        let effectiveOmittedHistory = 0;
        let effectiveOmittedMemories = 0;
        try {
          const matchedSkills = [];
          if (draftText.trim().length > 1) {
            const words = [...new Set(draftText.trim().toLowerCase().split(/[^\p{L}\p{N}-]+/u).filter(w => w.length >= 4))].slice(0, 7);
            for (const token of words) {
              try {
                for (const res of evolution.retrieve({ projectId: target.projectId, query: token })) {
                  if (skillStudio.evolutionEnabled(target.projectId, res.id) && !matchedSkills.some(x => x.id === res.id)) matchedSkills.push(res);
                  if (matchedSkills.length >= 3) break;
                }
              } catch {}
              if (matchedSkills.length >= 3) break;
            }
            const matched = skillStudio.match(target.projectId, draftText);
            for (const item of matched.matches) {
              if (!matchedSkills.some(x => x.id === item.id) && matchedSkills.length < 3) matchedSkills.push(item);
            }
          }
          const recentWindow = target.sessionId ? store.recentMessages(target.sessionId) : { messages: [], total: 0 };
          const execution = target.sessionId ? store.execution(target.sessionId) : { mode: 'orchestrate', permission: 'ask' };
          const policyText = composeExecutionSystemPrompt(execution, { isolated: false });
          const assembled = assembleContext({
            inspector,
            projectId: target.projectId,
            sessionId: target.sessionId || 'preview',
            history: recentWindow.messages.map(({ role, content }) => ({ role, content })),
            userDraft: draftText,
            memories,
            skills: matchedSkills,
            query: draftText,
            policy: policyText,
            totalHistoryCount: recentWindow.total
          });
          effectiveEstimatedTokens = assembled.estimatedTokens;
          effectiveOmittedHistory = assembled.optimization?.omittedHistory ?? 0;
          effectiveOmittedMemories = assembled.optimization?.omittedMemories ?? 0;
        } catch (err) {
          warnings.push({
            kind: 'assembly-limit',
            severity: 'warning',
            message: 'Falha ao montar prévia efetiva do contexto: ' + String(err?.message || err).slice(0, 200)
          });
        }

        const requestedModel = typeof model === 'string' && model.trim() ? model.trim() : null;
        let selectedRoute = null;
        if (requestedModel && gateway) {
          const routes = await gateway.models({ fresh: false }).catch(() => []);
          selectedRoute = routes.find(x => x.id === requestedModel) || null;
        }

        const contextWindow = selectedRoute && typeof selectedRoute.context === 'number' && selectedRoute.context > 0 ? selectedRoute.context : null;
        const contextSource = selectedRoute?.contextSource || 'unavailable';
        const maxOutput = selectedRoute && typeof selectedRoute.maxOutput === 'number' && selectedRoute.maxOutput > 0 ? selectedRoute.maxOutput : null;
        const maxOutputSource = selectedRoute?.maxOutputSource || 'unavailable';
        const usableInputAfterMaxOutput = contextWindow && maxOutput && maxOutput < contextWindow ? contextWindow - maxOutput : null;

        const usedForWindow = effectiveEstimatedTokens ?? planningEstimatedTokens;
        const percentOfAdvertisedWindow = contextWindow && usedForWindow != null
          ? Number(((usedForWindow / contextWindow) * 100).toFixed(2))
          : null;
        const remainingEstimatedTokens = contextWindow && usedForWindow != null
          ? contextWindow - usedForWindow
          : null;
        const exceedsAdvertisedWindow = Boolean(contextWindow && usedForWindow != null && usedForWindow > contextWindow);

        if (contextWindow != null && usedForWindow != null) {
          if (usedForWindow > contextWindow) {
            warnings.push({
              kind: 'capacity-exceeded',
              severity: 'critical',
              message: 'Envio estimado (' + usedForWindow.toLocaleString('pt-BR') + ' tokens) excede a janela de contexto conhecida do modelo (' + contextWindow.toLocaleString('pt-BR') + ' tokens).'
            });
          } else if (usableInputAfterMaxOutput != null && usedForWindow > usableInputAfterMaxOutput) {
            warnings.push({
              kind: 'output-reserve',
              severity: 'warning',
              message: 'Envio estimado (' + usedForWindow.toLocaleString('pt-BR') + ' tokens) invade a reserva máxima de saída anunciada (' + maxOutput.toLocaleString('pt-BR') + ' tokens de ' + contextWindow.toLocaleString('pt-BR') + ').'
            });
          } else if (percentOfAdvertisedWindow !== null && percentOfAdvertisedWindow >= 85) {
            warnings.push({
              kind: 'capacity-high',
              severity: 'warning',
              message: 'Uso estimado em ' + percentOfAdvertisedWindow.toLocaleString('pt-BR') + '% da janela conhecida (' + contextWindow.toLocaleString('pt-BR') + ' tokens).'
            });
          } else if (percentOfAdvertisedWindow !== null && percentOfAdvertisedWindow >= 70) {
            warnings.push({
              kind: 'capacity-elevated',
              severity: 'info',
              message: 'Uso estimado em ' + percentOfAdvertisedWindow.toLocaleString('pt-BR') + '% da janela conhecida (' + contextWindow.toLocaleString('pt-BR') + ' tokens).'
            });
          }
        }

        if (effectiveEstimatedTokens != null && planningEstimatedTokens > effectiveEstimatedTokens && (effectiveOmittedHistory > 0 || effectiveOmittedMemories > 0)) {
          warnings.push({
            kind: 'harness-budget',
            severity: 'info',
            message: 'O envio efetivo estimado (' + effectiveEstimatedTokens.toLocaleString('pt-BR') + ' tokens) é menor que o inventário total de planejamento (' + planningEstimatedTokens.toLocaleString('pt-BR') + ' tokens) devido aos orçamentos locais do harness; histórico e memórias completos seguem preservados.'
          });
        }

        const activeEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : null;
        const effortNote = activeEffort
          ? 'Thinking ativo (' + activeEffort + '): tokens internos de raciocínio consomem orçamento de saída no provedor e não são medidos antes do envio.'
          : null;

        // P10 observability: account for tool schemas, observed tool results, rounds, output reserve and cache (never inventing measurements)
        let toolsSchemaEstimatedTokens = 0;
        let toolResultsEstimatedTokens = 0;
        let observedRounds = 0;
        let observedCacheTokens = null;
        let observedInputTokens = null;
        let observedOutputTokens = null;
        if (target.sessionId) {
          try {
            const recentTrace = inspector.events(target.projectId, target.sessionId, 80);
            const lastModelReq = recentTrace.find(e => e.eventType === 'model.request' || (e.stage === 'model' && e.detail?.input?.toolSchemaEstimatedTokens != null));
            if (typeof lastModelReq?.detail?.input?.toolSchemaEstimatedTokens === 'number') {
              toolsSchemaEstimatedTokens = lastModelReq.detail.input.toolSchemaEstimatedTokens;
            }
            const toolEvs = recentTrace.filter(e => e.stage === 'tool' && e.status === 'completed').slice(0, 12);
            toolResultsEstimatedTokens = toolEvs.reduce((sum, e) => sum + Math.ceil(JSON.stringify(e.detail?.result?.output ?? '').length / 4), 0);
            const lastOutput = recentTrace.find(e => e.stage === 'output' && e.detail?.result);
            if (lastOutput?.detail?.result) {
              const r = lastOutput.detail.result;
              if (typeof r.steps === 'number') observedRounds = r.steps;
              if (typeof r.observedCacheTokens === 'number') observedCacheTokens = r.observedCacheTokens;
              if (typeof r.observedInputTokens === 'number') observedInputTokens = r.observedInputTokens;
              if (typeof r.observedOutputTokens === 'number') observedOutputTokens = r.observedOutputTokens;
            }
          } catch {}
        }
        if (toolsSchemaEstimatedTokens > 0) {
          components.push({
            id: 'tools-schema',
            name: 'Schemas de ferramentas ativas (última rodada)',
            category: 'tools',
            estimatedTokens: toolsSchemaEstimatedTokens,
            protected: false
          });
        }
        if (toolResultsEstimatedTokens > 0) {
          components.push({
            id: 'tool-results',
            name: 'Resultados recentes de ferramentas',
            category: 'tools',
            estimatedTokens: toolResultsEstimatedTokens,
            protected: false
          });
        }

        return {
          totalEstimatedTokens: planningEstimatedTokens,
          planningEstimatedTokens,
          effectiveEstimatedTokens,
          effectiveOmittedHistory,
          effectiveOmittedMemories,
          toolsSchemaEstimatedTokens,
          toolResultsEstimatedTokens,
          outputReserveTokens: maxOutput,
          observedMetrics: {
            rounds: observedRounds,
            inputTokens: observedInputTokens,
            outputTokens: observedOutputTokens,
            cacheTokens: observedCacheTokens
          },
          components,
          warnings,
          modelCapacity: {
            modelId: selectedRoute?.id ?? requestedModel,
            advertisedContextTokens: contextWindow,
            contextSource,
            advertisedMaxOutputTokens: maxOutput,
            maxOutputSource,
            usableInputAfterMaxOutput,
            percentOfAdvertisedWindow,
            remainingEstimatedTokens,
            exceedsAdvertisedWindow,
            effort: activeEffort,
            effortNote
          },
          harnessLimits: HARNESS_CONTEXT_LIMITS,
          protectedNote: 'Módulos essenciais de segurança e permissões não podem ser desativados.'
        };
      }
    }
  };
}
