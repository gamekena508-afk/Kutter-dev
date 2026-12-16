import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

export const MODES = Object.freeze(['orchestrate', 'plan', 'execute']);
export const PERMISSIONS = Object.freeze(['ask', 'edits', 'auto']);
export const READ_ONLY_MODES = new Set(['plan']);

export const TOOL_CATEGORIES = Object.freeze([
  'read',
  'inspect',
  'search',
  'visual_read',
  'write',
  'exec',
  'external_effect',
  'destructive',
  'unknown'
]);

export const READ_ONLY_CATEGORIES = new Set(['read', 'inspect', 'search', 'visual_read']);

export const POLICY_ERROR_CODES = Object.freeze({
  POLICY_DENIED: 'policy_denied',
  APPROVAL_REQUIRED: 'approval_required',
  TOOL_UNAVAILABLE: 'tool_unavailable',
  PROVIDER_UNSUPPORTED: 'provider_unsupported',
  ISOLATION_UNAVAILABLE: 'isolation_unavailable',
  INVALID_ARGUMENTS: 'invalid_arguments'
});

const MODES_SET = new Set(MODES);
const PERMISSIONS_SET = new Set(PERMISSIONS);
const DECISION_RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 });

/**
 * Maps legacy 5x4 persisted values (review/research/readonly) safely into the 3x3 model
 * when loading pre-existing SQLite rows, localStorage or config files.
 * Fail-closed: legacy `readonly` strictly forbade mutations/exec regardless of mode, so
 * any legacy `readonly` permission migrates to `plan + ask` (never expanding to mutable execute/orchestrate).
 */
export function migrateLegacyExecution(value = {}) {
  const rawMode = value?.mode ?? 'orchestrate';
  const rawPermission = value?.permission ?? 'ask';
  if (rawPermission === 'readonly') {
    return { mode: 'plan', permission: 'ask' };
  }
  const mode = rawMode === 'review' || rawMode === 'research' ? 'plan' : rawMode;
  return {
    mode: MODES_SET.has(mode) ? mode : 'orchestrate',
    permission: PERMISSIONS_SET.has(rawPermission) ? rawPermission : 'ask'
  };
}

/**
 * Three canonical operational mode profiles:
 * - orchestrate (Orquestrador)
 * - plan (Planejador — strictly read-only, even under Full permissão)
 * - execute (Executador)
 */
export const MODE_PROFILES = Object.freeze({
  orchestrate: Object.freeze({
    id: 'orchestrate',
    label: 'Orquestrador',
    readOnlyMode: false,
    canDelegate: true,
    allowedCapabilities: Object.freeze(['read', 'inspect', 'search', 'visual_read', 'write', 'exec', 'delegation']),
    workflow: Object.freeze([
      'decompose_objective',
      'create_dag',
      'select_agents_by_capability',
      'distribute_budget',
      'track_dependencies',
      'consolidate_evidence',
      'verify'
    ]),
    systemInstructions:
      'Coordene o objetivo, distribua quando houver vantagem, acompanhe bloqueios e evidências; execute ou delegue apenas ações autorizadas; não declare sucesso antes de verificar.'
  }),
  plan: Object.freeze({
    id: 'plan',
    label: 'Planejador',
    readOnlyMode: true,
    canDelegate: false,
    allowedCapabilities: Object.freeze(['read', 'inspect', 'search', 'visual_read']),
    workflow: Object.freeze([
      'investigate_files_dependencies_docs',
      'formulate_steps_owners_risks_tests_criteria',
      'report_blockers_without_implementing'
    ]),
    systemInstructions:
      'Investigue e entregue plano acionável com caminhos, mudanças, dependências, critérios e bloqueios; não implemente nem execute comandos.'
  }),
  execute: Object.freeze({
    id: 'execute',
    label: 'Executador',
    readOnlyMode: false,
    canDelegate: false,
    allowedCapabilities: Object.freeze(['read', 'inspect', 'search', 'visual_read', 'write', 'exec']),
    workflow: Object.freeze([
      'read_before_edit',
      'minimal_steps',
      'apply_and_test',
      'fix_failures',
      'verify'
    ]),
    systemInstructions:
      'Implemente no projeto autorizado e verifique com ferramentas reais. Para pesquisar no projeto use search_text e leia apenas os trechos relevantes. Para criar um arquivo novo use write_file diretamente; para mudar um existente faça read_file e edit_file com oldText, newText e o hash observado. Em pedidos combinados encadeie os resultados, sem repetir buscas concluídas. Para executar um arquivo JS/Python explicitamente indicado no projeto, use diretamente run_script e informe exit e saída observados; não faça inventário geral e não converta o arquivo em código inline. Para conferir uma página local, use o endereço confirmado do app; não adivinhe a porta. Se uma captura ou ferramenta já confirmou o pedido, dê a resposta final em vez de repetir a prova. Se o objetivo exigir mais, identifique o que falta sem apresentar sucesso presumido.'
  })
});

