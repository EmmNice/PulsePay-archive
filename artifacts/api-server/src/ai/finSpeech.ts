import { PollyClient, SynthesizeSpeechCommand, type VoiceId } from "@aws-sdk/client-polly";

/**
 * Fin's spoken voice: Amazon Polly's generative engine, the most human-sounding voices AWS
 * offers. The customer picks female or male in More > Settings.
 *
 * There is no Nigerian-accented voice in Polly (or in Nova Sonic) as of this writing, so these
 * are the two clearest English voices: they read naira amounts and Nigerian names well.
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
