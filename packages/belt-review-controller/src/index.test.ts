import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, appendFileSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  acceptFix, acceptReview, allowedRecovery, pause, recordDispatch, resume, retriesRemaining, reviewMarker, startFlow,
  type Flow, type PrEvidence, type Verdict,
} from "./index.js";
import { FlowJournal } from "./journal.js";

const sha1 = "a".repeat(40);
const sha2 = "b".repeat(40);
const sha3 = "c".repeat(40);
const prUrl = "https://github.com/boovius/belt/pull/176";
const finding = { id: "r1", summary: "Gap-fill target missing", url: `${prUrl}#discussion_r11` };
const kayleeChild = { runId: "run-k1", childSessionKey: "agent:kaylee:subagent:1" };
const tankChild = { runId: "run-t1", childSessionKey: "agent:tank:subagent:1" };

const start = (extra: Partial<Parameters<typeof startFlow>[0]> = {}) =>
  recordDispatch(startFlow({ id: "belt-176", prUrl, headSha: sha1, baseRef: "main", reviewerLogin: "thoobius", ...extra }), kayleeChild);

function evidence(flow: Flow, verdict: Verdict, over: Partial<PrEvidence> = {}, reviewId = 1): PrEvidence {
  return {
    headSha: flow.headSha, open: true, baseRef: "main", mergeable: true, requiredChecksPassed: true,
    review: {
      id: reviewId, state: "COMMENTED", login: "thoobius", commitSha: flow.headSha,
      body: `x\n${reviewMarker(flow.assignment!.dispatchId, flow.headSha, verdict)}`, commentIds: [11],
    },
    ...over,
  };
}
function blockers(flow: Flow, over: Record<string, unknown> = {}) {
  return {
    dispatchId: flow.assignment!.dispatchId, reviewedSha: flow.headSha, verdict: "blockers" as const,
    reviewUrl: `${prUrl}#pullrequestreview-1`, findings: [finding], ...over,
  };
}
function mergeReady(flow: Flow, over: Record<string, unknown> = {}) {
  return blockers(flow, { verdict: "merge_ready", findings: [], ...over });
}
const reviewed = (flow: Flow) => acceptReview(flow, kayleeChild, blockers(flow), evidence(flow, "blockers"));

function toFixing() {
  const t = reviewed(start());
  return recordDispatch(t.flow, tankChild);
}
function toReReview() {
  const fixing = toFixing();
  const flow = recordDispatch(
    acceptFix(fixing, tankChild, { dispatchId: fixing.assignment!.dispatchId, baseSha: sha1, pushedSha: sha2 },
      { headSha: sha2, open: true, baseRef: "main", mergeable: true, compare: { baseSha: sha1, headSha: sha2, status: "ahead" } }).flow,
    { runId: "run-k2", childSessionKey: "agent:kaylee:subagent:2" },
  );
  return flow;
}

describe("happy path", () => {
  it("moves from exact-head review through verified fix to fresh review and human-ready", () => {
    const flow = start();
    const t1 = reviewed(flow);
    expect(t1.applied).toBe(true);
    expect(t1.flow.phase).toBe("awaiting_fix");
    expect(t1.flow.assignment?.findings).toEqual([finding]);
    const fixing = recordDispatch(t1.flow, tankChild);
    const t2 = acceptFix(fixing, tankChild, { dispatchId: fixing.assignment!.dispatchId, baseSha: sha1, pushedSha: sha2 },
      { headSha: sha2, open: true, baseRef: "main", mergeable: true, compare: { baseSha: sha1, headSha: sha2, status: "ahead" } });
    expect(t2.flow).toMatchObject({ phase: "awaiting_review", headSha: sha2, fixRounds: 1 });
    expect(t2.flow.assignment?.dispatchId).not.toBe(flow.assignment?.dispatchId);
    const k2 = { runId: "run-k2", childSessionKey: "s2" };
    const re = recordDispatch(t2.flow, k2);
    const ready = acceptReview(re, k2, mergeReady(re, { reviewUrl: `${prUrl}#pullrequestreview-2` }), evidence(re, "merge_ready", {}, 2));
    expect(ready.flow.phase).toBe("ready_for_human");
    expect(ready.flow.assignment).toBeUndefined();
  });
});

