import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

export const KUTTER_V07_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://kutter.local/schema/config/v2',
  title: 'Kutter V07 Central Configuration',
  type: 'object',
  required: ['schemaVersion', 'profile', 'projects', 'providers', 'models', 'agents', 'permissions', 'memory', 'ui'],
  properties: {
    schemaVersion: { const: 2 },
    onboardingCompleted: { type: 'boolean' },
    onboardingMode: { type: ['string', 'null'], enum: ['manual', 'auto', 'assisted', null] },
    profile: {
      type: 'object',
      required: ['userName', 'assistantName', 'language', 'theme'],
      properties: {
        userName: { type: 'string', minLength: 1, maxLength: 80 },
        assistantName: { type: 'string', minLength: 1, maxLength: 80 },
        language: { type: 'string', minLength: 2, maxLength: 20 },
        theme: { type: 'string', enum: ['dark', 'light', 'system'] },
        communicationStyle: { type: 'string', maxLength: 400 },
        personalInstructions: { type: 'string', maxLength: 4000 },
        autonomyLevel: { type: 'string', enum: ['ask', 'edits', 'auto'] }
      }
    },
    projects: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'name', 'path'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 120 },
          name: { type: 'string', minLength: 1, maxLength: 120 },
          path: { type: 'string', minLength: 1, maxLength: 1000 },
          description: { type: 'string', maxLength: 500 },
          preferredModel: { type: 'string', maxLength: 200 },
          mode: { type: 'string', enum: ['orchestrate', 'plan', 'execute'] },
          permission: { type: 'string', enum: ['ask', 'edits', 'auto'] },
          instructions: { type: 'string', maxLength: 4000 },
          pinnedFiles: { type: 'array', items: { type: 'string' } },
          enabledSkills: { type: 'array', items: { type: 'string' } },
          enabledAgents: { type: 'array', items: { type: 'string' } },
          memoryScope: { type: 'string', enum: ['isolated', 'shared'] },
          archived: { type: 'boolean' },
          updatedAt: { type: 'string' }
        }
      }
    },
    providers: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'name', 'kind', 'baseUrl', 'enabled'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 80 },
          name: { type: 'string', minLength: 1, maxLength: 120 },
          kind: { type: 'string', enum: ['noni', 'openai-compatible', 'ollama', 'gemini', 'custom'] },
          baseUrl: { type: 'string', minLength: 1, maxLength: 500 },
          enabled: { type: 'boolean' },
          secretRef: { type: 'string', maxLength: 120 },
          defaultModel: { type: 'string', maxLength: 200 }
        }
      }
    },
    models: {
      type: 'object',
      properties: {
        defaultModel: { type: 'string', maxLength: 200 },
        showExperimental: { type: 'boolean' },
        activePlanId: { type: 'string', maxLength: 80 },
        plans: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'name', 'roles'],
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              description: { type: 'string' },
              roles: {
                type: 'object',
                properties: {
                  orchestrator: { type: 'string' },
                  executor: { type: 'string' },
                  reviewer: { type: 'string' },
                  vision: { type: 'string' },
                  research: { type: 'string' },
                  fallback: { type: 'string' }
                }
              }
            }
          }
        }
      }
    },
    agents: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'name', 'role'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 80 },
          name: { type: 'string', minLength: 1, maxLength: 120 },
          role: { type: 'string', minLength: 1, maxLength: 120 },
          model: { type: 'string', maxLength: 200 },
          instructions: { type: 'string', maxLength: 4000 },
          skills: { type: 'array', items: { type: 'string' } },
          tools: { type: 'array', items: { type: 'string' } },
          permission: { type: 'string', enum: ['ask', 'edits', 'auto'] },
          maxSteps: { type: 'integer', minimum: 1, maximum: 100 },
          maxBudgetUsd: { type: ['number', 'null'] },
          acceptanceCriteria: { type: 'string', maxLength: 2000 },
          enabled: { type: 'boolean' },
          archived: { type: 'boolean' }
        }
      }
    },
    permissions: {
      type: 'object',
      properties: {
        defaultMode: { type: 'string', enum: ['orchestrate', 'plan', 'execute'] },
        defaultPermission: { type: 'string', enum: ['ask', 'edits', 'auto'] },
        allowShell: { type: 'boolean' }
      }
    },
    memory: {
      type: 'object',
      properties: {
        defaultScope: { type: 'string', enum: ['global', 'personal', 'project', 'agent'] },
        shareGlobalWithProjects: { type: 'boolean' }
      }
    },
    ui: {
      type: 'object',
      properties: {
        compactComposer: { type: 'boolean' },
        showTokenEstimate: { type: 'boolean' }
      }
    },
    skills: {
      type: 'object',
      properties: {
        directories: { type: 'array', items: { type: 'string', maxLength: 1000 } }
      }
    }
  }
};

