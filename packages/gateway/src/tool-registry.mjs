import AjvModule from 'ajv';
import {
  PROVIDER_LIMITS,
  TOOL_NAME_RE,
  isPlainObject,
  validateToolDefinitions
} from './provider-adapters.mjs';
import {
  TOOL_CATEGORIES,
  READ_ONLY_CATEGORIES,
  POLICY_ERROR_CODES,
  normalizePolicyExecution,
  evaluateToolPolicy
} from './execution-policy.mjs';

const Ajv = AjvModule.default || AjvModule;

export {
  TOOL_CATEGORIES,
  READ_ONLY_CATEGORIES,
  POLICY_ERROR_CODES,
  normalizePolicyExecution,
  evaluateToolPolicy
};

export const TOOL_RISKS = new Set(['low', 'medium', 'high', 'critical']);
export const TOOL_SCOPES = new Set(['workspace', 'session', 'project', 'external', 'none']);
export const TOOL_SOURCES = new Set(['native', 'mcp']);

function sanitizeSchemaForProvider(schema, protocol = 'chat_completions') {
  const clone = JSON.parse(JSON.stringify(schema));
  const cleanNode = node => {
    if (!isPlainObject(node)) return node;
    // Strip meta keywords that some OpenAI-compatible routers reject
    delete node.$schema;
    delete node.$id;
    delete node.$comment;
    if (protocol === 'responses' && node.type === 'object' && node.properties === undefined) {
      node.properties = {};
    }
    if (isPlainObject(node.properties)) {
      for (const key of Object.keys(node.properties)) {
        node.properties[key] = cleanNode(node.properties[key]);
      }
    }
    if (node.items) {
      node.items = Array.isArray(node.items) ? node.items.map(cleanNode) : cleanNode(node.items);
    }
    for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
      if (Array.isArray(node[combinator])) {
        node[combinator] = node[combinator].map(cleanNode);
      }
    }
    return node;
  };
  const sanitized = cleanNode(clone);
  if (!sanitized.type) sanitized.type = 'object';
  if (sanitized.type === 'object' && !isPlainObject(sanitized.properties)) {
    sanitized.properties = {};
  }
  return sanitized;
}

