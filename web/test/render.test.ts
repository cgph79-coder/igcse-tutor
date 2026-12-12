import { describe, expect, it } from "vitest";
import { extractScore } from "../src/render";

describe("extractScore", () => {
  it("hides the Prove it verdict line and keeps the score", () => {
    const r = extractScore("Result\nOverall: partly secure\n[[VERDICT: overall=partly; probes=secure,partly]]\n[[SCORE: 1.5/2]]");
    expect(r.text).toBe("Result\nOverall: partly secure");
    expect(r.score).toEqual({ got: 1.5, max: 2 });
  });
});