export function createDefaultV07Config() {
  return {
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
    providers: [
      {
        id: 'local-router',
        name: 'Router Local (OpenAI compatível)',
        kind: 'noni',
        baseUrl: process.env.KUTTER_NONI_URL || 'http://127.0.0.1:20127',
        enabled: true,
        defaultModel: ''
      }
    ],
    models: {
      defaultModel: '',
      showExperimental: false,
      activePlanId: 'balanced',
      plans: [
        {
          id: 'balanced',
          name: 'Equilibrado',
          description: 'Plano padrão adaptável aos modelos disponíveis.',
          roles: { orchestrator: '', executor: '', reviewer: '', vision: '', research: '', fallback: '' }
        },
        {
          id: 'local-first',
          name: 'Local First',
          description: 'Prioriza modelos locais (Ollama / router local).',
          roles: { orchestrator: '', executor: '', reviewer: '', vision: '', research: '', fallback: '' }
        }
      ]
    },
    agents: [
      {
        id: 'orchestrator',
        name: 'Orquestrador',
        role: 'Coordenação da missão',
        model: '',
        instructions: 'Planeje tarefas, coordene executores e valide resultados sem inventar evidências.',
        skills: [],
        tools: ['read_file', 'search_text', 'git_diff'],
        permission: 'ask',
        maxSteps: 20,
        maxBudgetUsd: null,
        acceptanceCriteria: 'Plano claro e verificação objetiva antes de concluir.',
        enabled: true
      },
      {
        id: 'executor',
        name: 'Executor',
        role: 'Implementação técnica',
        model: '',
        instructions: 'Implemente mudanças mínimas e verificáveis dentro do escopo autorizado.',
        skills: [],
        tools: ['read_file', 'search_text', 'write_file', 'run_test', 'git_diff'],
        permission: 'ask',
        maxSteps: 25,
        maxBudgetUsd: null,
        acceptanceCriteria: 'Código compila e testes relevantes passam.',
        enabled: true
      },
      {
        id: 'reviewer',
        name: 'Revisor independente',
        role: 'Validação de resultados e evidências',
        model: '',
        instructions: 'Revise diffs, testes e evidências reais com postura crítica e independente.',
        skills: [],
        tools: ['read_file', 'search_text', 'git_diff'],
        permission: 'ask',
        maxSteps: 15,
        maxBudgetUsd: null,
        acceptanceCriteria: 'Aprovação somente com evidências reais e sem regressões.',
        enabled: true
      }
    ],
    permissions: {
      defaultMode: 'orchestrate',
      defaultPermission: 'ask',
      allowShell: false
    },
    memory: {
      defaultScope: 'project',
      shareGlobalWithProjects: false
    },
    ui: {
      compactComposer: true,
      showTokenEstimate: true
    }
  };
}

const VALID_MODES = new Set(['orchestrate', 'plan', 'execute']);
const VALID_PERMS = new Set(['ask', 'edits', 'auto']);
const READ_ONLY_SAFE_TOOLS = new Set([
  'read_file', 'list_files', 'find_files', 'search_text',
  'git_status', 'git_diff', 'read_logs', 'search_logs',
  'compare_files', 'screenshot', 'analyze_image', 'web_search', 'web_fetch'
]);
const normalizeMode = value => {
  if (value === 'review' || value === 'research') return 'plan';
  return VALID_MODES.has(value) ? value : 'orchestrate';
};
const normalizePerm = value => {
  if (value === 'readonly') return 'ask';
  return VALID_PERMS.has(value) ? value : 'ask';
};
const migrateExecutionPair = (rawMode, rawPerm) => {
  if (rawPerm === 'readonly') return { mode: 'plan', permission: 'ask' };
  return { mode: normalizeMode(rawMode), permission: normalizePerm(rawPerm) };
};
const VALID_THEMES = new Set(['dark', 'light', 'system']);
const VALID_PROVIDER_KINDS = new Set(['noni', 'openai-compatible', 'ollama', 'gemini', 'custom']);
const SECRET_PATTERN = /(sk-[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})/i;

