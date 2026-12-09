import crypto from "node:crypto";
import { createDeadlineTag, deadlineAt } from "@thoobius/workflow-controller-core";
import { recordDispatch, type Assignment, type Flow } from "./index.js";
import type { FlowStore } from "./journal.js";

export type DispatchRequest = {
  agentId: "kaylee" | "tank";
  sessionKey: string;
  idempotencyKey: string;
  message: string;
  deliver: false;
};

/**
 * The live implementation must use OpenClaw's idempotent subagent.run, runTask,
 * and tag-aware session-turn scheduling. None of these operations may be
 * substituted with a model-authored shell command.
 */
export interface DispatchPort {
  run(request: DispatchRequest): Promise<{ runId: string; sessionKey?: string }>;
  ensureLinked(input: {
    flowId: string; runId: string; childSessionKey: string; dispatchId: string;
    agentId: "kaylee" | "tank"; message: string;
  }): Promise<void>;
  ensureDeadline(input: {
    tag: string; at: string; flowId: string; runId: string; childSessionKey: string;
  }): Promise<void>;
}

function childSessionKey(assignment: Assignment): string {
  const suffix = crypto.createHash("sha256").update(assignment.dispatchId).digest("hex").slice(0, 24);
  return `agent:${assignment.role}:belt-review-${suffix}`;
}

export function boundedBrief(flow: Flow): string {
  const a = flow.assignment;
  if (!a) throw new Error("no BELT assignment");
  const identity = `Dispatch ${a.dispatchId}; PR ${flow.prUrl}; exact head ${a.headSha}.`;
  if (a.role === "kaylee") return [
    "Load your Kaylee persona, BELT strategy, and recent monitor/work-log context first.", identity,
    "Review only this exact head; verify code, checks, and the required feature-specific browser gate.",
    `Publish one GitHub review with exactly one marker: <!-- belt-review dispatch=${a.dispatchId} head=${a.headSha} verdict=<merge_ready|blockers|unclear> --> (replace the angle-bracket choice with the single actual verdict).`,
    "Return dispatchId, reviewedSha, verdict (merge_ready, blockers, or unclear), posted reviewUrl, and linked inline findings.",
    "Write back useful memory and canonical BELT monitor/work-log results. Do not merge or deploy.",
  ].join("\n");
  const findings = a.findings ?? [];
  if (!findings.length) throw new Error("Tank assignment requires verified review findings");
  return [
    "Load your Tank persona, BELT strategy, and recent monitor/work-log context first.", identity,
    "Fix only these verified review findings on the PR branch, in an isolated worktree:",
    ...findings.map((f) => `- ${f.id}: ${f.summary} (${f.url})`),
    "Run targeted checks; push the fix; read the remote PR head back before reporting.",
    "Return dispatchId, baseSha, pushedSha. Write back memory and canonical BELT monitor/work-log results.",
    "Do not merge or deploy.",
  ].join("\n");
}

/**
 * Safe to retry after a crash: run uses the persisted dispatch id as an
 * idempotency key. Checkpoint the real child before linking or scheduling.
 * A second call reconciles either incomplete post-checkpoint action.
 */
export async function dispatchPending(input: {
  store: FlowStore; port: DispatchPort; taskFlowId: string; now: Date; timeoutMs?: number;
}): Promise<{ status: "dispatched" | "reconciled" | "not_pending"; flow: Flow }> {
  const { store, port, taskFlowId, now } = input;
  const flow = store.latest();
  if (!flow) throw new Error("BELT flow is missing");
  if ((flow.phase !== "awaiting_review" && flow.phase !== "awaiting_fix") || !flow.assignment) {
    return { status: "not_pending", flow };
  }
  const a = flow.assignment;
  const message = boundedBrief(flow);
  let current = flow;
  let status: "dispatched" | "reconciled" = "reconciled";
  if (!a.child) {
    const requested = childSessionKey(a);
    const launched = await port.run({
      agentId: a.role, sessionKey: requested, idempotencyKey: a.dispatchId,
      message, deliver: false,
    });
    if (!launched.runId.trim()) throw new Error("subagent run returned no runId");
    current = recordDispatch(flow, { runId: launched.runId, childSessionKey: launched.sessionKey ?? requested });
    store.append("child_dispatched", current, flow.revision);
    status = "dispatched";
  }
  const child = current.assignment!.child!;
  await port.ensureLinked({ flowId: taskFlowId, runId: child.runId,
    childSessionKey: child.childSessionKey, dispatchId: a.dispatchId, agentId: a.role, message });
  await port.ensureDeadline({
    tag: createDeadlineTag({ flowId: taskFlowId, recordId: a.dispatchId, attempt: a.attempt }),
    at: deadlineAt(now, input.timeoutMs ?? 25 * 60 * 1000),
    flowId: taskFlowId, runId: child.runId, childSessionKey: child.childSessionKey,
  });
  return { status, flow: current };
}
