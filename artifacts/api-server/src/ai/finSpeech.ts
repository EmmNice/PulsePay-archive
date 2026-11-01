import { PollyClient, SynthesizeSpeechCommand, type VoiceId } from "@aws-sdk/client-polly";

/**
 * Fin's spoken voice: Amazon Polly's generative engine, with female or male chosen in
 * More > Settings. Polly has no Nigerian-accented voice, so these are the two clearest English
 * voices for naira amounts and Nigerian names.
 */
export const FIN_VOICES = {
  female: { id: "Ruth" as VoiceId, label: "Female" },
  male: { id: "Matthew" as VoiceId, label: "Male" },
} as const;

export type FinVoice = keyof typeof FIN_VOICES;

export function isFinVoice(v: unknown): v is FinVoice {
  return v === "female" || v === "male";
}

/** Polly's limit is 3,000 billed characters; Fin's spoken answers are a few sentences. */
export const MAX_SPOKEN_CHARS = 1_500;

let client: PollyClient | null = null;
function polly(): PollyClient {
  // The task role grants polly:SynthesizeSpeech in this account; no keys are configured.
  client ??= new PollyClient({ region: process.env.AWS_REGION || "us-east-1" });
  return client;
}

/** Text as it should be read: no markdown, and "₦12,500.00" read as "12,500 naira". */
export function speakableText(text: string): string {
  return String(text ?? "")
    .replace(/[*_`#>|~]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/₦\s?([\d,]+)(?:\.00)?(?:\.(\d{1,2}))?/g, (_m, whole: string, kobo?: string) =>
      kobo && kobo !== "00" ? `${whole} naira ${Number(kobo)} kobo` : `${whole} naira`,
    )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SPOKEN_CHARS);
}

export async function synthesizeFinSpeech(text: string, voice: FinVoice): Promise<Buffer> {
  const out = await polly().send(
    new SynthesizeSpeechCommand({
      Engine: "generative",
      VoiceId: FIN_VOICES[voice].id,
      OutputFormat: "mp3",
      SampleRate: "24000",
      Text: speakableText(text),
      TextType: "text",
    }),
  );
  if (!out.AudioStream) throw new Error("Polly returned no audio");
  const bytes = await out.AudioStream.transformToByteArray();
  return Buffer.from(bytes);
}

/** Lower sample rate for slow connections: the same voice, about two-thirds the bytes. */
export type FinSpeechQuality = "standard" | "low";

export function isFinSpeechQuality(v: unknown): v is FinSpeechQuality {
  return v === "standard" || v === "low";
}

const SAMPLE_RATE: Record<FinSpeechQuality, string> = { standard: "24000", low: "16000" };

/** A Polly call that has not started returning audio within this long is abandoned and retried by the client. */
export const POLLY_TIMEOUT_MS = 12_000;

/**
 * Synthesise one clip and stream Polly's audio as it arrives, so the download overlaps synthesis.
 * There is no fallback voice: a clip is in the chosen voice or it fails.
 */
export async function synthesizeFinSpeechStream(
  text: string,
  voice: FinVoice,
  quality: FinSpeechQuality = "standard",
  signal?: AbortSignal,
): Promise<{ stream: AsyncIterable<Uint8Array>; voiceId: string; sampleRate: string }> {
  // The timeout covers only Polly starting to answer. After that the download is paced by the
  // customer's connection, which on 2G can take longer, so it must not be cut.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POLLY_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const abortSignal = controller.signal;
  const out = await polly().send(
    new SynthesizeSpeechCommand({
      Engine: "generative",
      VoiceId: FIN_VOICES[voice].id,
      OutputFormat: "mp3",
      SampleRate: SAMPLE_RATE[quality],
      Text: speakableText(text),
      TextType: "text",
    }),
    { abortSignal },
  ).finally(() => clearTimeout(timer));
  if (!out.AudioStream) throw new Error("Polly returned no audio");
  return {
    stream: out.AudioStream as unknown as AsyncIterable<Uint8Array>,
    voiceId: String(FIN_VOICES[voice].id),
    sampleRate: SAMPLE_RATE[quality],
  };
}
