# BELT review-loop controller (prototype)

This is the deterministic BELT adapter for the existing `@thoobius/workflow-controller-core`. It is **not installed or running**. It cannot merge PRs, publish comments, or dispatch agents on its own.

## Current slice

- `startFlow` fixes the PR and head SHA, and creates a stable Kaylee dispatch identity.
- `acceptReview` requires a matching dispatch identity, the exact current PR head, and evidence that the posted review is attached to that commit. A merge-ready verdict additionally requires verified checks and mergeability. A blocker verdict requires concrete linked findings and creates a Tank assignment.
- `acceptFix` requires Tank's base SHA and the newly pushed remote PR head, then schedules a fresh Kaylee review.
- Ambiguity, stale evidence, mismatched identities, or the fix-round limit pause the flow. There is no automatic merge transition.
- `FlowJournal` saves append-only JSONL checkpoints, fsyncs writes, and uses a per-flow exclusive writer lock. A crash-stale lock must be inspected and resolved manually; it is deliberately not stolen automatically.
- `readPrEvidence` independently reads the PR head, mergeability, and posted review commit through the read-only `gh api` boundary. Its result deliberately leaves `requiredChecksPassed` unset until a project-specific check gate supplies it.
- `allowedRecovery` is the policy gate for a future small-model suggestion. The model may propose only a named recovery; the controller accepts it only for the corresponding failure class and retry budget.

## Live integration boundary

A separate, least-privileged `github-controller` deployment must supply:

1. A project-specific required-check gate, including local test receipts when GitHub has no test workflow. The GitHub read port for head, posted review commit, and mergeability is implemented; model or worker claims must not populate `PrEvidence` directly.
2. An OpenClaw child-task port that dispatches Kaylee/Tank with the persisted `dispatchId`, exact SHA, bounded brief, and output schema. Completion must be correlated with the persisted child run/session identity. Before dispatch, record intent; after dispatch, record the run ID and deadline. Reconcile a crash between those writes via idempotent lookup, not an unconditional re-dispatch.
3. Event-driven child completion and a one-shot watchdog for missed completions/timeouts. Each transition is journaled before the next external action. Agent persona startup/context and memory write-back belong in the bounded briefs.
4. A BELT Notion projection port for the canonical subagent monitor and work log. If Notion is unavailable, retain the durable local event and mark projection pending; never claim Notion was updated until read-back succeeds.
5. Optional low-cost model port for brief/status drafting and error classification. Pass redacted state and an enumerated action menu; validate its proposal with `allowedRecovery`. No arbitrary tools, shell, GitHub writes, retry-budget changes, or merge capability.

Before live use, replay PR #176 as a fixture and test stale head, duplicate completion, invalid review URL, timeout, missing push, ambiguous verdict, Notion outage, and crash recovery. Pilot on one new PR with Josh supervising. Do not run this prototype against #176: that PR is already merge-ready at `9b0e6f4152761446dac0ce653494db8d35c64f3d`.

## Local checks

```sh
npm install --ignore-scripts
npm run build
npm test
```