export function validateV07Config(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error('Configuração deve ser um objeto JSON válido');
  }
  const serialized = JSON.stringify(candidate);
  if (SECRET_PATTERN.test(serialized)) {
    throw new Error('Chaves de API/segredos não podem ser gravados na configuração central; use o cofre local de segredos');
  }
  const base = createDefaultV07Config();
  const profile = { ...base.profile, ...(candidate.profile || {}) };
  if (typeof profile.userName !== 'string' || !profile.userName.trim() || profile.userName.length > 80) {
    throw new Error('profile.userName inválido');
  }
  if (typeof profile.assistantName !== 'string' || !profile.assistantName.trim() || profile.assistantName.length > 80) {
    throw new Error('profile.assistantName inválido');
  }
  if (!VALID_THEMES.has(profile.theme)) throw new Error('profile.theme inválido');
  if (profile.autonomyLevel === 'readonly') profile.autonomyLevel = 'ask';
  if (!VALID_PERMS.has(profile.autonomyLevel)) throw new Error('profile.autonomyLevel inválido');

  const projects = Array.isArray(candidate.projects) ? candidate.projects.map(p => {
    if (!p || typeof p.name !== 'string' || !p.name.trim() || typeof p.path !== 'string' || !p.path.trim()) {
      throw new Error('Projeto requer name e path válidos');
    }
    const { mode, permission } = migrateExecutionPair(p.mode, p.permission);
    return {
      id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : createHash('sha256').update(resolve(p.path)).digest('hex').slice(0, 12),
      name: p.name.trim().slice(0, 120),
      path: p.path.trim().slice(0, 1000),
      description: typeof p.description === 'string' ? p.description.slice(0, 500) : '',
      preferredModel: typeof p.preferredModel === 'string' ? p.preferredModel.slice(0, 200) : '',
      mode,
      permission,
      instructions: typeof p.instructions === 'string' ? p.instructions.slice(0, 4000) : '',
      pinnedFiles: Array.isArray(p.pinnedFiles) ? p.pinnedFiles.filter(x => typeof x === 'string').slice(0, 50) : [],
      enabledSkills: Array.isArray(p.enabledSkills) ? p.enabledSkills.filter(x => typeof x === 'string').slice(0, 50) : [],
      enabledAgents: Array.isArray(p.enabledAgents) ? p.enabledAgents.filter(x => typeof x === 'string').slice(0, 20) : [],
      memoryScope: p.memoryScope === 'shared' ? 'shared' : 'isolated',
      archived: Boolean(p.archived),
      updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString()
    };
  }) : base.projects;

  const providers = Array.isArray(candidate.providers) ? candidate.providers.map(pr => {
    if (!pr || typeof pr.id !== 'string' || !pr.id.trim() || typeof pr.name !== 'string' || !pr.name.trim()) {
      throw new Error('Provedor requer id e name válidos');
    }
    if (!VALID_PROVIDER_KINDS.has(pr.kind)) throw new Error('Tipo de provedor inválido: ' + pr.kind);
    let parsedUrl;
    try { parsedUrl = new URL(pr.baseUrl); } catch { throw new Error('URL de provedor inválida: ' + pr.baseUrl); }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('Protocolo de provedor deve ser http ou https');
    return {
      id: pr.id.trim().slice(0, 80),
      name: pr.name.trim().slice(0, 120),
      kind: pr.kind,
      baseUrl: pr.baseUrl.replace(/\/+$/, ''),
      enabled: Boolean(pr.enabled),
      secretRef: typeof pr.secretRef === 'string' ? pr.secretRef.slice(0, 120) : '',
      defaultModel: typeof pr.defaultModel === 'string' ? pr.defaultModel.slice(0, 200) : ''
    };
  }) : base.providers;

  const models = {
    defaultModel: typeof candidate.models?.defaultModel === 'string' ? candidate.models.defaultModel.slice(0, 200) : '',
    showExperimental: Boolean(candidate.models?.showExperimental),
    activePlanId: typeof candidate.models?.activePlanId === 'string' ? candidate.models.activePlanId : 'balanced',
    plans: Array.isArray(candidate.models?.plans) && candidate.models.plans.length ? candidate.models.plans : base.models.plans
  };

  const agents = Array.isArray(candidate.agents) ? candidate.agents.map(a => {
    if (!a || typeof a.id !== 'string' || !a.id.trim() || typeof a.name !== 'string' || !a.name.trim()) {
      throw new Error('Agente requer id e name válidos');
    }
    const legacyReadonlyAgent = a.permission === 'readonly';
    const rawTools = Array.isArray(a.tools) ? a.tools.filter(x => typeof x === 'string').slice(0, 30) : [];
    const safeTools = legacyReadonlyAgent
      ? (rawTools.length ? rawTools.filter(t => READ_ONLY_SAFE_TOOLS.has(t)) : ['read_file', 'list_files', 'find_files', 'search_text', 'git_status', 'git_diff'])
      : rawTools;
    return {
      id: a.id.trim().slice(0, 80),
      name: a.name.trim().slice(0, 120),
      role: typeof a.role === 'string' ? a.role.slice(0, 120) : 'Assistente',
      model: typeof a.model === 'string' ? a.model.slice(0, 200) : '',
      instructions: typeof a.instructions === 'string' ? a.instructions.slice(0, 4000) : '',
      skills: Array.isArray(a.skills) ? a.skills.filter(x => typeof x === 'string').slice(0, 50) : [],
      tools: safeTools,
      permission: normalizePerm(a.permission),
      maxSteps: Number.isInteger(a.maxSteps) && a.maxSteps >= 1 && a.maxSteps <= 100 ? a.maxSteps : 20,
      maxBudgetUsd: typeof a.maxBudgetUsd === 'number' && Number.isFinite(a.maxBudgetUsd) && a.maxBudgetUsd >= 0 ? a.maxBudgetUsd : null,
      acceptanceCriteria: typeof a.acceptanceCriteria === 'string' ? a.acceptanceCriteria.slice(0, 2000) : '',
      enabled: a.enabled !== false,
      archived: Boolean(a.archived)
    };
  }) : base.agents;

  const migratedDefault = migrateExecutionPair(
    candidate.permissions?.defaultMode ?? (candidate.profile?.autonomyLevel === 'readonly' ? 'plan' : 'orchestrate'),
    candidate.permissions?.defaultPermission ?? (candidate.profile?.autonomyLevel === 'readonly' ? 'readonly' : 'ask')
  );
  const permissions = {
    defaultMode: migratedDefault.mode,
    defaultPermission: migratedDefault.permission,
    allowShell: false
  };

  const memory = {
    defaultScope: ['global', 'personal', 'project', 'agent'].includes(candidate.memory?.defaultScope) ? candidate.memory.defaultScope : 'project',
    shareGlobalWithProjects: Boolean(candidate.memory?.shareGlobalWithProjects)
  };

  const ui = {
    compactComposer: candidate.ui?.compactComposer !== false,
    showTokenEstimate: candidate.ui?.showTokenEstimate !== false
  };

  const skills = {
    directories: Array.isArray(candidate.skills?.directories)
      ? [...new Set(candidate.skills.directories.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 1000)))].slice(0, 20)
      : []
  };

  return {
    schemaVersion: 2,
    onboardingCompleted: Boolean(candidate.onboardingCompleted),
    onboardingMode: ['manual', 'auto', 'assisted'].includes(candidate.onboardingMode) ? candidate.onboardingMode : null,
    profile,
    projects,
    providers,
    models,
    agents,
    permissions,
    memory,
    ui,
    skills
  };
}

