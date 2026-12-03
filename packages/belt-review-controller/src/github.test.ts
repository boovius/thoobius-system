import { describe, expect, it } from "vitest";
import { parsePrUrl } from "./index.js";
import { readPrEvidence } from "./github.js";

const sha = "a".repeat(40);
const pr = "https://github.com/boovius/belt/pull/176";

describe("GitHub evidence boundary", () => {
  it("accepts only canonical PR URLs", () => {
    expect(parsePrUrl(pr)).toEqual({ owner: "boovius", repo: "belt", number: 176 });
    expect(() => parsePrUrl("https://evil.example/pull/176")).toThrow();
    expect(() => parsePrUrl(`${pr}?foo=1`)).toThrow();
  });

  it("reads PR and review facts independently", () => {
    const calls: string[] = [];
    const evidence = readPrEvidence(pr, `${pr}#pullrequestreview-6177635413`, (path) => {
      calls.push(path);
      return path.endsWith("/reviews/6177635413") ? { commit_id: sha } : { head: { sha }, mergeable: true };
    });
    expect(evidence).toEqual({ headSha: sha, reviewCommitSha: sha, mergeable: true });
    expect(calls).toEqual(["repos/boovius/belt/pulls/176", "repos/boovius/belt/pulls/176/reviews/6177635413"]);
  });

  it("rejects review URLs belonging to another PR", () => {
    expect(() => readPrEvidence(pr, "https://github.com/boovius/belt/pull/177#pullrequestreview-1", () => ({ head: { sha } }))).toThrow();
  });
});
