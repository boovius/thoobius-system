import type { Flow } from "./index.js";
import type { FlowStore } from "./journal.js";

const CONTROLLER_ID = "belt/review-loop";
const ADAPTER_ID = "belt-review-loop";
const ADAPTER_VERSION = 1;

export type ManagedFlow = {
  flowId: string;
  controllerId: string;
  revision: number;
  stateJson: unknown;
};

export type ManagedMutation = { applied: boolean; flow: ManagedFlow };

/** The narrow synchronous surface supplied by OpenClaw managedFlows. */
export interface ManagedFlowsPort {
  get(flowId: string): ManagedFlow | undefined;
  createManaged(input: {
    controllerId: string; goal: string; status: "running"; currentStep: string; stateJson: Record<string, unknown>;
  }): ManagedFlow;
  resume(input: {
    flowId: string; expectedRevision: number; status: "running"; currentStep: string; stateJson: Record<string, unknown>;
  }): ManagedMutation;
  setWaiting(input: {
    flowId: string; expectedRevision: number; currentStep: string; stateJson: Record<string, unknown>;
    waitJson: Record<string, unknown>; blockedSummary?: string;
  }): ManagedMutation;
}

type StoredState = { adapterId: string; adapterVersion: number; flow: Flow; lastEvent: string };

function storedState(flow: Flow, event: string): StoredState {
  return { adapterId: ADAPTER_ID, adapterVersion: ADAPTER_VERSION, flow, lastEvent: event };
}

function readFlow(record: ManagedFlow): Flow {
  if (record.controllerId !== CONTROLLER_ID) throw new Error("TaskFlow belongs to another controller");
  const state = record.stateJson as Partial<StoredState> | null;
  if (!state || state.adapterId !== ADAPTER_ID || state.adapterVersion !== ADAPTER_VERSION || !state.flow) {
    throw new Error("TaskFlow has invalid BELT controller state");
  }
  if (state.flow.revision !== record.revision || typeof state.flow.id !== "string") {
    throw new Error("TaskFlow revision or identity differs from BELT state");
  }
  return state.flow;
}

/**
 * TaskFlow is authoritative. A local journal can mirror these transitions for
 * audit, but must never be used to decide which child to dispatch after restart.
 */
export class TaskFlowStore implements FlowStore {
  constructor(private readonly flows: ManagedFlowsPort, private boundFlowId?: string) {}

  get taskFlowId(): string | undefined { return this.boundFlowId; }

  latest(): Flow | undefined {
    if (!this.boundFlowId) return undefined;
    const record = this.flows.get(this.boundFlowId);
    if (!record) throw new Error("bound TaskFlow is missing");
    return readFlow(record);
  }

  append(event: string, next: Flow, expectedRevision: number | null): void {
    if (!event.trim()) throw new Error("event is required");
    if (next.revision !== (expectedRevision ?? -1) + 1) throw new Error("nonsequential BELT revision");
    if (expectedRevision === null) {
      if (this.boundFlowId) throw new Error("TaskFlow already bound");
      const created = this.flows.createManaged({
        controllerId: CONTROLLER_ID,
        goal: `Review ${next.prUrl} at ${next.headSha}`,
        status: "running",
        currentStep: next.phase,
        stateJson: storedState(next, event),
      });
      if (created.controllerId !== CONTROLLER_ID || created.revision !== next.revision || readFlow(created).id !== next.id) {
        throw new Error("created TaskFlow does not match BELT flow");
      }
      this.boundFlowId = created.flowId;
      return;
    }
    if (!this.boundFlowId) throw new Error("TaskFlow id is required for an update");
    const previous = this.latest();
    if (!previous || previous.revision !== expectedRevision || previous.id !== next.id ||
        previous.prUrl !== next.prUrl || previous.baseRef !== next.baseRef) {
      throw new Error("TaskFlow revision or pinned PR identity conflict");
    }
    const common = {
      flowId: this.boundFlowId, expectedRevision, currentStep: next.phase,
      stateJson: storedState(next, event),
    };
    const mutation = next.phase === "paused" || next.phase === "ready_for_human" ||
      ((next.phase === "awaiting_review" || next.phase === "awaiting_fix") && Boolean(next.assignment?.child))
      ? this.flows.setWaiting({ ...common,
        waitJson: next.phase === "ready_for_human"
          ? { kind: "human_merge_decision" }
          : next.phase === "paused"
            ? { kind: "human_resume" }
            : { kind: "child_completion", runId: next.assignment!.child!.runId,
                childSessionKey: next.assignment!.child!.childSessionKey },
        ...(next.phase === "paused" ? { blockedSummary: next.pauseReason } : {}),
      })
      : this.flows.resume({ ...common, status: "running" });
    if (!mutation.applied) throw new Error("TaskFlow revision conflict");
    const written = readFlow(mutation.flow);
    if (written.revision !== next.revision || written.id !== next.id) {
      throw new Error("TaskFlow returned mismatched BELT state");
    }
  }
}
