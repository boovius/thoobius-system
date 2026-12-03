import { describe, expect, it } from "vitest";
import { parsePrUrl } from "./index.js";
import { readPrEvidence } from "./github.js";

const sha = "a".repeat(40);
const sha2 = "b".repeat(40);
const pr = "https://github.com/boovius/belt/pull/176";
const root = "repos/boovius/belt/pulls/176";

function reader(over: Record<string, unknown> = {}, calls: string[] = []) {
  const table: Record<string, unknown> = {
    [root]: { head: { sha: sha2 }, base: { ref: "main" }, state: "open", merged: false, mergeable: true },
    [`${root}/reviews/7`]: { id: 7, state: "COMMENTED", user: { login: "thoobius" }, commit_id: sha2, body: "b" },
    [`${root}/reviews/7/comments?per_page=100`]: [{ id: 11 }, { id: 12 }],
    [`repos/boovius/belt/compare/${sha}...${sha2}`]: { status: "ahead" },
    ...over,
  };
  return (path: string) => { calls.push(path); if (!(path in table)) throw new Error(`unexpected ${path}`); return table[path]; };
}

describe("GitHub evidence boundary", () => {
  it("accepts only canonical PR URLs", () => {
    expect(parsePrUrl(pr)).toEqual({ owner: "boovius", repo: "belt", number: 176 });
    expect(() => parsePrUrl("https://evil.example/pull/176")).toThrow();
    expect(() => parsePrUrl(`${pr}?foo=1`)).toThrow();
  });

  it("reads PR lifecycle, base, review identity/state/author/body/comments and ancestry independently", () => {
    const calls: string[] = [];
    const evidence = readPrEvidence(pr, { reviewUrl: `${pr}#pullrequestreview-7`, compareFrom: sha }, reader({}, calls));
    expect(evidence).toEqual({
      headSha: sha2, open: true, baseRef: "main", mergeable: true,
      compare: { baseSha: sha, headSha: sha2, status: "ahead" },
      review: { id: 7, state: "COMMENTED", login: "thoobius", commitSha: sha2, body: "b", commentIds: [11, 12] },
    });
    expect(calls.every((c) => !/[;&|]/.test(c))).toBe(true);
  });

  it("reports closed, merged and still-computing PRs faithfully", () => {
    expect(readPrEvidence(pr, {}, reader({ [root]: { head: { sha }, base: { ref: "main" }, state: "closed", merged: true, mergeable: null } }))).toMatchObject({ open: false, mergeable: null });
    expect(readPrEvidence(pr, {}, reader({ [root]: { head: { sha }, base: { ref: "main" }, state: "open", merged: true } })).open).toBe(false);
  });

  it("rejects foreign review URLs, mismatched review ids, and truncated comment pages", () => {
    expect(() => readPrEvidence(pr, { reviewUrl: "https://github.com/boovius/belt/pull/177#pullrequestreview-1" }, reader())).toThrow();
    expect(() => readPrEvidence(pr, { reviewUrl: `${pr}#pullrequestreview-7` }, reader({ [`${root}/reviews/7`]: { id: 9, state: "COMMENTED", user: { login: "x" }, commit_id: sha2 } }))).toThrow(/different review/);
    const many = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
    expect(() => readPrEvidence(pr, { reviewUrl: `${pr}#pullrequestreview-7` }, reader({ [`${root}/reviews/7/comments?per_page=100`]: many }))).toThrow(/too many/);
  });
});
