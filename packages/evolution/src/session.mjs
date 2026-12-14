import { MemoryStore } from '../../memory/src/index.mjs';
import { identifier } from '../../memory/src/storage.mjs';
import { Evolution } from './index.mjs';

/** The trusted host binds the workspace once. The session exposes only retrieval. */
export function openLearningSession(dataDir, { projectId, sessionId }) {
  const scope = Object.freeze({ projectId: identifier(projectId), sessionId: identifier(sessionId) });
  const memory = MemoryStore.open(dataDir);
  let evolution;
  try {
    evolution = new Evolution(dataDir);
  } catch (error) {
    memory.close();
    throw error;
  }

  return Object.freeze({
    onboard: () => memory.onboard(scope),
    search(query) {
      const entries = memory.search(query, scope);
      const procedures = evolution.retrieve({ projectId: scope.projectId, query }).map(skill => ({
        layer: 'PROCEDURES',
        scope: 'project',
        projectId: scope.projectId,
        status: 'active',
        source: skill.manifest.proposalId,
        ...skill,
      }));
      return { entries, procedures };
    },
    close() {
      try { evolution.close(); } finally { memory.close(); }
    },
  });
}
