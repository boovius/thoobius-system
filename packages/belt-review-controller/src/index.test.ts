import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acceptFix, acceptReview, allowedRecovery, startFlow } from "./index.js";
import { FlowJournal } from "./journal.js";

const sha1 = "a".repeat(40);
const sha2 = "b".repeat(40);
const prUrl = "https://github.com/boovius/belt/pull/176";
const finding = { id: "r1", summary: "Gap-fill target missing", url: `${prUrl}#discussion_r1` };

function firstReview() {
  const flow = startFlow({ id: "belt-176", prUrl, headSha: sha1 });
  return { flow, result: { dispatchId: flow.assignment!.dispatchId, reviewedSha: sha1, verdict: "blockers" as const, reviewUrl: `${prUrl}#pullrequestreview-1`, findings: [finding] } };
}

describe("BELT review loop", () => {
  it("moves from exact-head review through verified fix to fresh review and human-ready", () => {
    const { flow, result } = firstReview();
    const fixing = acceptReview(flow, result, { headSha: sha1, reviewCommitSha: sha1 });
    expect(fixing.phase).toBe("awaiting_fix");
    expect(fixing.assignment?.findings).toEqual([finding]);
    const reviewing = acceptFix(fixing, { dispatchId: fixing.assignment!.dispatchId, baseSha: sha1, pushedSha: sha2 }, { headSha: sha2 });
    expect(reviewing).toMatchObject({ phase: "awaiting_review", headSha: sha2, fixRounds: 1 });
    expect(reviewing.assignment?.dispatchId).not.toBe(flow.assignment?.dispatchId);
    const ready = acceptReview(reviewing, { dispatchId: reviewing.assignment!.dispatchId, reviewedSha: sha2, verdict: "merge_ready", reviewUrl: `${prUrl}#pullrequestreview-2`, findings: [] }, { headSha: sha2, reviewCommitSha: sha2, requiredChecksPassed: true, mergeable: true });
    expect(ready.phase).toBe("ready_for_human");
    expect(ready.assignment).toBeUndefined();
  });

  it("pauses on stale review, unverified push, or absent checks", () => {
    const { flow, result } = firstReview();
    expect(acceptReview(flow, result, { headSha: sha2, reviewCommitSha: sha1 }).phase).toBe("paused");
    const fixing = acceptReview(flow, result, { headSha: sha1, reviewCommitSha: sha1 });
    expect(acceptFix(fixing, { dispatchId: fixing.assignment!.dispatchId, baseSha: sha1, pushedSha: sha2 }, { headSha: sha1 }).phase).toBe("paused");
    expect(acceptReview(flow, { ...result, verdict: "merge_ready", findings: [] }, { headSha: sha1, reviewCommitSha: sha1 }).phase).toBe("paused");
  });

  it("rejects empty blockers and caps fix rounds", () => {
    const { flow, result } = firstReview();
    expect(acceptReview(flow, { ...result, findings: [] }, { headSha: sha1, reviewCommitSha: sha1 }).phase).toBe("paused");
    const capped = startFlow({ id: "belt-176", prUrl, headSha: sha1, maxFixRounds: 0 });
    expect(acceptReview(capped, { ...result, dispatchId: capped.assignment!.dispatchId }, { headSha: sha1, reviewCommitSha: sha1 }).pauseReason).toBe("fix-round limit reached");
  });

  it("only permits bounded model-suggested recovery", () => {
    expect(allowedRecovery("transient_dispatch", "retry_same_step", 1)).toBe(true);
    expect(allowedRecovery("transient_dispatch", "retry_same_step", 0)).toBe(false);
    expect(allowedRecovery("head_changed", "use_log_fallback", 1)).toBe(false);
    expect(allowedRecovery("notion_unavailable", "use_log_fallback", 0)).toBe(true);
    expect(allowedRecovery("unknown", "pause_for_human", 0)).toBe(true);
  });

  it("persists checkpoints with revision checks", () => {
    const dir = mkdtempSync(join(tmpdir(), "belt-review-"));
    try {
      const journal = new FlowJournal(join(dir, "events.jsonl"));
      const { flow, result } = firstReview();
      journal.append("started", flow, null);
      const next = acceptReview(flow, result, { headSha: sha1, reviewCommitSha: sha1 });
      journal.append("review_verified", next, 0);
      expect(journal.latest()).toEqual(next);
      expect(() => journal.append("duplicate", next, 0)).toThrow("revision conflict");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
