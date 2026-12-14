import type { Job, MissionState } from "@kutter/contracts";

const allowed: Record<MissionState, readonly MissionState[]> = {
  intake: ["planning", "ready", "blocked", "cancelled", "failed"],
  planning: ["ready", "waiting_approval", "blocked", "cancelled", "failed"],
  ready: ["running", "waiting_approval", "blocked", "cancelled", "failed"],
  running: ["reviewing", "waiting_approval", "blocked", "cancelled", "failed"],
  reviewing: ["acceptance", "ready", "blocked", "cancelled", "failed"],
  acceptance: ["delivered", "ready", "blocked", "cancelled", "failed"],
  delivered: [],
  waiting_approval: ["ready", "blocked", "cancelled", "failed"],
  blocked: ["ready", "cancelled", "failed"],
  cancelled: [],
  failed: []
};
export function canTransition(from: MissionState, to: MissionState): boolean {
  return allowed[from].includes(to);
}

/** Structural DAG gate only. No agent launching or autonomous execution in M01. */
export function orderJobs(jobs: readonly Job[]): string[] {
  const indexed = new Map<string, Job>();
  for (const job of jobs) {
    if (indexed.has(job.id)) throw new Error("Duplicate job id: " + job.id);
    indexed.set(job.id, job);
  }
  const ordered: string[] = [];
  const states = new Map<string, "visiting" | "visited">();
  const visit = (id: string): void => {
    const item = indexed.get(id);
    if (!item) throw new Error("Unknown dependency: " + id);
    if (states.get(id) === "visiting") throw new Error("Mission job dependency cycle at " + id);
    if (states.get(id) === "visited") return;
    states.set(id, "visiting");
    for (const dep of item.dependsOn) {
      if (indexed.get(dep)?.missionId !== item.missionId) throw new Error("Cross-mission or unknown dependency: " + dep);
      visit(dep);
    }
    states.set(id, "visited");
    ordered.push(id);
  };
  for (const job of jobs) visit(job.id);
  return ordered;
}

/** Only accepted dependencies qualify, not just completed/claimed jobs. */
export function readyJobs(jobs: readonly Job[]): Job[] {
  orderJobs(jobs);
  const indexed = new Map(jobs.map(job => [job.id, job]));
  return jobs.filter(job => job.state === "ready" &&
    job.dependsOn.every(id => indexed.get(id)?.state === "accepted"));
}