describe("child correlation", () => {
  it("drops a stale/duplicate/unknown completion without mutating the live flow", () => {
    const reReview = toReReview();
    // round-1 Kaylee completion arrives after the fix was accepted
    const late = acceptReview(reReview, kayleeChild, blockers(reReview), evidence(reReview, "blockers"));
    expect(late.applied).toBe(false);
    expect(late.flow).toBe(reReview);
    expect(reReview.phase).toBe("awaiting_review");
    // correct dispatch id echoed by a different child still does not match
    const impostor = acceptReview(reReview, { runId: "other", childSessionKey: "x" }, mergeReady(reReview), evidence(reReview, "merge_ready"));
    expect(impostor.applied).toBe(false);
  });

  it("ignores completions before a child is recorded", () => {
    const flow = startFlow({ id: "f", prUrl, headSha: sha1, baseRef: "main", reviewerLogin: "thoobius" });
    expect(acceptReview(flow, kayleeChild, blockers(flow), evidence(flow, "blockers")).applied).toBe(false);
  });

  it("pauses only for the matching child's invalid output, and a repeat is then a no-op", () => {
    const flow = start();
    const bad = acceptReview(flow, kayleeChild, blockers(flow, { dispatchId: "belt-review:forged" }), evidence(flow, "blockers"));
    expect(bad.flow.phase).toBe("paused");
    expect(bad.flow.assignment?.child).toEqual(kayleeChild);
    expect(acceptReview(bad.flow, kayleeChild, blockers(flow), evidence(flow, "blockers")).applied).toBe(false);
  });

  it("rejects a Tank completion posing as Kaylee", () => {
    const flow = start();
    expect(acceptFix(flow, kayleeChild, { dispatchId: flow.assignment!.dispatchId, baseSha: sha1, pushedSha: sha2 }, evidence(flow, "blockers")).applied).toBe(false);
  });
});

describe("posted review verification", () => {
  it("fails closed without a configured reviewer login", () => {
    expect(() => startFlow({ id: "f", prUrl, headSha: sha1, baseRef: "main", reviewerLogin: "" })).toThrow(/reviewer login/);
    const missing = { id: "f", prUrl, headSha: sha1, baseRef: "main" } as Parameters<typeof startFlow>[0];
    expect(() => startFlow(missing)).toThrow(/reviewer login/);
    const legacy = { ...start(), reviewerLogin: undefined } as unknown as Flow;
    expect(acceptReview(legacy, kayleeChild, blockers(legacy), evidence(legacy, "blockers")).flow.phase).toBe("paused");
  });
  const pausedFor = (flow: Flow, over: Partial<PrEvidence>, result = blockers(flow), posted: Verdict = result.verdict as Verdict) => {
    const t = acceptReview(flow, kayleeChild, result, { ...evidence(flow, posted), ...over });
    expect(t.flow.phase).toBe("paused");
    return t.reason;
  };

  it("requires the evidence review to be the reported review URL", () => {
    const flow = start();
    expect(pausedFor(flow, { review: undefined })).toMatch(/not bound/);
    expect(pausedFor(flow, evidence(flow, "blockers", {}, 9))).toMatch(/not bound/);
    expect(pausedFor(flow, {}, blockers(flow, { reviewUrl: "x" }))).toMatch(/not bound/);
  });

  it("rejects pending/dismissed reviews and wrong authors", () => {
    const flow = start({ reviewerLogin: "thoobius" });
    const ok = evidence(flow, "blockers");
    for (const state of ["PENDING", "DISMISSED"]) {
      expect(pausedFor(flow, { review: { ...ok.review!, state } })).toMatch(/not submitted/);
    }
    expect(pausedFor(flow, { review: { ...ok.review!, login: "mallory" } })).toMatch(/author/);
  });

  it("requires a marker matching dispatch, head and verdict", () => {
    const flow = start();
    const ok = evidence(flow, "blockers").review!;
    expect(pausedFor(flow, { review: { ...ok, body: "no marker" } })).toMatch(/marker/);
    expect(pausedFor(flow, { review: { ...ok, body: reviewMarker("belt-review:other", sha1, "blockers") } })).toMatch(/marker/);
    expect(pausedFor(flow, { review: { ...ok, body: reviewMarker(flow.assignment!.dispatchId, sha2, "blockers") } })).toMatch(/marker/);
    expect(pausedFor(flow, { review: { ...ok, body: ok.body + ok.body } })).toMatch(/marker/);
    // worker claims merge_ready but the posted review says blockers
    expect(pausedFor(flow, {}, mergeReady(flow), "blockers")).toMatch(/verdict differs/);
  });

  it("requires review at the exact head", () => {
    const flow = start();
    const ok = evidence(flow, "blockers").review!;
    expect(pausedFor(flow, { review: { ...ok, commitSha: sha2 } })).toMatch(/exact head/);
    expect(pausedFor(flow, { headSha: sha2 })).toMatch(/stale/);
  });

  it("will not reach ready_for_human on a closed/merged PR or retargeted base", () => {
    const flow = start();
    expect(pausedFor(flow, { open: false }, mergeReady(flow))).toMatch(/no longer open/);
    expect(pausedFor(flow, { baseRef: "release" }, mergeReady(flow))).toMatch(/base/);
  });

  it("requires checks, and treats mergeable=null as a refresh, not a terminal pause", () => {
    const flow = start();
    expect(pausedFor(flow, { requiredChecksPassed: undefined }, mergeReady(flow))).toMatch(/checks/);
    expect(pausedFor(flow, { mergeable: false }, mergeReady(flow))).toMatch(/checks/);
    const pending = acceptReview(flow, kayleeChild, mergeReady(flow), evidence(flow, "merge_ready", { mergeable: null }));
    expect(pending.applied).toBe(false);
    expect(pending.flow).toBe(flow);
    const retried = acceptReview(flow, kayleeChild, mergeReady(flow), evidence(flow, "merge_ready"));
    expect(retried.flow.phase).toBe("ready_for_human");
  });

  it("pauses on empty/ambiguous blockers and caps fix rounds", () => {
    const flow = start();
    expect(pausedFor(flow, {}, blockers(flow, { findings: [] }))).toMatch(/findings/);
    expect(pausedFor(flow, {}, blockers(flow, { verdict: "unclear" }))).toBeDefined();
    const capped = start({ maxFixRounds: 0 });
    expect(pausedFor(capped, {})).toBe("fix-round limit reached");
  });
});