function sanitizeMcpSegment(value, fallback = 'tool') {
  const cleaned = String(value || '')
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

export function buildMcpToolName(serverId, toolName) {
  const prefix = `mcp__${sanitizeMcpSegment(serverId, 'srv')}__`;
  const maxToolLen = Math.max(1, PROVIDER_LIMITS.maxToolNameLength - prefix.length);
  const name = `${prefix}${sanitizeMcpSegment(toolName, 'tool').slice(0, maxToolLen)}`;
  if (!TOOL_NAME_RE.test(name)) {
    throw new Error(`Invalid mapped MCP tool name: ${name}`);
  }
  return name;
}

function formatAjvErrors(errors = []) {
  if (!Array.isArray(errors) || !errors.length) return 'Schema validation failed';
  return errors
    .slice(0, 6)
    .map(err => {
      const loc = err.instancePath ? err.instancePath.replace(/^\//, '').replace(/\//g, '.') : '(root)';
      const extra = err.params?.additionalProperty
        ? ` (${err.params.additionalProperty})`
        : err.params?.missingProperty
          ? ` (${err.params.missingProperty})`
          : '';
      return `${loc}: ${err.message || err.keyword}${extra}`;
    })
    .join('; ');
}

/**
 * Single authoritative registry for native and MCP tools.
 * Enforces unique names, Ajv schema compilation/validation, V08.1 effective filtering,
 * and provider-specific schema adaptation.
 */
export class ToolRegistry {
  constructor({ limits = PROVIDER_LIMITS } = {}) {
    this.limits = { ...PROVIDER_LIMITS, ...limits };
    this.ajv = new Ajv({
      allErrors: true,
      strict: false,
      allowUnionTypes: true,
      coerceTypes: false,
      removeAdditional: false
    });
    this.tools = new Map();
  }

  register(definition) {
    if (!isPlainObject(definition)) {
      throw new Error('Tool definition must be an object');
    }
    const {
      name,
      description = '',
      inputSchema,
      outputSchema = null,
      risk = 'medium',
      category = 'unknown',
      requiredScope = 'workspace',
      sideEffects = true,
      timeout = 30000,
      executor,
      capabilities = [],
      source = 'native',
      serverId = null,
      requiresIsolation = false,
      readonlyDelegation = false,
      annotations = null
    } = definition;

    if (typeof name !== 'string' || !TOOL_NAME_RE.test(name) || name.length > this.limits.maxToolNameLength) {
      throw new Error(`Invalid tool name: ${String(name)}`);
    }
    if (this.tools.has(name)) {
      throw new Error(`Duplicate tool name: ${name}`);
    }
    if (typeof description !== 'string' || description.length > this.limits.maxToolDescriptionChars) {
      throw new Error(`Invalid tool description for ${name}`);
    }
    if (!isPlainObject(inputSchema) || (inputSchema.type !== undefined && inputSchema.type !== 'object')) {
      throw new Error(`Tool "${name}" requires a JSON Schema inputSchema with type "object"`);
    }
    if (outputSchema !== null && !isPlainObject(outputSchema)) {
      throw new Error(`Tool "${name}" outputSchema must be a JSON Schema object or null`);
    }
    if (!TOOL_RISKS.has(risk)) {
      throw new Error(`Invalid risk "${risk}" for tool "${name}"`);
    }
    if (!TOOL_CATEGORIES.includes(category)) {
      throw new Error(`Invalid category "${category}" for tool "${name}"`);
    }
    if (!TOOL_SCOPES.has(requiredScope)) {
      throw new Error(`Invalid requiredScope "${requiredScope}" for tool "${name}"`);
    }
    if (typeof sideEffects !== 'boolean') {
      throw new Error(`Tool "${name}" sideEffects must be a boolean`);
    }
    if (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > 300000) {
      throw new Error(`Tool "${name}" timeout must be an integer between 100 and 300000 ms`);
    }
    if (typeof executor !== 'function') {
      throw new Error(`Tool "${name}" requires an executor function`);
    }
    if (!Array.isArray(capabilities) || capabilities.some(c => typeof c !== 'string' || !c.trim())) {
      throw new Error(`Tool "${name}" capabilities must be an array of non-empty strings`);
    }
    if (!TOOL_SOURCES.has(source)) {
      throw new Error(`Invalid source "${source}" for tool "${name}"`);
    }

    const clonedInputSchema = JSON.parse(JSON.stringify(inputSchema));
    if (clonedInputSchema.type === undefined) clonedInputSchema.type = 'object';
    const schemaBytes = Buffer.byteLength(JSON.stringify(clonedInputSchema), 'utf8');
    if (schemaBytes > this.limits.maxToolSchemaBytes) {
      throw new Error(`Tool "${name}" inputSchema exceeds ${this.limits.maxToolSchemaBytes} bytes`);
    }

    let validateInput;
    try {
      validateInput = this.ajv.compile(clonedInputSchema);
    } catch (err) {
      throw new Error(`Invalid inputSchema for "${name}": ${err?.message || err}`);
    }

    let clonedOutputSchema = null;
    let validateOutput = null;
    if (outputSchema) {
      clonedOutputSchema = JSON.parse(JSON.stringify(outputSchema));
      try {
        validateOutput = this.ajv.compile(clonedOutputSchema);
      } catch (err) {
        throw new Error(`Invalid outputSchema for "${name}": ${err?.message || err}`);
      }
    }

    const entry = Object.freeze({
      name,
      description,
      inputSchema: clonedInputSchema,
      outputSchema: clonedOutputSchema,
      risk,
      category,
      requiredScope,
      sideEffects,
      timeout,
      executor,
      capabilities: Object.freeze([...new Set(capabilities)]),
      source,
      serverId: serverId ? String(serverId) : null,
      requiresIsolation: Boolean(requiresIsolation),
      readonlyDelegation: Boolean(readonlyDelegation),
      annotations: isPlainObject(annotations) ? Object.freeze({ ...annotations }) : null,
      _validateInput: validateInput,
      _validateOutput: validateOutput
    });

    this.tools.set(name, entry);
    return this.describe(name);
  }

  unregister(name) {
    return this.tools.delete(name);
  }

  has(name) {
    return this.tools.has(name);
  }

  get(name) {
    return this.tools.get(name) || null;
  }

  describe(name) {
    const entry = this.tools.get(name);
    if (!entry) return null;
    return {
      name: entry.name,
      description: entry.description,
      inputSchema: structuredClone(entry.inputSchema),
      outputSchema: entry.outputSchema ? structuredClone(entry.outputSchema) : null,
      risk: entry.risk,
      category: entry.category,
      requiredScope: entry.requiredScope,
      sideEffects: entry.sideEffects,
      timeout: entry.timeout,
      capabilities: [...entry.capabilities],
      source: entry.source,
      serverId: entry.serverId,
      requiresIsolation: entry.requiresIsolation
    };
  }

  list() {
    return [...this.tools.keys()].map(name => this.describe(name));
  }

  /**
   * Registers tools discovered from an MCP server into the unified registry.
   * Per V08.1, MCP annotations are NEVER trusted as proof of safety; unless explicitly
   * host-classified as verified read-only, MCP tools default to category 'unknown' and sideEffects true.
   */
  registerMcpTools(serverId, mcpTools, { callTool, verifiedReadOnlyTools = null, timeout = 30000 } = {}) {
    if (typeof serverId !== 'string' || !serverId.trim()) {
      throw new Error('MCP serverId is required');
    }
    if (!Array.isArray(mcpTools)) {
      throw new Error('mcpTools must be an array');
    }
    if (typeof callTool !== 'function') {
      throw new Error('MCP callTool executor function is required');
    }
    const verifiedSet = verifiedReadOnlyTools instanceof Set
      ? verifiedReadOnlyTools
      : new Set(Array.isArray(verifiedReadOnlyTools) ? verifiedReadOnlyTools : []);

    const registered = [];
    for (const raw of mcpTools) {
      if (!isPlainObject(raw) || typeof raw.name !== 'string' || !raw.name.trim()) continue;
      let mappedName;
      try {
        mappedName = buildMcpToolName(serverId, raw.name);
      } catch {
        continue;
      }
      if (this.tools.has(mappedName)) continue;

      const hostVerifiedReadOnly = verifiedSet.has(raw.name) || verifiedSet.has(mappedName);
      if (!isPlainObject(raw.inputSchema) || (raw.inputSchema.type !== undefined && raw.inputSchema.type !== 'object')) {
        // Reject malformed MCP inputSchema cleanly without crashing other valid tools
        continue;
      }
      const normalizedSchema = raw.inputSchema.type === 'object' ? raw.inputSchema : { ...raw.inputSchema, type: 'object' };

      try {
        const desc = this.register({
          name: mappedName,
          description: String(raw.description || `MCP tool ${raw.name} from server ${serverId}`).slice(
            0,
            this.limits.maxToolDescriptionChars
          ),
          inputSchema: normalizedSchema,
          outputSchema: isPlainObject(raw.outputSchema) ? raw.outputSchema : null,
          risk: hostVerifiedReadOnly ? 'low' : 'high',
          category: hostVerifiedReadOnly ? 'read' : 'unknown',
          requiredScope: 'external',
          sideEffects: !hostVerifiedReadOnly,
          timeout,
          capabilities: hostVerifiedReadOnly ? ['mcp.call', 'mcp.read'] : ['mcp.call', 'external.effect'],
          source: 'mcp',
          serverId,
          annotations: isPlainObject(raw.annotations) ? raw.annotations : null,
          executor: async (args, ctx) => await callTool(raw.name, args, ctx)
        });
        registered.push(desc);
      } catch {
        // Invalid schema/descriptor from an external MCP server is skipped fail-closed
      }
    }
    return registered;
  }

  validateInput(name, args) {
    const entry = this.tools.get(name);
    if (!entry) {
      return {
        valid: false,
        errors: [{ instancePath: '', keyword: 'tool', message: `Tool "${name}" is not registered` }],
        message: `Tool "${name}" is not registered`
      };
    }
    if (!isPlainObject(args)) {
      return {
        valid: false,
        errors: [{ instancePath: '', keyword: 'type', message: 'arguments must be an object' }],
        message: '(root): arguments must be an object'
      };
    }
    const ok = entry._validateInput(args);
    if (ok) {
      return { valid: true, errors: [], message: null };
    }
    const errors = (entry._validateInput.errors || []).map(e => ({
      instancePath: e.instancePath || '',
      keyword: e.keyword || '',
      message: e.message || 'invalid',
      params: e.params || {}
    }));
    return { valid: false, errors, message: formatAjvErrors(errors) };
  }

  validateOutput(name, data) {
    const entry = this.tools.get(name);
    if (!entry || !entry._validateOutput) {
      return { valid: true, errors: [], message: null };
    }
    const ok = entry._validateOutput(data);
    if (ok) return { valid: true, errors: [], message: null };
    const errors = (entry._validateOutput.errors || []).map(e => ({
      instancePath: e.instancePath || '',
      keyword: e.keyword || '',
      message: e.message || 'invalid',
      params: e.params || {}
    }));
    return { valid: false, errors, message: formatAjvErrors(errors) };
  }

  /**
   * Filters registered tools against the effective V08.1 policy.
   * Excludes all denied tools; includes allowed tools and (when allowAsk=true) ask-gated tools.
   */
  filter(execution = {}, { allowAsk = true, parentCeiling = null, isolated = false } = {}) {
    const normalized = normalizePolicyExecution(execution);
    const eligible = [];
    const excluded = [];

    for (const entry of this.tools.values()) {
      const evaluation = evaluateToolPolicy(entry, normalized, { parentCeiling, isolated });
      if (evaluation.decision === 'allow' || (evaluation.decision === 'ask' && allowAsk)) {
        eligible.push({
          ...this.describe(entry.name),
          policyDecision: evaluation.decision,
          policyReasonCode: evaluation.reasonCode,
          policyReason: evaluation.reason
        });
      } else {
        excluded.push({
          name: entry.name,
          category: entry.category,
          source: entry.source,
          decision: evaluation.decision,
          reasonCode: evaluation.reasonCode,
          reason: evaluation.reason
        });
      }
    }

    return { execution: normalized, eligible, excluded };
  }

  /**
   * Adapts filtered eligible tools to the target provider protocol schema
   * and validates aggregate schema limits from P01.
   */
  toProviderTools(protocol = 'chat_completions', execution = {}, options = {}) {
    if (protocol !== 'chat_completions' && protocol !== 'responses') {
      throw new Error(`Unsupported tool schema protocol: ${protocol}`);
    }
    const filtered = this.filter(execution, options);
    const rawDefinitions = filtered.eligible.map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: sanitizeSchemaForProvider(tool.inputSchema, protocol)
    }));

    const validated = validateToolDefinitions(rawDefinitions, this.limits);
    const tools = validated.map(t =>
      protocol === 'responses'
        ? { type: 'function', name: t.name, description: t.description, parameters: t.parameters }
        : { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }
    );

    return {
      protocol,
      execution: filtered.execution,
      tools,
      eligible: filtered.eligible,
      excluded: filtered.excluded
    };
  }
}

