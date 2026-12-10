import { describe, expect, it } from "vitest";
import { pickMime, vadStep, VAD_STEP_MS, type VadState } from "../src/recorder";

const start: VadState = { floor: 0.005, speechMs: 0, silentMs: 0, heard: false };

function run(levels: number[], s = start) {
  for (const l of levels) s = vadStep(s, l);
  return s;
}
const ms = (n: number) => Math.round(n / VAD_STEP_MS);

describe("voice activity detection", () => {
  it("ignores background noise", () => {
    const s = run(Array(ms(3000)).fill(0.006));
    expect(s.heard).toBe(false);
    expect(s.silentMs).toBe(0);
  });

  it("needs a moment of real speech, not a click", () => {
    expect(run([0.1, 0.006, 0.006]).heard).toBe(false);
    expect(run(Array(ms(200)).fill(0.08)).heard).toBe(true);
  });

  it("counts silence only after speech, and resets it when he speaks again", () => {
    let s = run([...Array(ms(500)).fill(0.08), ...Array(ms(1000)).fill(0.006)]);
    expect(s.heard).toBe(true);
    expect(s.silentMs).toBe(1000);
    s = run(Array(ms(100)).fill(0.08), s);
    expect(s.silentMs).toBe(0);
  });

  it("copes with a noisy room by learning its level", () => {
    // Steady fan noise at 0.03 shouldn't count as speech once learned; louder speech still does.
    let s: VadState = { ...start, floor: 0.03 };
    s = run(Array(ms(2000)).fill(0.03), s);
    expect(s.heard).toBe(false);
    s = run(Array(ms(300)).fill(0.2), s);
    expect(s.heard).toBe(true);
  });
});

describe("pickMime", () => {
  it("prefers WebM/Opus and falls back to MP4 (iPhone)", () => {
    expect(pickMime(() => true)).toBe("audio/webm;codecs=opus");
    expect(pickMime((t) => t === "audio/mp4")).toBe("audio/mp4");
    expect(pickMime(() => false)).toBe("");
  });
});