describe("finding URLs", () => {
  const check = (findings: unknown[]) => {
    const flow = start();
    return acceptReview(flow, kayleeChild, blockers(flow, { findings }), evidence(flow, "blockers"));
  };
  it.each([
    ["foreign host", "https://evil.example/"],
    ["other PR", "https://github.com/boovius/belt/pull/177#discussion_r11"],
    ["same PR, comment not in review", `${prUrl}#discussion_r99`],
    ["review anchor, not a comment", `${prUrl}#pullrequestreview-1`],
    ["suffix smuggling", `${prUrl}#discussion_r11/../x`],
  ])("rejects %s", (_n, url) => {
    expect(check([{ ...finding, url }]).flow.phase).toBe("paused");
  });
  it("rejects duplicate finding URLs and accepts review-owned ones", () => {
    expect(check([finding, { ...finding, id: "r2" }]).flow.phase).toBe("paused");
    expect(check([finding]).flow.phase).toBe("awaiting_fix");
  });
});

describe("fix acceptance", () => {
  const fixOf = (flow: Flow, pushed: string, over: Partial<PrEvidence> = {}) =>
    acceptFix(flow, tankChild, { dispatchId: flow.assignment!.dispatchId, baseSha: sha1, pushedSha: pushed },
      { headSha: pushed, open: true, baseRef: "main", mergeable: true, compare: { baseSha: sha1, headSha: pushed, status: "ahead" }, ...over });

  it("rejects rewritten/unrelated history and missing ancestry evidence", () => {
    const fixing = toFixing();
    for (const status of ["diverged", "behind", "identical"]) {
      expect(fixOf(fixing, sha3, { compare: { baseSha: sha1, headSha: sha3, status } }).flow.phase).toBe("paused");
    }
    expect(fixOf(fixing, sha3, { compare: undefined }).flow.phase).toBe("paused");
    expect(fixOf(fixing, sha3, { compare: { baseSha: sha2, headSha: sha3, status: "ahead" } }).flow.phase).toBe("paused");
  });
  it("rejects closed PR, changed base, and unpushed fix", () => {
    const fixing = toFixing();
    expect(fixOf(fixing, sha2, { open: false }).flow.phase).toBe("paused");
    expect(fixOf(fixing, sha2, { baseRef: "x" }).flow.phase).toBe("paused");
    expect(fixOf(fixing, sha2, { headSha: sha1 }).flow.phase).toBe("paused");
  });
});