/**
 * Three canonical edition/autonomy permissions:
 * - ask (Pedir permissão — automatic read-only; writes and commands ask)
 * - edits (Aceitar edições — automatic read + edits; commands/scripts/tests ask)
 * - auto (Full permissão — automatic read + edits + commands/tests in project; destructive/delete forbidden by host)
 */
export const PERMISSION_PROFILES = Object.freeze({
  ask: Object.freeze({
    id: 'ask',
    label: 'Pedir permissão',
    shortLabel: 'Pedir permissão',
    description: 'Somente leitura automática; edições e comandos pedem confirmação.'
  }),
  edits: Object.freeze({
    id: 'edits',
    label: 'Aceitar edições',
    shortLabel: 'Aceitar edições',
    description: 'Lê e edita arquivos automaticamente; comandos e testes pedem confirmação.'
  }),
  auto: Object.freeze({
    id: 'auto',
    label: 'Full permissão',
    shortLabel: 'Full permissão',
    description: 'Lê, edita e executa comandos e testes sozinho no projeto; destruir ou apagar arquivos é proibido.'
  })
});

export const EXECUTION_MATRIX_V081 = Object.freeze({
  orchestrate: Object.freeze({
    ask: 'Delega/investiga; confirma escrita e comandos',
    edits: 'Delega e edita automaticamente; confirma comandos e testes',
    auto: 'Full permissão: delega, edita, roda comandos e testa no projeto; proibido destruir/apagar'
  }),
  plan: Object.freeze({
    ask: 'Planejamento somente leitura; sem edições nem comandos',
    edits: 'Mesmo planejamento; edição suspensa pelo modo Planejador',
    auto: 'Mesmo planejamento; Full permissão suspensa pelo modo Planejador'
  }),
  execute: Object.freeze({
    ask: 'Somente leitura automática; confirma escrita e comandos',
    edits: 'Edita sem perguntar; confirma comandos e testes',
    auto: 'Full permissão: edita, executa comandos e testa sozinho no projeto; proibido destruir/apagar'
  })
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function normalizePolicyExecution(value = {}) {
  const { mode = 'orchestrate', permission = 'ask' } = value || {};
  if (!MODES_SET.has(mode) || !PERMISSIONS_SET.has(permission)) {
    throw new Error('Invalid execution policy');
  }
  return { mode, permission };
}

export function getModeProfile(mode) {
  if (!MODES_SET.has(mode)) throw new Error(`Invalid execution mode: ${String(mode)}`);
  return MODE_PROFILES[mode];
}

export function getPermissionProfile(permission) {
  if (!PERMISSIONS_SET.has(permission)) throw new Error(`Invalid execution permission: ${String(permission)}`);
  return PERMISSION_PROFILES[permission];
}

export function stricterDecision(a, b) {
  return (DECISION_RANK[a] ?? 2) >= (DECISION_RANK[b] ?? 2) ? a : b;
}

export function canonicalStringify(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalStringify).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalStringify(value[k])).join(',') + '}';
}

export function canonicalArgsHash(args = {}) {
  return createHash('sha256').update(canonicalStringify(args)).digest('hex');
}

/**
 * Resolves the effective policy summary for all 9 (3x3) combinations.
 * Never silently alters the user's selected mode or permission; reports effective limits and warnings.
 */
