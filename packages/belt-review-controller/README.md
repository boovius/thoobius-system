# BELT review-loop controller (prototype)

This is the deterministic BELT adapter for the existing `@thoobius/workflow-controller-core`. It is **not installed or running**. It cannot merge PRs, publish comments, or dispatch agents on its own.

## Current slice

- `startFlow` pins the PR, head SHA and base branch and creates the first Kaylee assignment. `recordDispatch` stores the real OpenClaw child identity (`runId`, `childSessionKey`) after spawn. A flow that already exists is resumed from its store, never re-`startFlow`ed.
- **Child correlation.** `acceptReview`/`acceptFix` take the completion event and match it with core's `completionMatchesChild`. A completion from any other child, a stale or duplicate one, or one received before a child is recorded returns `{ applied: false }` with the same flow object. A matching one that arrives while paused marks that child completed, so a later reattach cannot wait forever. Only the matching child's invalid output pauses. The worker-echoed `dispatchId` is checked as a consistency field, not as identity.
- **Posted-review proof.** `readPrEvidence` reads the review named by `result.reviewUrl` and returns its id, state, author, commit, body and inline comment ids. `acceptReview` requires: id equals the reported URL; state in `COMMENTED|CHANGES_REQUESTED|APPROVED` (not `PENDING`/`DISMISSED`); author equals the flow's required `reviewerLogin`; commit equals the exact head; and exactly one body marker `<!-- belt-review dispatch=<id> head=<sha> verdict=<verdict> -->` (`reviewMarker`) matching the assignment's dispatch id, the head and the reported verdict. Kaylee, Tank and the controller share one GitHub account, so the marker, not the author, identifies the review. The verdict is therefore read back from GitHub, not worker-claimed.
- **PR lifecycle.** Evidence includes open/merged state and base ref. A closed, merged, or retargeted PR pauses the flow. `mergeable === null` (GitHub still computing) is a non-mutating retry (`applied: false`) rather than a terminal pause. `requiredChecksPassed` stays unset until a project-specific gate supplies it.
- **Fix ancestry.** `acceptFix` requires `compare/{reviewedSha}...{pushedSha}` to report `ahead`. A force-push or unrelated history pauses the flow rather than producing a fictional `old..new` delta.
- **Finding links.** Every finding URL must be exactly `<prUrl>#discussion_r<id>` where `<id>` is among the inline comments of the verified review; duplicates are rejected.
- **Retries.** Dispatch ids use a per-step (`role:head`) attempt counter, bounded by `maxStepAttempts` and separate from `fixRounds`. `retriesRemaining` feeds `allowedRecovery`.
- **Pause / resume.** `pause` keeps the assignment and child identity (and `resumePhase`). `resume` re-checks evidence, then either `reattach`es a still-outstanding child, or `redispatch`es with a bumped attempt (a new dispatch id). If the head moved, `reattach` is refused; explicit `redispatch` can start a fresh Kaylee review only with verified ancestry. A moved head after a Tank assignment consumes a fix round. A consumed child cannot be reattached.
- **Journal.** `FlowJournal` fsyncs each entry (and the directory on creation) under an exclusive writer lock. A torn final line is tolerated: reads fall back to the last valid entry and the next append quarantines the fragment to `<journal>.quarantine` and logs to `<journal>.recovery.log`. Corruption anywhere before the final line fails closed. A crash-stale lock must be inspected manually; it is not stolen.
- Ambiguity, stale evidence, mismatched identities, or the fix-round limit pause the flow. There is no merge transition.
- `allowedRecovery` is the policy gate for a future small-model suggestion.

## State ownership: TaskFlow vs local journal

Decision: **OpenClaw TaskFlow is the authoritative state in any live deployment**, as it is for NTC (`kranz-coordinator`). Its revision-checked updates, child-completion wakes and session-turn watchdogs key off that flow, and a private JSONL file cannot receive them. `Flow.revision` maps one-to-one onto TaskFlow `expectedRevision`, and persistence goes through the `FlowStore` interface in `journal.ts`, so the live adapter is a `FlowStore` over TaskFlow with no change to the transitions. `TaskFlowStore` now supplies that adapter: it binds a generated TaskFlow id, rejects a foreign controller or divergent revision, and parks child waits, pauses, and human-ready decisions without a merge transition. The live plugin must bind it to a stable controller session's `managedFlows` port.

`FlowJournal` is the local prototype store and, after TaskFlow lands, an audit log. It is not a second source of truth: when both exist, TaskFlow wins and a journal entry without a matching TaskFlow revision is treated as projection-pending. The package still has **no installed OpenClaw plugin**. `dispatchPending` is an idempotent dispatch/reconciliation step over a narrow `DispatchPort`: it calls the same idempotency key on retry, persists the real child identity before link/deadline side effects, and can retry those side effects after a crash. A live port must implement `ensureLinked` and `ensureDeadline` idempotently, and prove that the Gateway's `subagent.run` preserves idempotency across a restart. Local journal permissions, backup and stale-lock handling remain the operator's responsibility.

## Live integration boundary

A separate, least-privileged `github-controller` deployment must supply:

1. A project-specific required-check gate, including local test receipts when GitHub has no test workflow. The GitHub read port for PR state, base, head, posted review, finding comments and ancestry is implemented; model or worker claims must not populate `PrEvidence` directly. Kaylee's review template must emit the `reviewMarker` line. The `gh` token can write, so least privilege depends on the deployment.
2. An installed OpenClaw plugin must bind `TaskFlowStore` and `dispatchPending` to `managedFlows`, `subagent.run`, `runTask` and tagged `session.workflow` deadlines. The runner must preserve `idempotencyKey=dispatchId` across a restart. Completion must be correlated with the persisted child run/session identity. The assignment itself is the durable dispatch intent; after the run, the real run/session identity is checkpointed before linking and deadline scheduling. On restart, rerun the same dispatch key, never create an unconditional second child.
3. Event-driven child completion and a one-shot watchdog for missed completions/timeouts. The current `DispatchPort` reserves the deadline call but **does not** install a completion listener or a scheduler implementation. Each transition must be TaskFlow-checkpointed before the next external action. `boundedBrief` includes persona startup and memory write-back instructions.
4. A BELT Notion projection port for the canonical subagent monitor and work log. If Notion is unavailable, retain the durable local event and mark projection pending; never claim Notion was updated until read-back succeeds.
5. Optional low-cost model port for brief/status drafting and error classification. Pass redacted state and an enumerated action menu; validate its proposal with `allowedRecovery`. No arbitrary tools, shell, GitHub writes, retry-budget changes, or merge capability.

Replay tests now cover stale and duplicate completion, impostor child, unbound/pending/foreign reviews, missing marker, closed PR, retargeted base, rewritten history, foreign finding URLs, retry budgets, resume, torn-journal recovery, TaskFlow CAS/ownership, and post-checkpoint dispatch reconciliation. Still needed before live use: a recorded PR #176 transcript fixture; an actual plugin with Gateway restart/idempotency proof, timeout/watchdog and completion delivery tests; the required-check gate; Notion projection/outage tests; and a supervised pilot. Do not run this prototype against #176: that PR is already merge-ready at `9b0e6f4152761446dac0ce653494db8d35c64f3d`.

## Local checks

```sh
npm install --ignore-scripts
npm run build
npm test
```
