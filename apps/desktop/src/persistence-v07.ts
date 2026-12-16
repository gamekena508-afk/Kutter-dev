export interface InspectorFilterState {
  category: 'all' | 'tool' | 'agent' | 'context' | 'skill' | 'permission' | 'goal' | 'mcp' | 'error' | 'test';
  query: string;
  groupBy: 'none' | 'stage' | 'origin';
  autoScroll: boolean;
}

export interface PersistedUiState {
  version: 1;
  selectedSessionId: string | null;
  selectedWorkspace: string;
  panel: string;
  settingsSection: string;
  sidebarOpen: boolean;
  inspectorOpen: boolean;
  inspectorTab: string;
  leftWidth: number;
  rightWidth: number;
  draftsBySession: Record<string, string>;
  collapsedGroups: Record<string, boolean>;
  expandedEventIds: Record<string, boolean>;
  minimizedImages: Record<string, boolean>;
  openFilePaths: string[];
  activeFilePath: string | null;
  search: string;
  searchOpen: boolean;
  executionMode: string;
  executionPermission: string;
  inspectorFilters: InspectorFilterState;
}

const STORAGE_KEY = 'kutter-v07-ui-state';

export const DEFAULT_INSPECTOR_FILTERS: InspectorFilterState = {
  category: 'all',
  query: '',
  groupBy: 'none',
  autoScroll: true
};

export const DEFAULT_UI_STATE: PersistedUiState = {
  version: 1,
  selectedSessionId: null,
  selectedWorkspace: '',
  panel: 'conversation',
  settingsSection: 'Perfil',
  sidebarOpen: true,
  inspectorOpen: true,
  inspectorTab: 'execution',
  leftWidth: 248,
  rightWidth: 365,
  draftsBySession: {},
  collapsedGroups: {},
  expandedEventIds: {},
  minimizedImages: {},
  openFilePaths: [],
  activeFilePath: null,
  search: '',
  searchOpen: false,
  executionMode: 'orchestrate',
  executionPermission: 'ask',
  inspectorFilters: { ...DEFAULT_INSPECTOR_FILTERS }
};

function clampWidth(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.max(min, Math.min(max, n));
}

function safeRecord<T>(value: unknown, check: (v: unknown) => v is T, maxEntries = 200): Record<string, T> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, T> = {};
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (count >= maxEntries) break;
    if (typeof k === 'string' && k.length <= 200 && check(v)) {
      out[k] = v;
      count++;
    }
  }
  return out;
}

export function loadUiState(): PersistedUiState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UI_STATE, inspectorFilters: { ...DEFAULT_INSPECTOR_FILTERS } };
    const parsed = JSON.parse(raw) as Partial<PersistedUiState>;
    const filters = parsed.inspectorFilters && typeof parsed.inspectorFilters === 'object'
      ? {
          category: (['all', 'tool', 'agent', 'context', 'skill', 'error', 'test'] as const).includes(parsed.inspectorFilters.category as any)
            ? parsed.inspectorFilters.category!
            : 'all',
          query: typeof parsed.inspectorFilters.query === 'string' ? parsed.inspectorFilters.query.slice(0, 200) : '',
          groupBy: (['none', 'stage', 'origin'] as const).includes(parsed.inspectorFilters.groupBy as any)
            ? parsed.inspectorFilters.groupBy!
            : 'none',
          autoScroll: typeof parsed.inspectorFilters.autoScroll === 'boolean' ? parsed.inspectorFilters.autoScroll : true
        }
      : { ...DEFAULT_INSPECTOR_FILTERS };

    return {
      version: 1,
      selectedSessionId: typeof parsed.selectedSessionId === 'string' ? parsed.selectedSessionId : null,
      selectedWorkspace: typeof parsed.selectedWorkspace === 'string' ? parsed.selectedWorkspace : '',
      panel: typeof parsed.panel === 'string' ? parsed.panel : 'conversation',
      settingsSection: typeof parsed.settingsSection === 'string' ? parsed.settingsSection : 'Geral',
      sidebarOpen: typeof parsed.sidebarOpen === 'boolean' ? parsed.sidebarOpen : true,
      inspectorOpen: typeof parsed.inspectorOpen === 'boolean' ? parsed.inspectorOpen : true,
      inspectorTab: typeof parsed.inspectorTab === 'string' ? parsed.inspectorTab : 'execution',
      leftWidth: clampWidth(parsed.leftWidth, 180, 380, 248),
      rightWidth: clampWidth(parsed.rightWidth, 240, 620, 365),
      draftsBySession: safeRecord(parsed.draftsBySession, (v): v is string => typeof v === 'string' && v.length <= 20000, 50),
      collapsedGroups: safeRecord(parsed.collapsedGroups, (v): v is boolean => typeof v === 'boolean', 100),
      expandedEventIds: safeRecord(parsed.expandedEventIds, (v): v is boolean => typeof v === 'boolean', 300),
      minimizedImages: safeRecord(parsed.minimizedImages, (v): v is boolean => typeof v === 'boolean', 200),
      openFilePaths: Array.isArray(parsed.openFilePaths)
        ? parsed.openFilePaths.filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length <= 400).slice(-12)
        : [],
      activeFilePath: typeof parsed.activeFilePath === 'string' ? parsed.activeFilePath : null,
      search: typeof parsed.search === 'string' ? parsed.search.slice(0, 200) : '',
      searchOpen: typeof parsed.searchOpen === 'boolean' ? parsed.searchOpen : false,
      executionMode:
        parsed.executionPermission === 'readonly' || parsed.executionMode === 'review' || parsed.executionMode === 'research'
          ? 'plan'
          : ['orchestrate', 'plan', 'execute'].includes(parsed.executionMode as any)
          ? parsed.executionMode! : 'orchestrate',
      executionPermission:
        parsed.executionPermission === 'readonly'
          ? 'ask'
          : ['ask', 'edits', 'auto'].includes(parsed.executionPermission as any)
          ? parsed.executionPermission! : 'ask',
      inspectorFilters: filters
    };
  } catch {
    return { ...DEFAULT_UI_STATE, inspectorFilters: { ...DEFAULT_INSPECTOR_FILTERS } };
  }
}

export function saveUiState(state: PersistedUiState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Quota exceeded or storage blocked: fail quietly without crashing UI.
  }
}

export function draftKey(sessionId: string | null | undefined): string {
  return sessionId || '__new__';
}
