import { execFileSync } from "node:child_process";
import { parsePrUrl, type PrEvidence } from "./index.js";

export type GithubReader = (path: string) => unknown;

/** Read-only gh CLI boundary. Never interpolates a worker/model string into a shell. */
export function ghReader(path: string): unknown {
  return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", timeout: 15_000 }));
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid GitHub response");
  return value as Record<string, unknown>;
}

/** Verify GitHub facts independently of the worker report. Checks are supplied by a separate gate. */
export function readPrEvidence(prUrl: string, reviewUrl: string | undefined, read: GithubReader = ghReader): PrEvidence {
  const { owner, repo, number } = parsePrUrl(prUrl);
  const root = `repos/${owner}/${repo}/pulls/${number}`;
  const pr = object(read(root));
  const head = object(pr.head);
  if (typeof head.sha !== "string" || !/^[0-9a-f]{40}$/.test(head.sha)) {
    throw new Error("GitHub PR head SHA missing or invalid");
  }
  const evidence: PrEvidence = { headSha: head.sha, mergeable: pr.mergeable === true };
  if (!reviewUrl) return evidence;
  const escaped = `${prUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#pullrequestreview-([1-9][0-9]*)`;
  const match = new RegExp(`^${escaped}$`).exec(reviewUrl);
  if (!match) throw new Error("review URL does not belong to this PR");
  const review = object(read(`${root}/reviews/${match[1]}`));
  if (typeof review.commit_id !== "string" || !/^[0-9a-f]{40}$/.test(review.commit_id)) {
    throw new Error("GitHub review commit SHA missing or invalid");
  }
  evidence.reviewCommitSha = review.commit_id;
  return evidence;
}