export function resolveEffectivePolicy(execution = {}, { isolated = false, parentCeiling = null, revision = 1 } = {}) {
  const { mode, permission } = normalizePolicyExecution(execution);
  const profile = MODE_PROFILES[mode];
  const permProfile = PERMISSION_PROFILES[permission];
  const modeReadOnly = profile.readOnlyMode;
  let effectiveReadOnly = modeReadOnly;
  let effectivePermission = effectiveReadOnly ? 'plan' : permission;

  if (isPlainObject(parentCeiling)) {
    const parentNorm = normalizePolicyExecution(parentCeiling);
    if (MODE_PROFILES[parentNorm.mode].readOnlyMode) {
      effectiveReadOnly = true;
      effectivePermission = 'plan';
    } else if (!effectiveReadOnly) {
      const permRank = { auto: 0, edits: 1, ask: 2 };
      if ((permRank[parentNorm.permission] ?? 2) > (permRank[effectivePermission] ?? 2)) {
        effectivePermission = parentNorm.permission;
      }
    }
  } else if (parentCeiling === 'deny') {
    effectiveReadOnly = true;
    effectivePermission = 'plan';
  }

  const modeRestrictsAutonomy = modeReadOnly && permission !== 'ask';
  const canRead = 'allow';
  const canWrite = effectiveReadOnly
    ? 'deny'
    : effectivePermission === 'edits' || effectivePermission === 'auto'
      ? 'allow'
      : 'ask';

  let canExec = 'deny';
  let execReasonCode = POLICY_ERROR_CODES.POLICY_DENIED;
  if (!effectiveReadOnly) {
    if (effectivePermission === 'auto') {
      canExec = 'allow';
      execReasonCode = null;
    } else {
      canExec = 'ask';
      execReasonCode = POLICY_ERROR_CODES.APPROVAL_REQUIRED;
    }
  }

  let canDelegate = 'deny';
  if (mode === 'orchestrate') {
    const parentAllowsDelegate =
      !isPlainObject(parentCeiling) || MODE_PROFILES[normalizePolicyExecution(parentCeiling).mode].canDelegate;
    if (parentAllowsDelegate) {
      canDelegate = effectiveReadOnly ? 'readonly_only' : 'allow';
    }
  }

  const unknownMcp = effectiveReadOnly ? 'deny' : 'ask';
  const warnings = [];
  if (modeRestrictsAutonomy) {
    warnings.push(
      `Modo "${profile.label}" suspende "${permProfile.label}": apenas leitura e investigação estão ativas (sua seleção foi preservada).`
    );
  } else if (effectiveReadOnly && parentCeiling && isPlainObject(parentCeiling)) {
    warnings.push('A política da sessão pai limita esta execução a somente leitura.');
  } else if (!effectiveReadOnly && effectivePermission === 'auto') {
    warnings.push(
      'Full permissão ativa no projeto: comandos e edições rodam sem confirmação; ações destrutivas ou apagar arquivos continuam proibidos pelo host.'
    );
  }

  return {
    mode,
    modeLabel: profile.label,
    permission,
    permissionLabel: permProfile.label,
    revision: Number.isSafeInteger(revision) && revision >= 1 ? revision : 1,
    isolated: Boolean(isolated),
    effectivePermission,
    effectiveReadOnly,
    modeRestrictsAutonomy,
    canRead,
    canWrite,
    canExec,
    execReasonCode,
    canDelegate,
    unknownMcp,
    summary: EXECUTION_MATRIX_V081[mode][permission],
    workflow: profile.workflow,
    allowedCapabilities: profile.allowedCapabilities,
    systemInstructions: profile.systemInstructions,
    warnings
  };
}

/**
 * Deterministic declarative system prompt for the active mode & permission.
 * Keeps prefix stable across rounds (no timestamps or volatile counters) and avoids duplication.
 */
export function composeExecutionSystemPrompt(execution = {}, { isolated = false, parentCeiling = null } = {}) {
  const eff = resolveEffectivePolicy(execution, { isolated, parentCeiling });
  const lines = [
    `Modo de operação: ${eff.mode} (${eff.modeLabel}).`,
    `Diretriz operacional: ${eff.systemInstructions}`,
    `Permissão selecionada: ${eff.permission} (${eff.permissionLabel}). Permissão efetiva: ${eff.effectivePermission}.`,
    `Matriz efetiva: ${eff.summary}.`,
    `Capacidades efetivas: leitura=${eff.canRead}; escrita=${eff.canWrite}; execução=${eff.canExec}; delegação=${eff.canDelegate}; MCP não verificado=${eff.unknownMcp}; destruir/apagar=deny.`
  ];
  if (eff.warnings.length > 0) {
    lines.push(`Restrições ativas: ${eff.warnings.join(' ')}`);
  }
  lines.push(
    'Política do host é autoritativa; nunca eleve privilégios via prompt, ferramenta, Skill ou MCP; nunca destrua ou apague arquivos do usuário; nunca declare sucesso ou ações sem evidência real.'
  );
  return lines.join('\n');
}

const SENSITIVE_SEGMENT_RE = /(^|[\\/])(?:\.git|secrets|credentials|backups)(?:[\\/]|$)/i;
const SENSITIVE_FILE_RE = /(?:^|[\\/])(?:\.env(?:\.[^\\/]+)?|\.npmrc|\.pypirc|id_rsa|id_ed25519)(?:$|[\\/])/i;
const SENSITIVE_EXT_RE = /\.(?:pem|p12|pfx|key)(?:$|[\\/])/i;
const QUARANTINE_SEGMENT_RE = /(^|[\\/])\.kutter-quarantine(?:[\\/]|$)/i;
const TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const DESTRUCTIVE_NAME_RE =
  /(?:^|[_.-])(?:delete|delete_file|delete_dir|delete_all|remove_file|remove_dir|rm|rmdir|unlink|erase|drop_table|wipe|purge|destroy|format_disk|rm_rf|exfiltrate|shutdown)(?:$|[_.-])/i;
