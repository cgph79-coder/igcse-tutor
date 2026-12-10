import { describe, expect, it } from "vitest";
import { chooseVoice, chunkForSpeech, lastSafeCut, speakable, voiceOptions } from "../src/speech";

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

describe("voice choice", () => {
  const v = (name: string, lang: string, extra = {}) => ({ name, lang, voiceURI: `${name}-${lang}`, ...extra });
  const voices = [
    v("Samantha", "en-US"),
    v("Bubbles", "en-US"),
    v("Daniel", "en-GB"),
    v("Serena (Premium)", "en-GB"),
    v("Thomas", "fr-FR"),
    v("Karen", "en-AU"),
  ];

  it("offers English voices only, UK first and natural-sounding first, without joke voices", () => {
    const labels = voiceOptions(voices).map((o) => o.label);
    expect(labels).toEqual(["Serena (Premium) (UK) ★", "Daniel (UK)", "Karen (Australian)", "Samantha (US)"]);
  });

  it("uses his choice if it's on the device, otherwise the best UK voice", () => {
    expect(chooseVoice(voices, "Karen-en-AU")?.name).toBe("Karen");
    expect(chooseVoice(voices, "Gone-en-GB")?.name).toBe("Serena (Premium)");
    expect(chooseVoice(voices, null)?.name).toBe("Serena (Premium)");
    expect(chooseVoice([v("Thomas", "fr-FR")], null)).toBeNull();
  });

  it("spots downloaded Apple voices by their id and tidies Edge voice names", () => {
    const mac = [
      { name: "Daniel", lang: "en-GB", voiceURI: "com.apple.voice.compact.en-GB.Daniel" },
      { name: "Daniel", lang: "en-GB", voiceURI: "com.apple.voice.enhanced.en-GB.Daniel" },
      { name: "Jamie", lang: "en-GB", voiceURI: "com.apple.voice.premium.en-GB.Malcolm" },
      { name: "Microsoft Sonia Online (Natural) - English (United Kingdom)", lang: "en-GB", voiceURI: "sonia" },
    ];
    expect(voiceOptions(mac).map((o) => o.label)).toEqual([
      "Jamie (Premium) (UK) ★",
      "Sonia (Natural) (UK) ★",
      "Daniel (Enhanced) (UK) ★",
      "Daniel (UK)",
    ]);
    expect(chooseVoice(mac, null)?.name).toBe("Jamie");
  });
});

describe("AI voice choice", () => {
  it("is the default when it's on and nothing is chosen; a device voice choice turns it off", async () => {
    const { configureAiVoice, currentAiVoice, setVoice, aiVoiceOptions } = await import("../src/speech");
    expect(currentAiVoice()).toBeNull();
    configureAiVoice(async () => new ArrayBuffer(0), ["hannah", "troy"]);
    setVoice(null);
    expect(currentAiVoice()).toBe("hannah");
    setVoice("ai:troy");
    expect(currentAiVoice()).toBe("troy");
    setVoice("com.apple.voice.premium.en-GB.Malcolm");
    expect(currentAiVoice()).toBeNull();
    expect(aiVoiceOptions().map((o) => o.label)).toEqual(["Hannah (AI voice, US) ★★", "Troy (AI voice, US) ★★"]);
    configureAiVoice(null);
    setVoice(null);
    expect(currentAiVoice()).toBeNull();
  });
});
