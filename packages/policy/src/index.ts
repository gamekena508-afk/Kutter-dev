import type { AccessDecision } from "@kutter/contracts";

/**
 * M01 fail-closed permission composition. No execution gateway exists yet;
 * M06 must verify paths, commands, approvals and delegation at tool dispatch.
 */
export function inheritedDecision(
  parent: AccessDecision | undefined,
  child: AccessDecision | undefined
): AccessDecision {
  const p = parent ?? "ask";
  const c = child ?? "ask";
  if (p === "deny" || c === "deny") return "deny";
  if (p === "ask" || c === "ask") return "ask";
  return "allow";
}

export function isExecutableWithoutApproval(decision: AccessDecision): boolean {
  return decision === "allow";
}