describe("attempt uniqueness, pause and resume", () => {
  it("gives each retry of the same step a new dispatch id within the budget", () => {
    let flow = start({ maxStepAttempts: 2 });
    const first = flow.assignment!.dispatchId;
    flow = pause(flow, "timeout");
    const r = resume(flow, { action: "redispatch", reason: "timed out", evidence: { headSha: sha1, open: true, baseRef: "main", mergeable: true } });
    expect(r.applied).toBe(true);
    expect(r.flow.assignment!.dispatchId).not.toBe(first);
    expect(r.flow.assignment!.attempt).toBe(2);
    expect(r.flow.assignment!.child).toBeUndefined();
    expect(retriesRemaining(r.flow)).toBe(0);
    expect(allowedRecovery("transient_dispatch", "retry_same_step", retriesRemaining(r.flow))).toBe(false);
    const again = resume(pause(r.flow, "timeout"), { action: "redispatch", reason: "x", evidence: { headSha: sha1, open: true, baseRef: "main", mergeable: true } });
    expect(again.applied).toBe(false);
    expect(again.reason).toMatch(/budget/);
  });

  it("retry attempts are separate from fixRounds", () => {
    const reReview = toReReview();
    expect(reReview.assignment!.attempt).toBe(1);
    expect(reReview.fixRounds).toBe(1);
  });

  it("pause preserves the outstanding child; reattach restores it", () => {
    const flow = start();
    const paused = pause(flow, "operator hold");
    expect(paused.assignment).toEqual(flow.assignment);
    expect(paused.resumePhase).toBe("awaiting_review");
    const r = resume(paused, { action: "reattach", reason: "still running", evidence: { headSha: sha1, open: true, baseRef: "main", mergeable: true } });
    expect(r.flow).toMatchObject({ phase: "awaiting_review", pauseReason: undefined, resumePhase: undefined });
    expect(r.flow.assignment).toEqual(flow.assignment);
    // the original child's completion is accepted after resume
    expect(acceptReview(r.flow, kayleeChild, blockers(r.flow), evidence(r.flow, "blockers")).flow.phase).toBe("awaiting_fix");
  });

  it("does not reattach a child whose completion was already consumed", () => {
    const flow = start();
    const bad = acceptReview(flow, kayleeChild, blockers(flow, { findings: [] }), evidence(flow, "blockers")).flow;
    const r = resume(bad, { action: "reattach", reason: "x", evidence: { headSha: sha1, open: true, baseRef: "main", mergeable: true } });
    expect(r.applied).toBe(false);
  });

  it("records a matching completion received during pause, so reattach cannot wait forever", () => {
    const flow = pause(start(), "operator hold");
    expect(acceptReview(flow, { runId: "other", childSessionKey: "other" }, blockers(flow), evidence(flow, "blockers")).applied).toBe(false);
    const done = acceptReview(flow, kayleeChild, blockers(flow), evidence(flow, "blockers"));
    expect(done.applied).toBe(true);
    expect(done.flow).toMatchObject({ phase: "paused", assignment: { completed: true } });
    expect(resume(done.flow, { action: "reattach", reason: "x", evidence: evidence(done.flow, "blockers") }).applied).toBe(false);
    expect(acceptReview(done.flow, kayleeChild, blockers(flow), evidence(flow, "blockers")).applied).toBe(false);
    const fixing = pause(toFixing(), "operator hold");
    const fixed = acceptFix(fixing, tankChild,
      { dispatchId: fixing.assignment!.dispatchId, baseSha: sha1, pushedSha: sha2 },
      { headSha: sha2, open: true, baseRef: "main", mergeable: true });
    expect(fixed.flow.assignment?.completed).toBe(true);
  });

  it("refuses to resume a closed PR, and a moved head without ancestry", () => {
    const paused = pause(start(), "hold");
    expect(resume(paused, { action: "reattach", reason: "x", evidence: { headSha: sha1, open: false, baseRef: "main", mergeable: true } }).applied).toBe(false);
    expect(resume(paused, { action: "reattach", reason: "x", evidence: { headSha: sha3, open: true, baseRef: "main", mergeable: true } }).applied).toBe(false);
    const reattach = resume(paused, {
      action: "reattach", reason: "x",
      evidence: { headSha: sha3, open: true, baseRef: "main", mergeable: true, compare: { baseSha: sha1, headSha: sha3, status: "ahead" } },
    });
    expect(reattach.applied).toBe(false);
    const ok = resume(paused, {
      action: "redispatch", reason: "x",
      evidence: { headSha: sha3, open: true, baseRef: "main", mergeable: true, compare: { baseSha: sha1, headSha: sha3, status: "ahead" } },
    });
    expect(ok.flow).toMatchObject({ phase: "awaiting_review", headSha: sha3 });
    expect(ok.flow.assignment).toMatchObject({ role: "kaylee", headSha: sha3, attempt: 1 });
  });

  it("counts a moved fix head as a fix round and enforces the round limit", () => {
    const fixing = pause(toFixing(), "bad Tank result");
    const moved = { headSha: sha2, open: true, baseRef: "main", mergeable: true,
      compare: { baseSha: sha1, headSha: sha2, status: "ahead" } };
    const resumed = resume(fixing, { action: "redispatch", reason: "inspect push", evidence: moved });
    expect(resumed.flow).toMatchObject({ phase: "awaiting_review", headSha: sha2, fixRounds: 1 });
    const capped = { ...fixing, maxFixRounds: 0 };
    expect(resume(capped, { action: "redispatch", reason: "inspect push", evidence: moved }).applied).toBe(false);
  });

  it("only permits bounded model-suggested recovery", () => {
    expect(allowedRecovery("transient_dispatch", "retry_same_step", 1)).toBe(true);
    expect(allowedRecovery("transient_dispatch", "retry_same_step", 0)).toBe(false);
    expect(allowedRecovery("head_changed", "use_log_fallback", 1)).toBe(false);
    expect(allowedRecovery("notion_unavailable", "use_log_fallback", 0)).toBe(true);
    expect(allowedRecovery("unknown", "pause_for_human", 0)).toBe(true);
  });
});