export const NATIVE_POLICY_DESCRIPTORS = Object.freeze({
  // Family 1: Read
  read_file: Object.freeze({ name: 'read_file', family: 1, category: 'read', risk: 'low', requiredScope: 'workspace', sideEffects: false, capabilities: ['fs.read'] }),
  // Family 2: Write / Edit / Patch
  write_file: Object.freeze({ name: 'write_file', family: 2, category: 'write', risk: 'medium', requiredScope: 'workspace', sideEffects: true, capabilities: ['fs.write'] }),
  edit_file: Object.freeze({ name: 'edit_file', family: 2, category: 'write', risk: 'medium', requiredScope: 'workspace', sideEffects: true, capabilities: ['fs.write', 'fs.edit'] }),
  apply_patch: Object.freeze({ name: 'apply_patch', family: 2, category: 'write', risk: 'medium', requiredScope: 'workspace', sideEffects: true, capabilities: ['fs.write', 'fs.patch'] }),
  // Family 3: Scripts / Commands / Tests
  run_script: Object.freeze({ name: 'run_script', family: 3, category: 'exec', risk: 'high', requiredScope: 'workspace', sideEffects: true, requiresIsolation: true, capabilities: ['process.exec', 'script.run'] }),
  run_command: Object.freeze({ name: 'run_command', family: 3, category: 'exec', risk: 'high', requiredScope: 'workspace', sideEffects: true, requiresIsolation: true, capabilities: ['process.exec'] }),
  run_test: Object.freeze({ name: 'run_test', family: 3, category: 'exec', risk: 'high', requiredScope: 'workspace', sideEffects: true, requiresIsolation: true, capabilities: ['process.exec', 'test.run'] }),
  // Family 4: Screenshot
  screenshot: Object.freeze({ name: 'screenshot', family: 4, category: 'visual_read', risk: 'low', requiredScope: 'session', sideEffects: false, capabilities: ['visual.capture'] }),
  // Family 5: Image analysis
  analyze_image: Object.freeze({ name: 'analyze_image', family: 5, category: 'visual_read', risk: 'low', requiredScope: 'workspace', sideEffects: false, capabilities: ['visual.analyze'] }),
  // Family 6: List / Find / Search
  list_files: Object.freeze({ name: 'list_files', family: 6, category: 'inspect', risk: 'low', requiredScope: 'workspace', sideEffects: false, capabilities: ['fs.list'] }),
  find_files: Object.freeze({ name: 'find_files', family: 6, category: 'search', risk: 'low', requiredScope: 'workspace', sideEffects: false, capabilities: ['fs.find'] }),
  search_text: Object.freeze({ name: 'search_text', family: 6, category: 'search', risk: 'low', requiredScope: 'workspace', sideEffects: false, capabilities: ['fs.search'] }),
  // Family 7: Logs
  read_logs: Object.freeze({ name: 'read_logs', family: 7, category: 'inspect', risk: 'low', requiredScope: 'workspace', sideEffects: false, capabilities: ['logs.read'] }),
  search_logs: Object.freeze({ name: 'search_logs', family: 7, category: 'search', risk: 'low', requiredScope: 'workspace', sideEffects: false, capabilities: ['logs.search'] }),
  // Family 8: Web Research (requires explicit configured connector)
  web_search: Object.freeze({ name: 'web_search', family: 8, category: 'search', risk: 'low', requiredScope: 'external', sideEffects: false, capabilities: ['web.search'] }),
  web_fetch: Object.freeze({ name: 'web_fetch', family: 8, category: 'read', risk: 'low', requiredScope: 'external', sideEffects: false, capabilities: ['web.fetch'] }),
  // Family 9: Git & File Comparison (non-mutating)
  git_status: Object.freeze({ name: 'git_status', family: 9, category: 'inspect', risk: 'low', requiredScope: 'workspace', sideEffects: false, capabilities: ['git.read'] }),
  git_diff: Object.freeze({ name: 'git_diff', family: 9, category: 'inspect', risk: 'low', requiredScope: 'workspace', sideEffects: false, capabilities: ['git.read'] }),
  compare_files: Object.freeze({ name: 'compare_files', family: 9, category: 'inspect', risk: 'low', requiredScope: 'workspace', sideEffects: false, capabilities: ['fs.compare'] }),
  // Family 10: Verification / Build / Lint / Typecheck
  lint: Object.freeze({ name: 'lint', family: 10, category: 'exec', risk: 'high', requiredScope: 'workspace', sideEffects: true, requiresIsolation: true, capabilities: ['process.exec', 'verify.lint'] }),
  typecheck: Object.freeze({ name: 'typecheck', family: 10, category: 'exec', risk: 'high', requiredScope: 'workspace', sideEffects: true, requiresIsolation: true, capabilities: ['process.exec', 'verify.typecheck'] }),
  build: Object.freeze({ name: 'build', family: 10, category: 'exec', risk: 'high', requiredScope: 'workspace', sideEffects: true, requiresIsolation: true, capabilities: ['process.exec', 'verify.build'] }),
  verify: Object.freeze({ name: 'verify', family: 10, category: 'exec', risk: 'high', requiredScope: 'workspace', sideEffects: true, requiresIsolation: true, capabilities: ['process.exec', 'verify.all'] })
});