export class CentralConfigStore {
  constructor(dataDir) {
    this.dataDir = resolve(dataDir);
    this.configPath = join(this.dataDir, 'kutter.config.json');
    this.historyDir = join(this.dataDir, 'config-history');
    this.secretsPath = join(this.dataDir, 'secrets.local.json');
  }

  async ensureDirs() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await mkdir(this.historyDir, { recursive: true, mode: 0o700 });
  }

  async read() {
    await this.ensureDirs();
    if (!existsSync(this.configPath)) {
      const initial = createDefaultV07Config();
      await writeFile(this.configPath, JSON.stringify(initial, null, 2), 'utf8');
      return initial;
    }
    const raw = await readFile(this.configPath, 'utf8');
    return validateV07Config(JSON.parse(raw));
  }

  async write(patch, reason = 'manual-update') {
    const current = await this.read();
    const merged = {
      ...current,
      ...patch,
      profile: patch.profile ? { ...current.profile, ...patch.profile } : current.profile,
      models: patch.models ? { ...current.models, ...patch.models } : current.models,
      permissions: patch.permissions ? { ...current.permissions, ...patch.permissions } : current.permissions,
      memory: patch.memory ? { ...current.memory, ...patch.memory } : current.memory,
      ui: patch.ui ? { ...current.ui, ...patch.ui } : current.ui
    };
    const next = validateV07Config(merged);
    const snapshotId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
    await writeFile(
      join(this.historyDir, snapshotId + '.json'),
      JSON.stringify({ id: snapshotId, savedAt: new Date().toISOString(), reason, config: current }, null, 2),
      'utf8'
    );
    await writeFile(this.configPath, JSON.stringify(next, null, 2), 'utf8');
    return { config: next, snapshotId };
  }

  async history(limit = 20) {
    await this.ensureDirs();
    const files = (await readdir(this.historyDir)).filter(f => f.endsWith('.json')).sort().reverse().slice(0, limit);
    const out = [];
    for (const file of files) {
      try {
        const entry = JSON.parse(await readFile(join(this.historyDir, file), 'utf8'));
        out.push({ id: entry.id || file.replace(/\.json$/, ''), savedAt: entry.savedAt, reason: entry.reason || 'update' });
      } catch {}
    }
    return out;
  }

  async restore(snapshotId) {
    if (typeof snapshotId !== 'string' || !/^[A-Za-z0-9T_-]+$/.test(snapshotId)) {
      throw new Error('Identificador de versão inválido');
    }
    const target = join(this.historyDir, snapshotId + '.json');
    if (!existsSync(target)) throw new Error('Versão de configuração não encontrada');
    const entry = JSON.parse(await readFile(target, 'utf8'));
    const restored = validateV07Config(entry.config);
    return await this.write(restored, 'restore:' + snapshotId);
  }

  async exportSafe({ stripPrivatePaths = true } = {}) {
    const cfg = await this.read();
    return {
      ...cfg,
      projects: stripPrivatePaths ? [] : cfg.projects,
      skills: stripPrivatePaths ? { directories: [] } : cfg.skills,
      providers: cfg.providers.map(p => ({ ...p, secretRef: p.secretRef ? 'configured-externally' : '' }))
    };
  }

  async listSecrets() {
    await this.ensureDirs();
    if (!existsSync(this.secretsPath)) return [];
    const data = JSON.parse(await readFile(this.secretsPath, 'utf8'));
    return Object.keys(data).map(name => ({ name, configured: Boolean(data[name]), updatedAt: data[name]?.updatedAt || null }));
  }

  async setSecret(name, value) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{2,80}$/.test(name)) {
      throw new Error('Nome de segredo inválido');
    }
    await this.ensureDirs();
    const current = existsSync(this.secretsPath) ? JSON.parse(await readFile(this.secretsPath, 'utf8')) : {};
    if (value === null || value === '') {
      delete current[name];
    } else {
      if (typeof value !== 'string' || value.length > 2000) throw new Error('Valor de segredo inválido');
      current[name] = { value, updatedAt: new Date().toISOString() };
    }
    await writeFile(this.secretsPath, JSON.stringify(current, null, 2), { encoding: 'utf8', mode: 0o600 });
    return { name, configured: Boolean(current[name]) };
  }

  async getSecretValue(name) {
    if (!name || !existsSync(this.secretsPath)) return '';
    try {
      const current = JSON.parse(await readFile(this.secretsPath, 'utf8'));
      return current[name]?.value || '';
    } catch {
      return '';
    }
  }
}

