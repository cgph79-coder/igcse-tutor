import { describe, expect, it } from "vitest";
import { chunkForSpeech, lastSafeCut, speakable } from "../src/speech";

describe("speakable", () => {
  it("drops Markdown symbols and the score tag", () => {
    const out = speakable("**Good start!** You got the *main* idea.\n\n- Point one\n- Point two\n[[SCORE: 3/4]]");
    expect(out).toBe("Good start! You got the main idea. Point one. Point two.");
  });

  it("reads simple maths in words", () => {
    expect(speakable("So $x^2 + 3x = 10$.")).toContain("x squared plus 3x equals 10");
    expect(speakable("$$\\frac{a}{b}$$")).toContain("a over b");
    expect(speakable("$x^{23}$")).toContain("to the power 23");
    expect(speakable("$\\sqrt{16}$")).toContain("square root of 16");
    expect(speakable("$H_2O$")).toMatch(/H 2 O/);
  });

  it("doesn't read out code or emoji", () => {
    const out = speakable("Try this:\n```\nOUTPUT x\n```\nWell done 🎉 ✓");
    expect(out).not.toContain("OUTPUT");
    expect(out).toContain("code is on screen");
    expect(out).not.toContain("🎉");
    expect(out).toContain("correct");
  });
});

describe("lastSafeCut", () => {
  it("cuts after whole sentences only", () => {
    const t = "First sentence. Second one is still";
    expect(t.slice(0, lastSafeCut(t))).toBe("First sentence.");
    expect(lastSafeCut("No end yet")).toBe(0);
  });

  it("never cuts inside maths or code", () => {
    const t = "We get $x = 2. 5$ and";
    expect(lastSafeCut(t)).toBe(0);
    const c = "```\na. b\n";
    expect(lastSafeCut(c)).toBe(0);
  });

  it("starts looking from where it was told", () => {
    const t = "One. Two. Three";
    expect(lastSafeCut(t, 5)).toBe("One. Two.".length);
  });
});

describe("chunkForSpeech", () => {
  it("keeps pieces short", () => {
    const long = Array.from({ length: 20 }, (_, i) => `This is sentence number ${i} in a long reply.`).join(" ");
    const chunks = chunkForSpeech(long);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(220);
    expect(chunks.join(" ")).toBe(long);
  });
});