describe("journal", () => {
  const withDir = (fn: (path: string, dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "belt-review-"));
    try { fn(join(dir, "events.jsonl"), dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  it("persists checkpoints with revision checks", () => withDir((path) => {
    const journal = new FlowJournal(path);
    const flow = startFlow({ id: "belt-176", prUrl, headSha: sha1, baseRef: "main", reviewerLogin: "thoobius" });
    journal.append("started", flow, null);
    const dispatched = recordDispatch(flow, kayleeChild);
    journal.append("dispatched", dispatched, flow.revision);
    const next = reviewed(dispatched).flow;
    journal.append("review_verified", next, dispatched.revision);
    expect(journal.latest()).toEqual(next);
    expect(() => journal.append("duplicate", next, dispatched.revision)).toThrow("revision conflict");
  }));

  it("recovers from a torn trailing line: reads last valid entry, repairs on append, keeps the fragment", () => withDir((path) => {
    const journal = new FlowJournal(path);
    const flow = startFlow({ id: "belt-176", prUrl, headSha: sha1, baseRef: "main", reviewerLogin: "thoobius" });
    journal.append("started", flow, null);
    const full = readFileSync(path, "utf8");
    appendFileSync(path, full.slice(0, 40)); // partial second entry, no newline
    expect(journal.latest()).toEqual(flow);
    const next = pause(flow, "x");
    journal.append("paused", next, flow.revision);
    expect(journal.latest()).toEqual(next);
    expect(readFileSync(`${path}.quarantine`, "utf8")).toContain(JSON.stringify(full.slice(0, 40)).slice(1, 20));
    expect(readFileSync(`${path}.recovery.log`, "utf8")).toMatch(/quarantined 40 torn tail bytes/);
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
  }));

  it("repairs a complete final entry that lost its newline without quarantining it", () => withDir((path) => {
    const journal = new FlowJournal(path);
    const flow = startFlow({ id: "belt-176", prUrl, headSha: sha1, baseRef: "main", reviewerLogin: "thoobius" });
    journal.append("started", flow, null);
    writeFileSync(path, readFileSync(path, "utf8").trimEnd());
    const next = pause(flow, "x");
    journal.append("paused", next, flow.revision);
    expect(existsSync(`${path}.quarantine`)).toBe(false);
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
  }));

  it("fails closed on corruption before the final line", () => withDir((path) => {
    const journal = new FlowJournal(path);
    const flow = startFlow({ id: "belt-176", prUrl, headSha: sha1, baseRef: "main", reviewerLogin: "thoobius" });
    journal.append("started", flow, null);
    const good = readFileSync(path, "utf8");
    writeFileSync(path, `{"bad\n${good}`);
    expect(() => journal.latest()).toThrow(/corrupted/);
    expect(() => journal.append("x", pause(flow, "x"), flow.revision)).toThrow(/corrupted/);
  }));
});
