import { createDispatchId } from "@thoobius/workflow-controller-core";

export type Role = "kaylee" | "tank";
export type Verdict = "merge_ready" | "blockers" | "unclear";
export type Finding = { id: string; summary: string; url: string };
export type Assignment = {
  role: Role;
  dispatchId: string;
  headSha: string;
  findings?: Finding[];
};
export type Flow = {
  id: string;
  prUrl: string;
  revision: number;
  phase: "awaiting_review" | "awaiting_fix" | "ready_for_human" | "paused";
  headSha: string;
  fixRounds: number;
  maxFixRounds: number;
  assignment?: Assignment;
  reviewUrl?: string;
  pauseReason?: string;
};
export type ReviewResult = {
  dispatchId: string;
  reviewedSha: string;
  verdict: Verdict;
  reviewUrl: string;
  findings: Finding[];
};
export type FixResult = {
  dispatchId: string;
  baseSha: string;
  pushedSha: string;
};
export type PrEvidence = {
  headSha: string;
  reviewCommitSha?: string;
  requiredChecksPassed?: boolean;
  mergeable?: boolean;
};

export function parsePrUrl(url: string): { owner: string; repo: string; number: number } {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/.exec(url);
  if (!match) throw new Error("invalid GitHub PR URL");
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number) || match[1] === "." || match[1] === ".." || match[2] === "." || match[2] === "..") {
    throw new Error("invalid GitHub PR URL");
  }
  return { owner: match[1], repo: match[2], number };
}

function validSha(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value);
}

function requireText(value: string, label: string): void {
  if (!value.trim()) throw new Error(`${label} is required`);
}

function assignment(flow: Flow, role: Role, headSha: string, findings?: Finding[]): Assignment {
  return {
    role,
    dispatchId: createDispatchId({
      namespace: "belt-review",
      flowId: flow.id,
      recordId: `${role}:${headSha}`,
      attempt: flow.fixRounds + 1,
    }),
    headSha,
    ...(findings ? { findings } : {}),
  };
}

export function startFlow(input: { id: string; prUrl: string; headSha: string; maxFixRounds?: number }): Flow {
  requireText(input.id, "flow id");
  requireText(input.prUrl, "PR URL");
  requireText(input.headSha, "head SHA");
  parsePrUrl(input.prUrl);
  if (!validSha(input.headSha)) throw new Error("head SHA must be a full 40-character hex SHA");
  const maxFixRounds = input.maxFixRounds ?? 3;
  if (!Number.isSafeInteger(maxFixRounds) || maxFixRounds < 0) {
    throw new Error("maxFixRounds must be a nonnegative integer");
  }
  const flow: Flow = {
    id: input.id, prUrl: input.prUrl, revision: 0,
    phase: "awaiting_review", headSha: input.headSha,
    fixRounds: 0, maxFixRounds,
  };
  flow.assignment = assignment(flow, "kaylee", flow.headSha);
  return flow;
}

export function pause(flow: Flow, reason: string): Flow {
  return { ...flow, revision: flow.revision + 1, phase: "paused", assignment: undefined, pauseReason: reason };
}

export function acceptReview(flow: Flow, result: ReviewResult, evidence: PrEvidence): Flow {
  if (flow.phase !== "awaiting_review" || flow.assignment?.role !== "kaylee") {
    throw new Error("flow is not awaiting a Kaylee review");
  }
  if (result.dispatchId !== flow.assignment.dispatchId) {
    return pause(flow, "review dispatch identity mismatch");
  }
  if (!validSha(result.reviewedSha) || !validSha(evidence.headSha)) {
    return pause(flow, "invalid review SHA evidence");
  }
  if (result.reviewedSha !== flow.headSha || evidence.headSha !== flow.headSha) {
    return pause(flow, "stale review or changed PR head");
  }
  if (!result.reviewUrl || evidence.reviewCommitSha !== flow.headSha) {
    return pause(flow, "posted review not verified at exact head");
  }
  if (result.verdict === "merge_ready") {
    if (result.findings.length > 0) return pause(flow, "merge-ready verdict conflicts with blockers");
    if (!evidence.requiredChecksPassed || !evidence.mergeable) {
      return pause(flow, "required checks or mergeability not verified");
    }
    return {
      ...flow, revision: flow.revision + 1, phase: "ready_for_human",
      assignment: undefined, reviewUrl: result.reviewUrl,
    };
  }
  if (result.verdict !== "blockers" || !validFindings(result.findings)) {
    return pause(flow, "ambiguous or invalid review findings");
  }
  if (flow.fixRounds >= flow.maxFixRounds) return pause(flow, "fix-round limit reached");
  const next: Flow = {
    ...flow, revision: flow.revision + 1, phase: "awaiting_fix",
    reviewUrl: result.reviewUrl,
  };
  next.assignment = assignment(next, "tank", flow.headSha, result.findings);
  return next;
}

export function acceptFix(flow: Flow, result: FixResult, evidence: PrEvidence): Flow {
  if (flow.phase !== "awaiting_fix" || flow.assignment?.role !== "tank") {
    throw new Error("flow is not awaiting a Tank fix");
  }
  if (result.dispatchId !== flow.assignment.dispatchId) return pause(flow, "fix dispatch identity mismatch");
  if (!validSha(result.pushedSha) || result.baseSha !== flow.headSha || result.pushedSha === flow.headSha || evidence.headSha !== result.pushedSha) {
    return pause(flow, "pushed fix not verified on remote PR");
  }
  const next: Flow = {
    ...flow, revision: flow.revision + 1, phase: "awaiting_review",
    headSha: result.pushedSha, fixRounds: flow.fixRounds + 1,
    reviewUrl: undefined,
  };
  next.assignment = assignment(next, "kaylee", next.headSha);
  return next;
}

export type RecoveryProposal = "retry_same_step" | "refresh_and_reevaluate" | "use_log_fallback" | "pause_for_human";
export type FailureKind = "transient_dispatch" | "head_changed" | "notion_unavailable" | "unknown";

/** The model may suggest an option, but this gate alone decides whether it is permitted. */
export function allowedRecovery(kind: FailureKind, proposal: RecoveryProposal, retriesRemaining: number): boolean {
  if (proposal === "pause_for_human") return true;
  if (kind === "transient_dispatch") return proposal === "retry_same_step" && retriesRemaining > 0;
  if (kind === "head_changed") return proposal === "refresh_and_reevaluate";
  if (kind === "notion_unavailable") return proposal === "use_log_fallback";
  return false;
}

function validFindings(findings: Finding[]): boolean {
  return findings.length > 0 && findings.every((finding) =>
    Boolean(finding.id.trim() && finding.summary.trim() && /^https:\/\//.test(finding.url)));
}