async function probeHttp(url, headers = {}, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, json, error: res.ok ? null : 'HTTP ' + res.status };
  } catch (err) {
    return { ok: false, status: null, json: null, error: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeCli(command, args = ['--version']) {
  return await new Promise(res => {
    const proc = spawn(command, args, { shell: false, windowsHide: true });
    let out = '';
    proc.stdout.on('data', d => { out += d.toString().slice(0, 120); });
    proc.stderr.on('data', d => { out += d.toString().slice(0, 120); });
    const timer = setTimeout(() => { proc.kill(); res({ available: false, version: null }); }, 2000);
    proc.once('error', () => { clearTimeout(timer); res({ available: false, version: null }); });
    proc.once('close', code => { clearTimeout(timer); res({ available: code === 0, version: out.trim().split(/\r?\n/)[0] || null }); });
  });
}

export async function discoverLocalServices({ checkRouter = true, checkOllama = true, checkClis = true, customBaseUrl = '', apiKey = '' } = {}) {
  const found = [];
  if (checkRouter) {
    const base = (process.env.KUTTER_NONI_URL || 'http://127.0.0.1:20127').replace(/\/+$/, '');
    const probe = await probeHttp(base + '/v1/models');
    const models = Array.isArray(probe.json?.data) ? probe.json.data.map(m => m.id).filter(Boolean) : [];
    found.push({
      id: 'local-router',
      kind: 'noni',
      name: 'Router Local',
      baseUrl: base,
      available: probe.ok,
      modelsCount: models.length,
      sampleModels: models.slice(0, 12),
      error: probe.error
    });
  }
  if (checkOllama) {
    const base = 'http://127.0.0.1:11434';
    const probe = await probeHttp(base + '/api/tags');
    const models = Array.isArray(probe.json?.models) ? probe.json.models.map(m => m.name).filter(Boolean) : [];
    found.push({
      id: 'ollama',
      kind: 'ollama',
      name: 'Ollama Local',
      baseUrl: base,
      available: probe.ok,
      modelsCount: models.length,
      sampleModels: models.slice(0, 12),
      error: probe.error
    });
  }
  if (customBaseUrl) {
    const base = customBaseUrl.replace(/\/+$/, '');
    const headers = apiKey ? { Authorization: 'Bearer ' + apiKey } : {};
    const probe = await probeHttp(base + '/v1/models', headers);
    const models = Array.isArray(probe.json?.data) ? probe.json.data.map(m => m.id).filter(Boolean) : [];
    found.push({
      id: 'custom-api',
      kind: 'openai-compatible',
      name: 'API Compatível',
      baseUrl: base,
      available: probe.ok,
      modelsCount: models.length,
      sampleModels: models.slice(0, 12),
      error: probe.error
    });
  }
  const clis = [];
  if (checkClis) {
    const opencodeCmd = process.platform === 'win32'
      ? join(process.env.APPDATA || '', 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
      : 'opencode';
    for (const [name, cmd, args] of [
      ['Node.js', process.execPath, ['-v']],
      ['Git', 'git', ['--version']],
      ['OpenCode', opencodeCmd, ['--version']]
    ]) {
      const result = await probeCli(cmd, args);
      clis.push({ name, ...result });
    }
  }
  return { checkedAt: new Date().toISOString(), services: found, clis };
}

export async function testProviderEndpoint({ kind, baseUrl, apiKey = '' }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const parsed = new URL(base);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('URL inválida');
  const headers = apiKey ? { Authorization: 'Bearer ' + apiKey } : {};
  const endpoint = kind === 'ollama' ? base + '/api/tags' : base + '/v1/models';
  const probe = await probeHttp(endpoint, headers, 4000);
  const models = kind === 'ollama'
    ? (Array.isArray(probe.json?.models) ? probe.json.models.map(m => ({ id: m.name, label: m.name, provider: 'Ollama', providerId: 'ollama', online: true })) : [])
    : (Array.isArray(probe.json?.data) ? probe.json.data.map(m => ({ id: m.id, label: m.id, provider: parsed.host, providerId: kind, online: true })) : []);
  return { ok: probe.ok, status: probe.status, endpoint, modelsCount: models.length, models: models.slice(0, 60), error: probe.error };
}
