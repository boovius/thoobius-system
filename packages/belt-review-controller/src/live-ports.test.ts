import { describe, expect, it } from "vitest";
import { dispatchPending, type DispatchPort, type DispatchRequest } from "./dispatch.js";
import { pause, startFlow, type Flow } from "./index.js";
import { TaskFlowStore, type ManagedFlow, type ManagedFlowsPort } from "./taskflow-store.js";

const head = "a".repeat(40);
const prUrl = "https://github.com/boovius/belt/pull/184";
const start = () => startFlow({ id: "belt-184", prUrl, headSha: head, baseRef: "main", reviewerLogin: "thoobius" });

class FakeFlows implements ManagedFlowsPort {
  record?: ManagedFlow;
  waiting?: Record<string, unknown>;
  createManaged(input: Parameters<ManagedFlowsPort["createManaged"]>[0]): ManagedFlow {
    if (this.record) throw new Error("already created");
    return this.record = { flowId: "taskflow-1", controllerId: input.controllerId, revision: 0, stateJson: input.stateJson };
  }
  get(id: string): ManagedFlow | undefined { return id === this.record?.flowId ? this.record : undefined; }
  resume(input: Parameters<ManagedFlowsPort["resume"]>[0]) { return this.update(input); }
  setWaiting(input: Parameters<ManagedFlowsPort["setWaiting"]>[0]) {
    this.waiting = input.waitJson;
    return this.update(input);
  }
  private update(input: { flowId: string; expectedRevision: number; stateJson: Record<string, unknown> }) {
    if (!this.record || input.flowId !== this.record.flowId || input.expectedRevision !== this.record.revision) {
      return { applied: false, flow: this.record! };
    }
    this.record = { ...this.record, revision: this.record.revision + 1, stateJson: input.stateJson };
    return { applied: true, flow: this.record };
  }
}

class FakeDispatch implements DispatchPort {
  runs: DispatchRequest[] = [];
  links = 0;
  deadlines = 0;
  failLink = false;
  async run(request: DispatchRequest) {
    this.runs.push(request);
    return { runId: `run-${request.idempotencyKey}`, sessionKey: request.sessionKey };
  }
  async ensureLinked() {
    if (this.failLink) throw new Error("link outage");
    this.links++;
  }
  async ensureDeadline() { this.deadlines++; }
}

describe("TaskFlow-backed BELT state", () => {
  it("creates once, checks revisions, and restores exact child identity after a fresh store bind", () => {
    const flows = new FakeFlows();
    const store = new TaskFlowStore(flows);
    const initial = start();
    store.append("started", initial, null);
    expect(store.taskFlowId).toBe("taskflow-1");
    const next: Flow = { ...initial, revision: 1, assignment: { ...initial.assignment!, child: { runId: "r1", childSessionKey: "s1" } } };
    store.append("child_dispatched", next, 0);
    expect(flows.waiting).toEqual({ kind: "child_completion", runId: "r1", childSessionKey: "s1" });
    expect(new TaskFlowStore(flows, "taskflow-1").latest()).toEqual(next);
    expect(() => store.append("duplicate", next, 0)).toThrow(/revision/);
  });

  it("fails closed for another controller or divergent embedded revision", () => {
    const flows = new FakeFlows();
    new TaskFlowStore(flows).append("started", start(), null);
    flows.record!.controllerId = "foreign";
    expect(() => new TaskFlowStore(flows, "taskflow-1").latest()).toThrow(/another controller/);
    flows.record!.controllerId = "belt/review-loop";
    flows.record!.revision++;
    expect(() => new TaskFlowStore(flows, "taskflow-1").latest()).toThrow(/revision/);
  });

  it("parks paused flows and ready-for-human flows without any merge action", () => {
    const flows = new FakeFlows();
    const store = new TaskFlowStore(flows);
    const initial = start(); store.append("started", initial, null);
    const held = pause(initial, "needs human");
    store.append("paused", held, 0);
    expect(flows.waiting).toEqual({ kind: "human_resume" });
    const ready: Flow = { ...held, revision: 2, phase: "ready_for_human", assignment: undefined };
    store.append("review_ready", ready, 1);
    expect(flows.waiting).toEqual({ kind: "human_merge_decision" });
  });
});

describe("crash-reconcilable dispatch", () => {
  it("retries from persisted intent with the same idempotency key, then records and links child", async () => {
    const flows = new FakeFlows(); const store = new TaskFlowStore(flows); store.append("started", start(), null);
    const port = new FakeDispatch();
    port.failLink = true;
    await expect(dispatchPending({ store, port, taskFlowId: "taskflow-1", now: new Date("2026-12-09T20:00:00Z") })).rejects.toThrow(/link outage/);
    const persisted = new TaskFlowStore(flows, "taskflow-1");
    expect(persisted.latest()?.assignment?.child?.runId).toContain("run-belt-review");
    port.failLink = false;
    const result = await dispatchPending({ store: persisted, port, taskFlowId: "taskflow-1", now: new Date("2026-12-09T20:01:00Z") });
    expect(result.status).toBe("reconciled");
    expect(port.runs).toHaveLength(1);
    expect(port.links).toBe(1);
    expect(port.deadlines).toBe(1);
    expect(port.runs[0].agentId).toBe("kaylee");
    expect(port.runs[0].deliver).toBe(false);
    expect(port.runs[0].message).toContain("exact head " + head);
  });

  it("never dispatches a paused or human-ready flow", async () => {
    const flows = new FakeFlows(); const store = new TaskFlowStore(flows);
    const initial = start(); store.append("started", initial, null);
    store.append("paused", pause(initial, "hold"), 0);
    const port = new FakeDispatch();
    const result = await dispatchPending({ store, port, taskFlowId: "taskflow-1", now: new Date() });
    expect(result.status).toBe("not_pending");
    expect(port.runs).toHaveLength(0);
  });
});