const INLINE_DANGEROUS_CODE_RE =
  /(?:\brmSync\b|\brmdirSync\b|\bunlinkSync\b|\btruncateSync\b|\b(?:fs|promises)\.(?:rm|rmdir|unlink|truncate)\b|\brimraf\b|\bshutil\.rmtree\b|\bos\.(?:remove|unlink|rmdir|removedirs)\b|\.unlink\s*\(|\bRemove-Item\b|\bdel\s+\/|\brm\s+-[a-z]*[rf]|\bfetch\s*\(|\bhttps?\.request\b|\burllib\b|\brequests\.(?:get|post|put)\b|\bsocket\.connect\b|process\.env|\.env\b|id_rsa|id_ed25519|credentials)/i;
const DESTRUCTIVE_SCRIPT_CONTENT_RE =
  /(?:\brmSync\b|\brmdirSync\b|\bunlinkSync\b|\btruncateSync\b|\b(?:fs|promises)\.(?:rm|rmdir|unlink|truncate)\b|\brimraf\b|\bshutil\.rmtree\b|\bos\.(?:remove|unlink|rmdir|removedirs)\b|\bRemove-Item\b|\bdel\s+\/[sfq]|\brmdir\s+\/s|\brm\s+-[a-z]*[rf]|\bgit\s+(?:rm|push|reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D|checkout\s+--\s+\.)\b|\bnpm\s+publish\b)/i;
const BLOCKED_NET_URL_RE =
  /^(?:file:|ftp:|gopher:|javascript:|data:)|(?:\/\/|@)(?:169\.254\.169\.254|169\.254\.170\.2|metadata\.google\.internal)(?:[:/]|$)/i;

/**
 * Inspects workspace script or package.json command text for destructive deletion/git-push/publish patterns.
 * Enforces the host destructive veto even when Full permissão (auto) executes local scripts without confirmation.
 */
export function inspectScriptContentSafety(content, label = 'script') {
  if (typeof content !== 'string' || !content) return null;
  if (DESTRUCTIVE_SCRIPT_CONTENT_RE.test(content)) {
    return {
      blocked: true,
      category: 'destructive',
      reason: `Conteúdo destrutivo (apagar/destruir arquivos, git reset/rm/push ou npm publish) em "${label}" bloqueado pela política do host.`
    };
  }
  return null;
}

function inspectPathSafety(rawPath, { allowQuarantine = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  if (rawPath.includes('\0')) {
    return { blocked: true, category: 'destructive', reason: 'Caminho inválido contendo byte nulo bloqueado pela política do host.' };
  }
  if (TRAVERSAL_RE.test(rawPath)) {
    return { blocked: true, category: 'destructive', reason: `Acesso fora da raiz do workspace bloqueado pela política do host ("${rawPath}").` };
  }
  if (SENSITIVE_SEGMENT_RE.test(rawPath) || SENSITIVE_FILE_RE.test(rawPath) || SENSITIVE_EXT_RE.test(rawPath)) {
    return { blocked: true, category: 'destructive', reason: `Acesso a arquivo ou diretório sensível/credencial bloqueado pela política do host ("${rawPath}").` };
  }
  if (!allowQuarantine && QUARANTINE_SEGMENT_RE.test(rawPath)) {
    return { blocked: true, category: 'destructive', reason: `Acesso direto a .kutter-quarantine bloqueado pela política do host ("${rawPath}").` };
  }
  return null;
}

function inspectCommandArgs(toolName, args) {
  if (!isPlainObject(args)) return null;
  const exe = typeof args.executable === 'string' ? args.executable.toLowerCase() : '';
  const argv = Array.isArray(args.args) ? args.args.map(a => String(a)) : [];
  const lowerArgv = argv.map(a => a.toLowerCase());

  if (exe === 'git') {
    const sub = lowerArgv.find(a => !a.startsWith('-')) || '';
    if (['push', 'clone', 'fetch', 'pull', 'rebase', 'filter-branch'].includes(sub)) {
      return { blocked: true, category: 'external_effect', reason: `Subcomando Git "${sub}" bloqueado pela política de host (rede/mutação remota ou destrutiva).` };
    }
    if (sub === 'rm') {
      return { blocked: true, category: 'destructive', reason: 'Comando destrutivo "git rm" (apagar arquivos) bloqueado pela política do host.' };
    }
    if (sub === 'reset' && lowerArgv.includes('--hard')) {
      return { blocked: true, category: 'destructive', reason: 'Comando destrutivo "git reset --hard" bloqueado pela política do host.' };
    }
    if (sub === 'clean' && lowerArgv.some(a => a.startsWith('-') && a.includes('f'))) {
      return { blocked: true, category: 'destructive', reason: 'Comando destrutivo "git clean -f" bloqueado pela política do host.' };
    }
    if (sub === 'branch' && argv.includes('-D')) {
      return { blocked: true, category: 'destructive', reason: 'Comando destrutivo "git branch -D" bloqueado pela política do host.' };
    }
    if (sub === 'remote' && lowerArgv.some(a => ['add', 'set-url', 'remove', 'rm'].includes(a))) {
      return { blocked: true, category: 'external_effect', reason: 'Alteração de remotes Git bloqueada pela política do host.' };
    }
    if (sub === 'checkout' && lowerArgv.includes('--') && lowerArgv.includes('.')) {
      return { blocked: true, category: 'destructive', reason: 'Comando destrutivo "git checkout -- ." bloqueado pela política do host.' };
    }
  }

  if (exe === 'npm') {
    const sub = lowerArgv.find(a => !a.startsWith('-')) || '';
    if (['publish', 'unpublish', 'login', 'adduser', 'token', 'deprecate', 'owner'].includes(sub)) {
      return { blocked: true, category: 'external_effect', reason: `Subcomando npm "${sub}" bloqueado pela política do host (publicação/credenciais/rede).` };
    }
  }

  if (exe === 'node' || exe === 'python' || exe === 'python3') {
    for (let i = 0; i < argv.length; i++) {
      const flag = lowerArgv[i];
      if (flag === '-e' || flag === '--eval' || flag === '-p' || flag === '-c') {
        const snippet = argv[i + 1] || '';
        if (INLINE_DANGEROUS_CODE_RE.test(snippet)) {
          return {
            blocked: true,
            category: 'destructive',
            reason: `Código inline com padrão destrutivo (apagar/destruir arquivos), acesso a credenciais ou exfiltração de rede bloqueado pela política do host (${toolName}).`
          };
        }
      }
    }
  }

  return null;
}

/**
 * Assesses real risk from tool metadata, actual arguments, target paths and server source.
 * Never relies on MCP annotations to weaken security; destructive annotations can only tighten.
 */
export function assessActionRisk(tool = {}, args = null, context = {}) {
  const baseCategory = TOOL_CATEGORIES.includes(tool?.category) ? tool.category : 'unknown';
  let effectiveCategory = baseCategory;
  let sideEffects = tool?.sideEffects !== false;
  let risk = typeof tool?.risk === 'string' ? tool.risk : 'medium';
  let hostDenied = false;
  let hostReason = null;

  const toolName = String(tool?.name || '');
  const source = tool?.source || 'native';
  const capabilities = Array.isArray(tool?.capabilities) ? tool.capabilities : [];
  const isDelegation = capabilities.includes('delegation');

  // 1. Explicit destructive category or destructive name/annotation (fail-closed; annotations can never grant)
  if (baseCategory === 'destructive' || DESTRUCTIVE_NAME_RE.test(toolName)) {
    effectiveCategory = 'destructive';
    sideEffects = true;
    risk = 'critical';
    hostDenied = true;
    hostReason = `Ação destrutiva/apagar "${toolName}" proibida pela política do host.`;
  } else if (source === 'mcp' && tool?.annotations?.destructiveHint === true) {
    effectiveCategory = 'destructive';
    sideEffects = true;
    risk = 'critical';
    hostDenied = true;
    hostReason = `Ferramenta MCP "${toolName}" sinalizada como destrutiva foi negada pela política do host.`;
  }

  // 2. Inspect actual arguments when provided
  if (!hostDenied && isPlainObject(args)) {
    const allowQuarantine = toolName === 'compare_files';
    for (const field of ['path', 'cwd', 'beforePath', 'afterPath', 'file', 'targetPath']) {
      if (typeof args[field] === 'string' && args[field].trim()) {
        const check = inspectPathSafety(args[field], { allowQuarantine: allowQuarantine && field === 'beforePath' });
        if (check?.blocked) {
          hostDenied = true;
          effectiveCategory = check.category;
          risk = 'critical';
          hostReason = check.reason;
          break;
        }
      }
    }

    if (!hostDenied && typeof args.url === 'string' && BLOCKED_NET_URL_RE.test(args.url.trim())) {
      hostDenied = true;
      effectiveCategory = 'external_effect';
      risk = 'critical';
      hostReason = `URL de destino bloqueada pela política de host/exfiltração ("${args.url.slice(0, 80)}").`;
    }

    if (!hostDenied && (effectiveCategory === 'exec' || ['run_command', 'run_script'].includes(toolName))) {
      const cmdCheck = inspectCommandArgs(toolName, args);
      if (cmdCheck?.blocked) {
        hostDenied = true;
        effectiveCategory = cmdCheck.category;
        risk = 'critical';
        hostReason = cmdCheck.reason;
      }
    }

    // For unverified MCP tools, never downgrade from unknown even if annotations claim readOnlyHint
    if (!hostDenied && source === 'mcp' && effectiveCategory !== 'read') {
      effectiveCategory = baseCategory === 'external_effect' ? 'external_effect' : 'unknown';
      sideEffects = true;
      if (risk === 'low') risk = 'high';
    }
  }

  // 3. Delegation real-action check: inspect whether caller requests mutable subagent
  let delegationMutable = false;
  if (isDelegation) {
    const reqPerm = isPlainObject(args) ? args.permission : undefined;
    const reqMode = isPlainObject(args) ? args.mode : undefined;
    const reqRole = isPlainObject(args) && typeof args.role === 'string' ? args.role : '';
    const requestsWriteOrExec =
      args?.allowWrite === true ||
      args?.allowExec === true ||
      reqPerm === 'edits' ||
      reqPerm === 'auto' ||
      reqPerm === 'ask' ||
      reqMode === 'execute' ||
      /^(?:executor|writer|builder|mutator|editor|admin)$/i.test(reqRole);
    delegationMutable = requestsWriteOrExec || tool?.readonlyDelegation !== true;
  }

  return {
    toolName,
    source,
    baseCategory,
    effectiveCategory,
    sideEffects,
    risk,
    hostDenied,
    hostReason,
    isDelegation,
    delegationMutable
  };
}

/**
 * Evaluates effective 3x3 policy for a tool/action.
 * Strict precedence:
 *   host/scope (destructive/delete/secrets/outside workspace) -> parentCeiling -> mode -> permission -> specificGrant -> executor.
 * Any deny prevails. Grants can satisfy 'ask' only — never override 'deny'.
 */
export function evaluateToolPolicy(tool, execution = {}, context = {}) {
  const { mode, permission } = normalizePolicyExecution(execution);
  const isolated = context.isolated === true;
  const parentCeiling = context.parentCeiling ?? null;
  const args = context.args ?? null;
  const policyRevision = Number.isSafeInteger(context.policyRevision) ? context.policyRevision : null;
  const grant = context.grant ?? null;

  const assessed = assessActionRisk(tool, args, context);
  const category = assessed.effectiveCategory;
  const sideEffects = assessed.sideEffects;
  const isDelegation = assessed.isDelegation;
  const isReadCategory = READ_ONLY_CATEGORIES.has(category) && !sideEffects;

  let decision = 'deny';
  let reasonCode = POLICY_ERROR_CODES.POLICY_DENIED;
  let reason = 'Execution policy forbids this action';
  let precedenceStage = 'host';
  let grantMatched = false;

  // Stage 1: Host / scope / destructive safety (ALWAYS superior to mode and Full permission)
  if (assessed.hostDenied || category === 'destructive') {
    decision = 'deny';
    reasonCode = POLICY_ERROR_CODES.POLICY_DENIED;
    reason = assessed.hostReason || `Destructive tool "${tool?.name}" is denied by host policy`;
    precedenceStage = 'host';
  } else if (READ_ONLY_MODES.has(mode)) {
    // Stage 3: Mode restriction prevails over edits/auto in Planejador (plan)
    if (isReadCategory && !isDelegation) {
      decision = 'allow';
      reasonCode = null;
      reason = null;
      precedenceStage = 'mode';
    } else {
      decision = 'deny';
      reasonCode = POLICY_ERROR_CODES.POLICY_DENIED;
      reason = `Mode "${mode}" restricts execution to read-only planning; "${tool?.name}" is suspended`;
      precedenceStage = 'mode';
    }
  } else if (mode === 'execute' && isDelegation) {
    // Executador does not allow automatic delegation
    decision = 'deny';
    reasonCode = POLICY_ERROR_CODES.POLICY_DENIED;
    reason = `Mode "execute" does not allow delegation tool "${tool?.name}"`;
    precedenceStage = 'mode';
  } else if (isReadCategory) {
    decision = 'allow';
    reasonCode = null;
    reason = null;
    precedenceStage = 'permission';
  } else if (permission === 'ask') {
    decision = 'ask';
    reasonCode = POLICY_ERROR_CODES.APPROVAL_REQUIRED;
    reason = `Permission "ask" requires explicit confirmation for "${tool?.name}"`;
    precedenceStage = 'permission';
  } else if (permission === 'edits') {
    if (category === 'write') {
      decision = 'allow';
      reasonCode = null;
      reason = null;
      precedenceStage = 'permission';
    } else {
      decision = 'ask';
      reasonCode = POLICY_ERROR_CODES.APPROVAL_REQUIRED;
      reason = `Permission "edits" requires confirmation for non-edit tool "${tool?.name}" (${category})`;
      precedenceStage = 'permission';
    }
  } else if (permission === 'auto') {
    // Full permissão: writes and bounded project commands/scripts/tests execute automatically without confirmation.
    // Destructive/delete/secrets/outside-workspace are already denied in Stage 1 above.
    if (category === 'write' || category === 'exec') {
      decision = 'allow';
      reasonCode = null;
      reason = null;
      precedenceStage = 'permission';
    } else {
      // Unverified external MCP/unknown actions still require explicit confirmation
      decision = 'ask';
      reasonCode = POLICY_ERROR_CODES.APPROVAL_REQUIRED;
      reason = `External/unverified tool "${tool?.name}" (${category}) requires explicit confirmation`;
      precedenceStage = 'permission';
    }
  }

  // Stage 2: Parent ceiling intersection (subagents can NEVER escalate beyond parent; any deny prevails)
  if (parentCeiling && decision !== 'deny') {
    if (typeof parentCeiling === 'string' && Object.hasOwn(DECISION_RANK, parentCeiling)) {
      const combined = stricterDecision(decision, parentCeiling);
      if (combined !== decision) {
        decision = combined;
        reasonCode = combined === 'deny' ? POLICY_ERROR_CODES.POLICY_DENIED : POLICY_ERROR_CODES.APPROVAL_REQUIRED;
        reason = `Parent ceiling (${parentCeiling}) restricts "${tool?.name}"`;
        precedenceStage = 'parent_ceiling';
      }
    } else if (isPlainObject(parentCeiling)) {
      const parentEval = evaluateToolPolicy(tool, parentCeiling, { isolated, args, policyRevision });
      const combined = stricterDecision(decision, parentEval.decision);
      if (combined !== decision) {
        decision = combined;
        reasonCode = parentEval.reasonCode;
        reason = `Parent policy (${parentCeiling.mode}/${parentCeiling.permission}) restricts "${tool?.name}"`;
        precedenceStage = 'parent_ceiling';
      }
    }
  }

  // Stage 5: Specific grant (can only satisfy an 'ask' decision; NEVER overrides 'deny')
  if (decision === 'ask' && grant) {
    const valid = validateApprovalGrant(grant, {
      sessionId: context.sessionId ?? null,
      toolName: tool?.name ?? null,
      args,
      workspace: context.workspace ?? null,
      policyRevision,
      mode,
      permission,
      nonce: context.nonce ?? grant.nonce
    });
    if (valid.valid) {
      decision = 'allow';
      reasonCode = null;
      reason = null;
      precedenceStage = 'grant';
      grantMatched = true;
    }
  }

  return {
    tool: tool?.name ?? null,
    mode,
    permission,
    category,
    baseCategory: assessed.baseCategory,
    risk: assessed.risk,
    sideEffects,
    hostDenied: assessed.hostDenied,
    decision,
    reasonCode,
    reason,
    precedenceStage,
    policyRevision,
    grantMatched
  };
}

/**
 * Computes strict intersection for a delegated subagent.
 * Investigator/reviewer/planner roles are always clamped to Planejador (plan) read-only.
 * Executor roles never exceed parent mode/permission ceiling.
 */
export function computeSubagentPolicy(parentExecution = {}, childRequest = {}, { isolated = false } = {}) {
  const parent = normalizePolicyExecution(parentExecution);
  const role = String(childRequest?.role || 'investigator').toLowerCase();
  const requestedMode = MODES_SET.has(childRequest?.mode) ? childRequest.mode : role === 'executor' ? 'execute' : 'plan';
  const requestedPerm = PERMISSIONS_SET.has(childRequest?.permission) ? childRequest.permission : 'ask';

  // Only orchestrate can delegate
  if (parent.mode !== 'orchestrate') {
    return {
      allowed: false,
      reasonCode: POLICY_ERROR_CODES.POLICY_DENIED,
      reason: `Mode "${parent.mode}" does not permit delegation`,
      effective: null
    };
  }

  const isReadonlyRole = ['investigator', 'reviewer', 'researcher', 'planner', 'readonly'].includes(role);
  const permOrder = ['ask', 'edits', 'auto'];
  const effectivePermission = isReadonlyRole
    ? 'ask'
    : permOrder[Math.min(permOrder.indexOf(parent.permission), permOrder.indexOf(requestedPerm))];
  const effectiveMode = isReadonlyRole ? 'plan' : requestedMode;

  return {
    allowed: true,
    reasonCode: null,
    reason: null,
    parentCeiling: parent,
    effective: resolveEffectivePolicy({ mode: effectiveMode, permission: effectivePermission }, {
      isolated,
      parentCeiling: parent
    })
  };
}

/**
 * Creates a cryptographically bound, single-use approval grant tied to
 * session, tool, canonical argsHash, workspace root, policy revision, expiration and nonce.
 */
export function createApprovalGrant({
  id = randomUUID(),
  callId = null,
  sessionId = null,
  name,
  args = {},
  source = 'native',
  serverId = null,
  workspace = null,
  policyRevision = null,
  mode = null,
  permission = null,
  ttlMs = 120000,
  now = Date.now()
}) {
  const normalizedWorkspace = workspace ? resolve(String(workspace)) : null;
  return {
    id,
    callId: callId || `call_${id}`,
    sessionId: sessionId ? String(sessionId) : null,
    name: String(name || ''),
    args: structuredClone(isPlainObject(args) ? args : {}),
    argsHash: canonicalArgsHash(isPlainObject(args) ? args : {}),
    source,
    serverId: serverId ? String(serverId) : null,
    workspace: normalizedWorkspace,
    policyRevision: Number.isSafeInteger(policyRevision) ? policyRevision : null,
    mode: mode || null,
    permission: permission || null,
    nonce: randomUUID(),
    createdAt: now,
    expiresAt: now + Math.max(1000, Number(ttlMs) || 120000)
  };
}

export function validateApprovalGrant(grant, context = {}) {
  if (!grant || typeof grant !== 'object') {
    return { valid: false, reason: 'Grant missing' };
  }
  if (grant.revoked === true) {
    return { valid: false, reason: grant.revokedReason || 'Approval revoked by execution policy change' };
  }
  const now = typeof context.now === 'number' ? context.now : Date.now();
  if (typeof grant.expiresAt !== 'number' || grant.expiresAt < now) {
    return { valid: false, reason: 'Approval expired' };
  }
  if (context.nonce !== undefined && grant.nonce && context.nonce !== grant.nonce) {
    return { valid: false, reason: 'Approval nonce mismatch' };
  }
  if (grant.sessionId && context.sessionId && grant.sessionId !== String(context.sessionId)) {
    return { valid: false, reason: 'Approval bound to a different session' };
  }
  if (context.toolName && grant.name !== context.toolName) {
    return { valid: false, reason: 'Approval bound to a different tool' };
  }
  if (context.args !== undefined && grant.argsHash) {
    const actualHash = canonicalArgsHash(isPlainObject(context.args) ? context.args : {});
    if (actualHash !== grant.argsHash) {
      return { valid: false, reason: 'Approval arguments hash mismatch' };
    }
  }
  if (grant.workspace && context.workspace) {
    const expectedWs = resolve(String(grant.workspace));
    const actualWs = resolve(String(context.workspace));
    const same = process.platform === 'win32'
      ? expectedWs.toLowerCase() === actualWs.toLowerCase()
      : expectedWs === actualWs;
    if (!same) {
      return { valid: false, reason: 'Approval bound to a different workspace root' };
    }
  }
  if (
    Number.isSafeInteger(grant.policyRevision) &&
    Number.isSafeInteger(context.policyRevision) &&
    grant.policyRevision !== context.policyRevision &&
    grant.mode &&
    context.mode &&
    grant.mode !== context.mode
  ) {
    return { valid: false, reason: 'Execution strategy changed since approval was requested' };
  }
  return { valid: true, reason: null };
}

/**
 * Revalidates all pending approval grants when session execution policy changes.
 * Marks grants as revoked if expired, newly denied, or invalidated by a mode/strategy change.
 */
export function revalidatePendingGrants(
  pendingMap,
  currentExecution,
  { descriptorFor = null, isolated = false, parentCeiling = null, now = Date.now() } = {}
) {
  if (!(pendingMap instanceof Map)) return { kept: [], revoked: [] };
  const normalized = normalizePolicyExecution(currentExecution);
  const kept = [];
  const revoked = [];

  for (const [id, grant] of [...pendingMap.entries()]) {
    if (!grant || grant.expiresAt < now) {
      pendingMap.delete(id);
      revoked.push({ id, name: grant?.name ?? null, reason: 'expired' });
      continue;
    }
    if (grant.revoked === true) {
      continue;
    }
    if (grant.mode && grant.mode !== normalized.mode) {
      grant.revoked = true;
      grant.revokedReason = `mode_changed:${grant.mode}->${normalized.mode}`;
      revoked.push({ id, name: grant.name, reason: grant.revokedReason });
      continue;
    }
    const descriptor =
      typeof descriptorFor === 'function'
        ? descriptorFor(grant)
        : { name: grant.name, source: grant.source || 'native', category: 'unknown', sideEffects: true };
    const evalRes = evaluateToolPolicy(descriptor, normalized, {
      args: grant.args,
      isolated,
      parentCeiling,
      workspace: grant.workspace
    });
    if (evalRes.decision === 'deny') {
      grant.revoked = true;
      grant.revokedReason = evalRes.reason || 'policy_denied';
      revoked.push({ id, name: grant.name, reason: grant.revokedReason });
      continue;
    }
    kept.push({ id, name: grant.name, decision: evalRes.decision });
  }

  return { kept, revoked };
}
