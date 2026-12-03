import { execFileSync } from "node:child_process";
import { parsePrUrl, reviewIdFromUrl, type PrEvidence } from "./index.js";

export type GithubReader = (path: string) => unknown;

/** gh CLI boundary. Never interpolates a worker/model string into a shell; pinned to github.com. */
export function ghReader(path: string): unknown {
  return JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", path], { encoding: "utf8", timeout: 15_000 }));
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid GitHub response");
  return value as Record<string, unknown>;
}

const sha = (value: unknown, label: string): string => {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) throw new Error(`${label} missing or invalid`);
  return value;
};
const text = (value: unknown, label: string): string => {
  if (typeof value !== "string" || !value) throw new Error(`${label} missing or invalid`);
  return value;
};

const COMMENT_PAGE = 100;

/**
 * Verify GitHub facts independently of the worker report. Checks are supplied by a separate gate.
 * `reviewUrl` binds a posted review; `compareFrom` asks whether the current head descends from that SHA.
 * Read-only by call shape (GET only); the token's real privilege depends on the deployment.
 */
export function readPrEvidence(
  prUrl: string,
  opts: { reviewUrl?: string; compareFrom?: string } = {},
  read: GithubReader = ghReader,
): PrEvidence {
  const { owner, repo, number } = parsePrUrl(prUrl);
  const repoRoot = `repos/${owner}/${repo}`;
  const root = `${repoRoot}/pulls/${number}`;
  const pr = object(read(root));
  const headSha = sha(object(pr.head).sha, "GitHub PR head SHA");
  const evidence: PrEvidence = {
    headSha,
    open: pr.state === "open" && pr.merged !== true,
    baseRef: text(object(pr.base).ref, "GitHub PR base ref"),
    mergeable: typeof pr.mergeable === "boolean" ? pr.mergeable : null,
  };

  if (opts.compareFrom) {
    const from = sha(opts.compareFrom, "compare base SHA");
    const cmp = object(read(`${repoRoot}/compare/${from}...${headSha}`));
    evidence.compare = { baseSha: from, headSha, status: text(cmp.status, "GitHub compare status") };
  }

  if (opts.reviewUrl) {
    const id = reviewIdFromUrl(prUrl, opts.reviewUrl);
    if (id === undefined) throw new Error("review URL does not belong to this PR");
    const review = object(read(`${root}/reviews/${id}`));
    if (review.id !== id) throw new Error("GitHub returned a different review id");
    const comments = read(`${root}/reviews/${id}/comments?per_page=${COMMENT_PAGE}`);
    if (!Array.isArray(comments)) throw new Error("invalid GitHub response");
    // Fail closed rather than verify findings against a truncated page.
    if (comments.length >= COMMENT_PAGE) throw new Error("review has too many inline comments to verify");
    evidence.review = {
      id,
      state: text(review.state, "GitHub review state"),
      login: text(object(review.user).login, "GitHub review author"),
      commitSha: sha(review.commit_id, "GitHub review commit SHA"),
      body: typeof review.body === "string" ? review.body : "",
      commentIds: comments.map((c) => {
        const cid = object(c).id;
        if (typeof cid !== "number") throw new Error("invalid GitHub response");
        return cid;
      }),
    };
  }
  return evidence;
}