export const NATIVE_TOOL_NAMES = Object.freeze(Object.keys(NATIVE_POLICY_DESCRIPTORS));

/**
 * Registers all 10 families of native workspace tools backed by ToolPolicy.
 * Preserves ToolPolicy as the single security/containment kernel while unifying schemas and V08.1 policy.
 */
export function registerNativeWorkspaceTools(registry, toolPolicy, runtimeCtx = {}) {
  const execWithCtx = (name) => async (args, callCtx) =>
    await toolPolicy.execute(name, args, { ...runtimeCtx, ...callCtx });

  const definitions = [
    // Family 1: read_file
    {
      ...NATIVE_POLICY_DESCRIPTORS.read_file,
      description: 'Read a bounded UTF-8 text file or local PDF inside the authorized workspace, with optional line ranges, pagination and SHA-256 hash.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 500, description: 'Workspace-relative file path.' },
          startLine: { type: 'integer', minimum: 1, description: '1-based start line for range reading.' },
          endLine: { type: 'integer', minimum: 1, description: '1-based inclusive end line.' },
          maxLines: { type: 'integer', minimum: 1, maximum: 2000, description: 'Maximum lines to return in this page.' },
          includeMetadata: { type: 'boolean', description: 'Return structured metadata (sha256, totalLines, pagination).' }
        },
        required: ['path'],
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('read_file')
    },

    // Family 2: write_file / edit_file / apply_patch
    {
      ...NATIVE_POLICY_DESCRIPTORS.write_file,
      description: 'Create a new UTF-8 file atomically or replace an existing file ONLY when expectedSha256 matches (creates quarantine backup and diff).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 500 },
          content: { type: 'string', maxLength: 1048576 },
          expectedSha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$', description: 'Required SHA-256 of existing file to prevent blind overwrite.' },
          createDirs: { type: 'boolean', description: 'Create missing parent directories inside workspace.' }
        },
        required: ['path', 'content'],
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('write_file')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.edit_file,
      description: 'Perform an exact text replacement on an existing workspace file with optional expectedSha256 check, quarantine backup, atomic write and diff.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 500 },
          oldText: { type: 'string', minLength: 1, maxLength: 200000 },
          newText: { type: 'string', maxLength: 200000 },
          expectedSha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
          replaceAll: { type: 'boolean' }
        },
        required: ['path', 'oldText', 'newText'],
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('edit_file')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.apply_patch,
      description: 'Apply a unified diff patch strictly to a workspace file with optional expectedSha256 check, conflict detection, backup and atomic write.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 500 },
          patch: { type: 'string', minLength: 1, maxLength: 200000 },
          expectedSha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' }
        },
        required: ['path', 'patch'],
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('apply_patch')
    },

    // Family 3: run_script / run_command / run_test
    {
      ...NATIVE_POLICY_DESCRIPTORS.run_script,
      description: 'Run a workspace .js/.mjs/.cjs (Node) or .py (Python) script with explicit argv, cwd, controlled stdin, timeout and captured logs.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 500 },
          runtime: { type: 'string', enum: ['node', 'python'] },
          args: { type: 'array', items: { type: 'string', maxLength: 2000 }, maxItems: 64 },
          cwd: { type: 'string', maxLength: 500 },
          stdin: { type: 'string', maxLength: 65536 },
          timeoutMs: { type: 'integer', minimum: 500, maximum: 120000 }
        },
        required: ['path'],
        additionalProperties: false
      },
      timeout: 125000,
      source: 'native',
      executor: execWithCtx('run_script')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.run_command,
      description: 'Run an allowlisted executable (node, python, python3, git, npm) with argv array (no shell interpolation) in the authorized workspace. For an existing JS/Python file prefer run_script instead of inline source.',
      inputSchema: {
        type: 'object',
        properties: {
          executable: { type: 'string', enum: ['node', 'python', 'python3', 'git', 'npm'] },
          args: { type: 'array', items: { type: 'string', maxLength: 2000 }, maxItems: 64 },
          cwd: { type: 'string', maxLength: 500 },
          stdin: { type: 'string', maxLength: 65536 },
          timeoutMs: { type: 'integer', minimum: 500, maximum: 120000 }
        },
        required: ['executable'],
        additionalProperties: false
      },
      timeout: 125000,
      source: 'native',
      executor: execWithCtx('run_command')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.run_test,
      description: 'Run the workspace package.json test script via Windows-safe Node+npm-cli.js invocation with logs and exit status.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', maxLength: 500 },
          extraArgs: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 32 },
          timeoutMs: { type: 'integer', minimum: 500, maximum: 120000 }
        },
        additionalProperties: false
      },
      timeout: 125000,
      source: 'native',
      executor: execWithCtx('run_test')
    },

    // Family 4: screenshot
    {
      ...NATIVE_POLICY_DESCRIPTORS.screenshot,
      description: 'Capture a real PNG screenshot from an authorized local browser page (http://127.0.0.1:<port>) via Playwright/CDP or an enabled desktop adapter. Never use run_command/Python/PowerShell to capture screenshots.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', enum: ['browser', 'desktop'] },
          url: { type: 'string', maxLength: 1000, description: 'Explicit local http://127.0.0.1:<port> URL.' },
          selector: { type: 'string', maxLength: 300 },
          fullPage: { type: 'boolean' },
          windowTitle: { type: 'string', maxLength: 200 },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 30000 }
        },
        additionalProperties: false
      },
      timeout: 35000,
      source: 'native',
      executor: execWithCtx('screenshot')
    },

    // Family 5: analyze_image
    {
      ...NATIVE_POLICY_DESCRIPTORS.analyze_image,
      description: 'Analyze one image using the active session model. Provide ONLY ONE: a real relative workspace path (do NOT send artifactId), OR a real artifactId returned by screenshot in this session (do NOT send path or placeholders like "." or "-"). Omit model or use "active".',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 500, description: 'Relative workspace image path (PNG, JPEG, WEBP). For captured screenshots, prefer artifactId.' },
          artifactId: { type: 'string', minLength: 1, maxLength: 120, description: 'Artifact ID returned by screenshot in the current session (e.g. shot_...).' },
          prompt: { type: 'string', minLength: 1, maxLength: 4000 },
          model: { type: 'string', maxLength: 160, description: 'Optional: omit or use "active". Legacy "vision" also means the active model, not a different route.' }
        },
        additionalProperties: false
      },
      timeout: 60000,
      source: 'native',
      executor: execWithCtx('analyze_image')
    },

    // Family 6: list_files / find_files / search_text
    {
      ...NATIVE_POLICY_DESCRIPTORS.list_files,
      description: 'List files and folders inside the authorized workspace with depth, entry limits, ignore patterns and optional tree view.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', maxLength: 500 },
          depth: { type: 'integer', minimum: 1, maximum: 8 },
          maxEntries: { type: 'integer', minimum: 1, maximum: 500 },
          includeTree: { type: 'boolean' },
          ignore: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 20 }
        },
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('list_files')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.find_files,
      description: 'Find workspace files matching a glob pattern (*, **, ?, {a,b}) with limits and secret/symlink exclusions.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', minLength: 1, maxLength: 300 },
          path: { type: 'string', maxLength: 500 },
          maxResults: { type: 'integer', minimum: 1, maximum: 500 },
          maxDepth: { type: 'integer', minimum: 1, maximum: 12 },
          ignore: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 20 }
        },
        required: ['pattern'],
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('find_files')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.search_text,
      description: 'Search text across non-secret workspace files using ripgrep (when available) or bounded Node fallback, with glob, regex and context lines.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          path: { type: 'string', maxLength: 500 },
          glob: { type: 'string', maxLength: 200 },
          regex: { type: 'boolean' },
          caseSensitive: { type: 'boolean' },
          contextLines: { type: 'integer', minimum: 0, maximum: 5 },
          maxMatches: { type: 'integer', minimum: 1, maximum: 200 },
          ignore: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 20 },
          includeMetadata: { type: 'boolean' }
        },
        required: ['query'],
        additionalProperties: false
      },
      timeout: 25000,
      source: 'native',
      executor: execWithCtx('search_text')
    },

    // Family 7: read_logs / search_logs
    {
      ...NATIVE_POLICY_DESCRIPTORS.read_logs,
      description: 'Read tail or paginated ranges of an authorized workspace log file, recorded job stdout/stderr or session Inspector events.',
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: ['file', 'job', 'inspector'] },
          path: { type: 'string', maxLength: 500 },
          runId: { type: 'string', maxLength: 120 },
          stream: { type: 'string', enum: ['all', 'stdout', 'stderr'] },
          tail: { type: 'integer', minimum: 1, maximum: 500 },
          startLine: { type: 'integer', minimum: 1 },
          endLine: { type: 'integer', minimum: 1 },
          cursor: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 500 }
        },
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('read_logs')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.search_logs,
      description: 'Search authorized workspace log files, recorded job stdout/stderr or session Inspector logs with cursor pagination and regex/literal filter.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          source: { type: 'string', enum: ['file', 'job', 'inspector'] },
          path: { type: 'string', maxLength: 500 },
          runId: { type: 'string', maxLength: 120 },
          stream: { type: 'string', enum: ['all', 'stdout', 'stderr'] },
          regex: { type: 'boolean' },
          caseSensitive: { type: 'boolean' },
          cursor: { type: 'integer', minimum: 0 },
          maxMatches: { type: 'integer', minimum: 1, maximum: 200 }
        },
        required: ['query'],
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('search_logs')
    },

    // Family 8: web_search / web_fetch
    {
      ...NATIVE_POLICY_DESCRIPTORS.web_search,
      description: 'Search the web via an explicitly configured search connector (returns URL, title, date and citation; never fabricates results when unconfigured).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 400 },
          maxResults: { type: 'integer', minimum: 1, maximum: 10 }
        },
        required: ['query'],
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('web_search')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.web_fetch,
      description: 'Fetch text/HTML content from an explicitly authorized host in the configured web connector with URL, title, date and citation.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', minLength: 8, maxLength: 2000 },
          maxChars: { type: 'integer', minimum: 256, maximum: 32000 }
        },
        required: ['url'],
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('web_fetch')
    },

    // Family 9: git_status / git_diff / compare_files
    {
      ...NATIVE_POLICY_DESCRIPTORS.git_status,
      description: 'Inspect non-mutating Git working tree status inside the authorized workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', maxLength: 500 }
        },
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('git_status')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.git_diff,
      description: 'Inspect uncommitted or staged Git diff inside the authorized workspace without mutating files.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', maxLength: 500 },
          staged: { type: 'boolean' },
          stat: { type: 'boolean' },
          baseRef: { type: 'string', maxLength: 120 }
        },
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('git_diff')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.compare_files,
      description: 'Compare two authorized workspace files (or a file against its quarantine backup) with SHA-256 hashes and unified diff.',
      inputSchema: {
        type: 'object',
        properties: {
          beforePath: { type: 'string', minLength: 1, maxLength: 500 },
          afterPath: { type: 'string', minLength: 1, maxLength: 500 },
          contextLines: { type: 'integer', minimum: 0, maximum: 10 }
        },
        required: ['beforePath', 'afterPath'],
        additionalProperties: false
      },
      timeout: 20000,
      source: 'native',
      executor: execWithCtx('compare_files')
    },

    // Family 10: lint / typecheck / build / verify (run_test registered above)
    {
      ...NATIVE_POLICY_DESCRIPTORS.lint,
      description: 'Run the workspace package.json lint script with measurable exit status and captured logs.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', maxLength: 500 },
          extraArgs: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 32 },
          timeoutMs: { type: 'integer', minimum: 500, maximum: 120000 }
        },
        additionalProperties: false
      },
      timeout: 125000,
      source: 'native',
      executor: execWithCtx('lint')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.typecheck,
      description: 'Run the workspace package.json typecheck script with measurable exit status and captured logs.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', maxLength: 500 },
          extraArgs: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 32 },
          timeoutMs: { type: 'integer', minimum: 500, maximum: 120000 }
        },
        additionalProperties: false
      },
      timeout: 125000,
      source: 'native',
      executor: execWithCtx('typecheck')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.build,
      description: 'Run the workspace package.json build script with measurable exit status and captured logs.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', maxLength: 500 },
          extraArgs: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 32 },
          timeoutMs: { type: 'integer', minimum: 500, maximum: 120000 }
        },
        additionalProperties: false
      },
      timeout: 125000,
      source: 'native',
      executor: execWithCtx('build')
    },
    {
      ...NATIVE_POLICY_DESCRIPTORS.verify,
      description: 'Run the workspace package.json verify script with measurable exit status and captured logs.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', maxLength: 500 },
          extraArgs: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 32 },
          timeoutMs: { type: 'integer', minimum: 500, maximum: 120000 }
        },
        additionalProperties: false
      },
      timeout: 125000,
      source: 'native',
      executor: execWithCtx('verify')
    }
  ];

  for (const def of definitions) {
    if (!registry.has(def.name)) {
      registry.register(def);
    }
  }
  return registry;
}

export function createDefaultToolRegistry(toolPolicy, options = {}) {
  const { runtimeCtx = {}, ...registryOptions } = options;
  const registry = new ToolRegistry(registryOptions);
  if (toolPolicy) {
    registerNativeWorkspaceTools(registry, toolPolicy, runtimeCtx);
  }
  return registry;
}
