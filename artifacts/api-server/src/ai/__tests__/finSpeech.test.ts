import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const sent: any[] = [];
vi.mock("@aws-sdk/client-polly", () => ({
  PollyClient: class {
    async send(cmd: any) {
      sent.push(cmd.input);
      return { AudioStream: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } };
    }
  },
  SynthesizeSpeechCommand: class {
    constructor(public input: any) {}
  },
}));

const { FIN_VOICES, isFinVoice, speakableText, synthesizeFinSpeech, MAX_SPOKEN_CHARS } = await import("../finSpeech");

describe("Fin's spoken voice", () => {
  it("offers exactly a female and a male voice", () => {
    expect(Object.keys(FIN_VOICES)).toEqual(["female", "male"]);
    expect(isFinVoice("female")).toBe(true);
    expect(isFinVoice("male")).toBe(true);
    expect(isFinVoice("robot")).toBe(false);
  });

  it("uses Polly's generative engine, the most human-sounding voices", async () => {
    sent.length = 0;
    await synthesizeFinSpeech("Hello", "male");
    expect(sent[0]).toMatchObject({ Engine: "generative", VoiceId: FIN_VOICES.male.id, OutputFormat: "mp3" });
    await synthesizeFinSpeech("Hello", "female");
    expect(sent[1].VoiceId).toBe(FIN_VOICES.female.id);
  });

  it("reads naira amounts as words and drops markdown", () => {
    expect(speakableText("**You spent ₦12,500.00**")).toBe("You spent 12,500 naira");
    expect(speakableText("₦1,050.75 left")).toBe("1,050 naira 75 kobo left");
  });

  it("never sends more than the spoken limit", () => {
    expect(speakableText("a".repeat(5000)).length).toBe(MAX_SPOKEN_CHARS);
  });
});

describe("the speech route", () => {
  const routes = readFileSync(join(import.meta.dirname, "..", "..", "routes", "routes.ts"), "utf8");
  const at = routes.indexOf('app.post("/api/ai/fin/speech"');
  const block = routes.slice(at, at + 2800);

  it("requires a signed-in customer and shares Fin's rate limit", () => {
    expect(at).toBeGreaterThan(-1);
    expect(block).toContain("isAuthenticated, finSpeechLimiter");
  });

  it("is never cached, streams the audio through, and always uses the voice asked for", () => {
    expect(block).toContain('"Cache-Control", "private, no-store, no-transform"');
    expect(block).toContain("SPEECH_UNAVAILABLE");
    expect(block).toContain("for await (const chunk of audio.stream)");
    expect(block).toContain('res.setHeader("X-Fin-Voice", audio.voiceId)');
  });

  it("is allowed to call Polly from the API task role", () => {
    const infra = readFileSync(join(import.meta.dirname, "..", "..", "..", "..", "..", "infra", "lib", "environment-stack.ts"), "utf8");
    expect(infra).toContain('actions: ["polly:SynthesizeSpeech"]');
  });
});

describe("Fin in Pidgin", () => {
  it("speaks Pidgin only when PulsePay says the customer spoke it", () => {
    const svc = readFileSync(join(import.meta.dirname, "..", "AIService.ts"), "utf8");
    expect(svc).toMatch(/Speak Nigerian Pidgin only when it says Pidgin; otherwise speak English/);
  });
});

describe("amounts in Fin's spoken replies", () => {
  const ai = readFileSync(join(import.meta.dirname, "..", "AIService.ts"), "utf8");
  it("are written in figures, not words, because the reply is also on screen", () => {
    expect(ai).toContain("Write every amount in figures with its currency sign");
    expect(ai).not.toContain("twelve thousand five hundred naira");
  });
  it("are still read naturally: the naira sign becomes the word", () => {
    expect(speakableText("You have ₦12,500.00 left")).toBe("You have 12,500 naira left");
  });
});


describe("one voice, no substitutes", () => {
  it("maps each choice to a single Polly voice and has no fallback voice", async () => {
    const src = readFileSync(join(import.meta.dirname, "..", "finSpeech.ts"), "utf8");
    const { FIN_VOICES } = await import("../finSpeech.js");
    expect(FIN_VOICES.male.id).toBe("Matthew");
    expect(FIN_VOICES.female.id).toBe("Ruth");
    // Every synthesis call names the voice from FIN_VOICES; nothing else picks a VoiceId.
    expect(src.match(/VoiceId:/g)?.length).toBe(src.match(/VoiceId: FIN_VOICES\[voice\]\.id/g)?.length);
  });

  it("offers a smaller clip for slow connections in the same voice", async () => {
    const { isFinSpeechQuality } = await import("../finSpeech.js");
    expect(isFinSpeechQuality("low")).toBe(true);
    expect(isFinSpeechQuality("ultra")).toBe(false);
  });
});
