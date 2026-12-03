import { completionMatchesChild, createDispatchId } from "@thoobius/workflow-controller-core";

export type Role = "kaylee" | "tank";
export type Verdict = "merge_ready" | "blockers" | "unclear";
export type Finding = { id: string; summary: string; url: string };
/** Persisted OpenClaw child identity. A worker-echoed dispatch id is never identity. */
export type ChildRef = { runId: string; childSessionKey: string };
export type Assignment = {
  role: Role;
  dispatchId: string;
  headSha: string;
  /** Per-step attempt (role + head), independent of `fixRounds`. */
  attempt: number;
  findings?: Finding[];
  /** Set by `recordDispatch` after the child is actually spawned. */
  child?: ChildRef;
  /** A matching completion was already consumed; the child cannot be re-awaited. */
  completed?: boolean;
};
export type WaitingPhase = "awaiting_review" | "awaiting_fix";
export type Flow = {
  id: string;
  prUrl: string;
  revision: number;
  phase: WaitingPhase | "ready_for_human" | "paused";
  headSha: string;
  /** Base branch pinned at start; any change pauses the flow. */
  baseRef: string;
  /** Posted review must be authored by this login. */
  reviewerLogin: string;
  fixRounds: number;
  maxFixRounds: number;
  /** Attempts used per step, keyed `role:headSha`. Bounds retries. */
  attempts: Record<string, number>;
  maxStepAttempts: number;
  assignment?: Assignment;
  reviewUrl?: string;
  pauseReason?: string;
  /** Phase to return to on resume. Present only while paused. */
  resumePhase?: WaitingPhase;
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
export type ReviewEvidence = {
  id: number;
  state: string;
  login: string;
  commitSha: string;
  body: string;
  /** Ids of the inline comments that belong to this review. */
  commentIds: number[];
};
export type CompareEvidence = { baseSha: string; headSha: string; status: string };
/** Facts read from GitHub by the controller, never supplied by a worker or model. */
export type PrEvidence = {
  headSha: string;
  open: boolean;
  baseRef: string;
  /** `null` means GitHub is still computing; this is a refresh, not a verdict. */
  mergeable: boolean | null;
  requiredChecksPassed?: boolean;
  review?: ReviewEvidence;
  compare?: CompareEvidence;
};
export type ChildEvent = ChildRef;
/** `applied: false` means the flow object is returned unchanged and nothing must be journaled. */
export type Transition = { flow: Flow; applied: boolean; reason?: string };

export const REVIEW_STATES = ["COMMENTED", "CHANGES_REQUESTED", "APPROVED"];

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
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const stepKey = (role: Role, headSha: string) => `${role}:${headSha}`;

/** `<!-- belt-review dispatch=<id> head=<sha> verdict=<verdict> -->` */
export function reviewMarker(dispatchId: string, headSha: string, verdict: Verdict): string {
  return `<!-- belt-review dispatch=${dispatchId} head=${headSha} verdict=${verdict} -->`;
}

function parseMarker(body: string): { dispatch: string; head: string; verdict: string } | undefined {
  const found = [...body.matchAll(/<!-- belt-review dispatch=(\S+) head=([0-9a-f]{40}) verdict=(\S+) -->/g)];
  if (found.length !== 1) return undefined; // missing or ambiguous
  return { dispatch: found[0][1], head: found[0][2], verdict: found[0][3] };
}

export function reviewIdFromUrl(prUrl: string, reviewUrl: string): number | undefined {
  const match = new RegExp(`^${escapeRegExp(prUrl.replace(/\/$/, ""))}#pullrequestreview-([1-9][0-9]*)$`).exec(reviewUrl);
  return match ? Number(match[1]) : undefined;
}

function findingCommentId(prUrl: string, url: string): number | undefined {
  const match = new RegExp(`^${escapeRegExp(prUrl.replace(/\/$/, ""))}#discussion_r([1-9][0-9]*)$`).exec(url);
  return match ? Number(match[1]) : undefined;
}

function nextAssignment(
  flow: Flow, role: Role, headSha: string, findings?: Finding[],
): { assignment: Assignment; attempts: Record<string, number> } | undefined {
  const key = stepKey(role, headSha);
  const attempt = (flow.attempts[key] ?? 0) + 1;
  if (attempt > flow.maxStepAttempts) return undefined;
  return {
    attempts: { ...flow.attempts, [key]: attempt },
    assignment: {
      role, headSha, attempt,
      dispatchId: createDispatchId({ namespace: "belt-review", flowId: flow.id, recordId: key, attempt }),
      ...(findings ? { findings } : {}),
    },
  };
}

export function startFlow(input: {
  id: string; prUrl: string; headSha: string; baseRef: string;
  reviewerLogin: string; maxFixRounds?: number; maxStepAttempts?: number;
}): Flow {
  requireText(input.id, "flow id");
  requireText(input.prUrl, "PR URL");
  requireText(input.headSha, "head SHA");
  requireText(input.baseRef, "base ref");
  requireText(input.reviewerLogin, "reviewer login");
  parsePrUrl(input.prUrl);
  if (!validSha(input.headSha)) throw new Error("head SHA must be a full 40-character hex SHA");
  const maxFixRounds = input.maxFixRounds ?? 3;
  if (!Number.isSafeInteger(maxFixRounds) || maxFixRounds < 0) {
    throw new Error("maxFixRounds must be a nonnegative integer");
  }
  const maxStepAttempts = input.maxStepAttempts ?? 3;
  if (!Number.isSafeInteger(maxStepAttempts) || maxStepAttempts < 1) {
    throw new Error("maxStepAttempts must be a positive integer");
  }
  const flow: Flow = {
    id: input.id, prUrl: input.prUrl, revision: 0,
    phase: "awaiting_review", headSha: input.headSha, baseRef: input.baseRef,
    reviewerLogin: input.reviewerLogin,
    fixRounds: 0, maxFixRounds, attempts: {}, maxStepAttempts,
  };
  const first = nextAssignment(flow, "kaylee", flow.headSha)!;
  flow.attempts = first.attempts;
  flow.assignment = first.assignment;
  return flow;
}

/**
 * Pause keeps the outstanding assignment (and its child identity) so a later
 * completion can still be reconciled and `resume` can reattach or redispatch.
 */
export function pause(flow: Flow, reason: string, opts: { completed?: boolean } = {}): Flow {
  const resumePhase = flow.phase === "awaiting_review" || flow.phase === "awaiting_fix"
    ? flow.phase : flow.resumePhase;
  return {
    ...flow, revision: flow.revision + 1, phase: "paused", pauseReason: reason,
    ...(resumePhase ? { resumePhase } : {}),
    ...(flow.assignment && opts.completed ? { assignment: { ...flow.assignment, completed: true } } : {}),
  };
}

const ignored = (flow: Flow, reason: string): Transition => ({ flow, applied: false, reason });
const applied = (flow: Flow, reason?: string): Transition => ({ flow, applied: true, ...(reason ? { reason } : {}) });

/** Record the real child identity right after spawn, before waiting. */
export function recordDispatch(flow: Flow, child: ChildRef): Flow {
  requireText(child.runId, "runId");
  requireText(child.childSessionKey, "childSessionKey");
  if ((flow.phase !== "awaiting_review" && flow.phase !== "awaiting_fix") || !flow.assignment) {
    throw new Error("flow has no assignment to dispatch");
  }
  if (flow.assignment.child) throw new Error("assignment already has a dispatched child");
  return { ...flow, revision: flow.revision + 1, assignment: { ...flow.assignment, child } };
}

/** Gate for the current assignee's completion: ignore anything that is not that child. */
function currentChild(flow: Flow, role: Role, phase: WaitingPhase, event: ChildEvent): string | undefined {
  if (flow.phase === "paused") return "flow is paused; completion not applied";
  if (flow.phase !== phase || flow.assignment?.role !== role) return "flow is not awaiting this completion";
  if (!flow.assignment.child) return "no dispatched child recorded";
  if (!completionMatchesChild(flow.assignment.child, event)) return "completion is not from the current child";
  return undefined;
}

/** A one-shot child completion received during a pause must not be re-awaited. */
function pausedCompletion(flow: Flow, role: Role, phase: WaitingPhase, event: ChildEvent): Transition | undefined {
  if (flow.phase !== "paused") return undefined;
  if (flow.resumePhase !== phase || flow.assignment?.role !== role || !flow.assignment.child ||
      !completionMatchesChild(flow.assignment.child, event) || flow.assignment.completed) {
    return ignored(flow, "flow is paused; completion not from an outstanding child");
  }
  return applied({ ...flow, revision: flow.revision + 1,
    assignment: { ...flow.assignment, completed: true } }, "matching completion received while paused; redispatch required");
}

function prStateProblem(flow: Flow, evidence: PrEvidence): string | undefined {
  if (!validSha(evidence.headSha)) return "invalid PR head evidence";
  if (!evidence.open) return "PR is no longer open";
  if (evidence.baseRef !== flow.baseRef) return "PR base branch changed";
  return undefined;
}

export function acceptReview(flow: Flow, event: ChildEvent, result: ReviewResult, evidence: PrEvidence): Transition {
  const paused = pausedCompletion(flow, "kaylee", "awaiting_review", event);
  if (paused) return paused;
  const skip = currentChild(flow, "kaylee", "awaiting_review", event);
  if (skip) return ignored(flow, skip);
  const assignment = flow.assignment!;
  const bad = (reason: string) => applied(pause(flow, reason, { completed: true }), reason);

  if (result.dispatchId !== assignment.dispatchId) return bad("review dispatch identity mismatch");
  const problem = prStateProblem(flow, evidence);
  if (problem) return bad(problem);
  if (!validSha(result.reviewedSha)) return bad("invalid review SHA evidence");
  if (result.reviewedSha !== flow.headSha || evidence.headSha !== flow.headSha) {
    return bad("stale review or changed PR head");
  }

  const review = evidence.review;
  const reviewId = reviewIdFromUrl(flow.prUrl, result.reviewUrl);
  if (!review || reviewId === undefined || review.id !== reviewId) return bad("posted review not bound to reported review URL");
  if (!REVIEW_STATES.includes(review.state)) return bad("posted review is not submitted");
  if (!flow.reviewerLogin || review.login !== flow.reviewerLogin) return bad("posted review author not allowed");
  if (review.commitSha !== flow.headSha) return bad("posted review not verified at exact head");
  const marker = parseMarker(review.body);
  if (!marker || marker.dispatch !== assignment.dispatchId || marker.head !== flow.headSha) {
    return bad("posted review lacks matching dispatch marker");
  }
  if (marker.verdict !== result.verdict) return bad("posted review verdict differs from reported verdict");

  if (result.verdict === "merge_ready") {
    if (result.findings.length > 0) return bad("merge-ready verdict conflicts with blockers");
    if (evidence.mergeable === null) return ignored(flow, "mergeability still computing; refresh evidence and redeliver");
    if (!evidence.requiredChecksPassed || !evidence.mergeable) return bad("required checks or mergeability not verified");
    return applied({
      ...flow, revision: flow.revision + 1, phase: "ready_for_human",
      assignment: undefined, reviewUrl: result.reviewUrl,
    });
  }
  if (result.verdict !== "blockers") return bad("ambiguous or invalid review findings");
  if (!validFindings(flow.prUrl, result.findings, review.commentIds)) return bad("ambiguous or invalid review findings");
  if (flow.fixRounds >= flow.maxFixRounds) return bad("fix-round limit reached");
  const planned = nextAssignment(flow, "tank", flow.headSha, result.findings);
  if (!planned) return bad("step retry budget exhausted");
  return applied({
    ...flow, revision: flow.revision + 1, phase: "awaiting_fix",
    reviewUrl: result.reviewUrl, attempts: planned.attempts, assignment: planned.assignment,
  });
}

export function acceptFix(flow: Flow, event: ChildEvent, result: FixResult, evidence: PrEvidence): Transition {
  const paused = pausedCompletion(flow, "tank", "awaiting_fix", event);
  if (paused) return paused;
  const skip = currentChild(flow, "tank", "awaiting_fix", event);
  if (skip) return ignored(flow, skip);
  const bad = (reason: string) => applied(pause(flow, reason, { completed: true }), reason);

  if (result.dispatchId !== flow.assignment!.dispatchId) return bad("fix dispatch identity mismatch");
  const problem = prStateProblem(flow, evidence);
  if (problem) return bad(problem);
  if (!validSha(result.pushedSha) || result.baseSha !== flow.headSha || result.pushedSha === flow.headSha || evidence.headSha !== result.pushedSha) {
    return bad("pushed fix not verified on remote PR");
  }
  const compare = evidence.compare;
  if (!compare || compare.baseSha !== flow.headSha || compare.headSha !== result.pushedSha || compare.status !== "ahead") {
    return bad("pushed head does not descend from reviewed head");
  }
  const planned = nextAssignment({ ...flow, fixRounds: flow.fixRounds + 1 }, "kaylee", result.pushedSha);
  if (!planned) return bad("step retry budget exhausted");
  return applied({
    ...flow, revision: flow.revision + 1, phase: "awaiting_review",
    headSha: result.pushedSha, fixRounds: flow.fixRounds + 1,
    reviewUrl: undefined, attempts: planned.attempts, assignment: planned.assignment,
  });
}

export type ResumeAction = "reattach" | "redispatch";

/**
 * Human/controller resume from `paused`, after re-reading evidence.
 * - `reattach`: the outstanding child is still running; keep its identity.
 * - `redispatch`: bump the step attempt (new dispatch id, no child) within the retry budget.
 * If the PR head moved, explicit redispatch and verified ancestry start a fresh Kaylee review.
 */
export function resume(flow: Flow, input: { action: ResumeAction; reason: string; evidence: PrEvidence }): Transition {
  requireText(input.reason, "resume reason");
  if (flow.phase !== "paused" || !flow.resumePhase || !flow.assignment) return ignored(flow, "flow is not resumable");
  const { evidence } = input;
  const problem = prStateProblem(flow, evidence);
  if (problem) return ignored(flow, `cannot resume: ${problem}`);
  const base: Flow = { ...flow, revision: flow.revision + 1, pauseReason: undefined, resumePhase: undefined };

  if (evidence.headSha !== flow.headSha) {
    if (input.action === "reattach") return ignored(flow, "cannot reattach: head moved; redispatch explicitly");
    const compare = evidence.compare;
    if (!compare || compare.baseSha !== flow.headSha || compare.headSha !== evidence.headSha || compare.status !== "ahead") {
      return ignored(flow, "cannot resume: PR head moved without verified ancestry");
    }
    const movedFix = flow.resumePhase === "awaiting_fix" ? 1 : 0;
    if (flow.fixRounds + movedFix > flow.maxFixRounds) return ignored(flow, "cannot resume: fix-round limit reached");
    const planned = nextAssignment(base, "kaylee", evidence.headSha);
    if (!planned) return ignored(flow, "cannot resume: step retry budget exhausted");
    return applied({
      ...base, phase: "awaiting_review", headSha: evidence.headSha, fixRounds: flow.fixRounds + movedFix, reviewUrl: undefined,
      attempts: planned.attempts, assignment: planned.assignment,
    });
  }

  if (input.action === "reattach") {
    const a = flow.assignment;
    if (!a.child || a.completed) return ignored(flow, "cannot reattach: no outstanding child");
    return applied({ ...base, phase: flow.resumePhase });
  }
  const a = flow.assignment;
  const planned = nextAssignment(base, a.role, a.headSha, a.findings);
  if (!planned) return ignored(flow, "cannot redispatch: step retry budget exhausted");
  return applied({ ...base, phase: flow.resumePhase, attempts: planned.attempts, assignment: planned.assignment });
}

export type RecoveryProposal = "retry_same_step" | "refresh_and_reevaluate" | "use_log_fallback" | "pause_for_human";
export type FailureKind = "transient_dispatch" | "head_changed" | "notion_unavailable" | "unknown";

/** Remaining redispatches for the flow's current step; feed to `allowedRecovery`. */
export function retriesRemaining(flow: Flow): number {
  const a = flow.assignment;
  return a ? Math.max(0, flow.maxStepAttempts - (flow.attempts[stepKey(a.role, a.headSha)] ?? 0)) : 0;
}

/** The model may suggest an option, but this gate alone decides whether it is permitted. */
export function allowedRecovery(kind: FailureKind, proposal: RecoveryProposal, retries: number): boolean {
  if (proposal === "pause_for_human") return true;
  if (kind === "transient_dispatch") return proposal === "retry_same_step" && retries > 0;
  if (kind === "head_changed") return proposal === "refresh_and_reevaluate";
  if (kind === "notion_unavailable") return proposal === "use_log_fallback";
  return false;
}

/** Each finding must be a discussion anchor on this PR that belongs to the verified review. */
function validFindings(prUrl: string, findings: Finding[], reviewCommentIds: number[]): boolean {
  const seen = new Set<string>();
  return findings.length > 0 && findings.every((finding) => {
    const commentId = findingCommentId(prUrl, finding.url);
    if (!finding.id.trim() || !finding.summary.trim() || commentId === undefined) return false;
    if (!reviewCommentIds.includes(commentId) || seen.has(finding.url)) return false;
    seen.add(finding.url);
    return true;
  });
}
