import type { Evidence, Job, Review, ReviewCriterion, ReviewPacket } from "@kutter/contracts";

/**
 * The reviewer receives references, criteria, and evidence but never the
 * executor's self-rating. The actual reviewer service belongs to M14.
 */
export function makeReviewPacket(
  job: Job, criteria: readonly ReviewCriterion[],
  evidence: readonly Evidence[], references: readonly string[]
): ReviewPacket {
  return {
    job: { ...job, dependsOn: [...job.dependsOn], criteria: [...job.criteria] },
    criteria: criteria.map(item => ({ ...item })),
    evidence: evidence.map(item => ({ ...item })),
    references: [...references]
  };
}

export interface AcceptanceResult {
  accepted: boolean;
  blockers: string[];
}
export function reviewAcceptance(packet: ReviewPacket, review: Review): AcceptanceResult {
  const blockers: string[] = [];
  if (review.jobId !== packet.job.id) blockers.push("Review does not match the job");
  if (!review.reviewerIndependent) blockers.push("Independent review not demonstrated");
  const evidence = new Set(packet.evidence.map(item => item.id));
  const found = new Set<string>();
  for (const finding of review.findings) {
    if (found.has(finding.criterionId)) blockers.push("Duplicate finding: " + finding.criterionId);
    found.add(finding.criterionId);
    if (finding.passed && finding.evidenceIds.some(id => !evidence.has(id))) {
      blockers.push("Unverified evidence reference for " + finding.criterionId);
    }
  }
  for (const criterion of packet.criteria.filter(c => c.required)) {
    const finding = review.findings.find(f => f.criterionId === criterion.id);
    if (!finding?.passed) {
      blockers.push("Required criterion failed or missing: " + criterion.id);
    } else if (finding.evidenceIds.length === 0) {
      blockers.push("Required criterion has no evidence: " + criterion.id);
    }
  }
  return { accepted: blockers.length === 0, blockers };
}
