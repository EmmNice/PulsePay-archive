import { requireOptionalNativeModule } from 'expo';

/**
 * Voice for Fin: the phone listens (speech to text) and speaks (text to speech).
 *
 * Both libraries are native. An over-the-air update can reach a phone whose installed build does
 * not include them, and importing them there throws at load time and takes the app down. So the
 * native modules are probed first and the libraries are only required when both are present.
 * Without them, `voiceAvailable()` is false and the Fin screen simply shows no mic.
 */
const recognizerNative = requireOptionalNativeModule('ExpoSpeechRecognition');
const speechNative = requireOptionalNativeModule('ExpoSpeech');

export function voiceAvailable(): boolean {
  return !!recognizerNative && !!speechNative;
}

type Recognition = typeof import('expo-speech-recognition');
type Speech = typeof import('expo-speech');

let recognition: Recognition | null = null;
let speech: Speech | null = null;

function libs(): { rec: Recognition; tts: Speech } | null {
  if (!voiceAvailable()) return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  recognition ??= require('expo-speech-recognition') as Recognition;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  speech ??= require('expo-speech') as Speech;
  return { rec: recognition, tts: speech };
}

/** English as spoken in Nigeria first; the recogniser falls back to its default if unsupported. */
export const VOICE_LANGUAGE = 'en-NG';

export async function requestMicPermission(): Promise<boolean> {
  const l = libs();
  if (!l) return false;
  const res = await l.rec.ExpoSpeechRecognitionModule.requestPermissionsAsync();
  return !!res.granted;
}

export interface ListenHandlers {
  /** Text so far, updated while the customer speaks. */
  onPartial: (text: string) => void;
  /** The finished sentence, once the customer stops talking. Empty when nothing was heard. */
  onFinal: (text: string) => void;
  onError: (message: string) => void;
}

/**
 * Listen for one utterance. Returns a function that stops listening early (the customer tapped
 * the mic again), which still delivers whatever was heard.
 */
export function listen(handlers: ListenHandlers): () => void {
  const l = libs();
  if (!l) {
    handlers.onError('Voice is not available in this version of the app.');
    return () => {};
  }
  const mod = l.rec.ExpoSpeechRecognitionModule;
  let latest = '';
  let finished = false;
  const finish = (text: string) => {
    if (finished) return;
    finished = true;
    subs.forEach((s) => s.remove());
    handlers.onFinal(text.trim());
  };
  const subs = [
    mod.addListener('result', (e: { results: { transcript: string }[]; isFinal: boolean }) => {
      latest = e.results?.[0]?.transcript ?? latest;
      handlers.onPartial(latest);
      if (e.isFinal) finish(latest);
    }),
    mod.addListener('error', (e: { error: string; message?: string }) => {
      if (finished) return;
      if (e.error === 'no-speech' || e.error === 'speech-timeout' || e.error === 'aborted') {
        finish(latest);
        return;
      }
      finished = true;
      subs.forEach((s) => s.remove());
      handlers.onError(describeRecognitionError(e.error));
    }),
    mod.addListener('end', () => finish(latest)),
  ];
  mod.start({
    lang: VOICE_LANGUAGE,
    interimResults: true,
    continuous: false,
    maxAlternatives: 1,
    addsPunctuation: true,
  });
  return () => mod.stop();
}

export function stopListening(): void {
  libs()?.rec.ExpoSpeechRecognitionModule.abort();
}

export function describeRecognitionError(code: string): string {
  switch (code) {
    case 'not-allowed':
      return 'PulsePay needs microphone access to hear you. Turn it on in your phone settings.';
    case 'network':
      return "Couldn't reach the speech service. Check your connection and try again.";
    case 'language-not-supported':
    case 'service-not-allowed':
      return "Your phone's speech service isn't available. You can type instead.";
    case 'busy':
      return 'The microphone is busy. Close other apps using it and try again.';
    default:
      return "Sorry, I didn't catch that. Please try again.";
  }
}

/** Read a reply aloud. Resolves when it finishes or is stopped. */
export function speak(text: string): Promise<void> {
  const l = libs();
  if (!l || !text.trim()) return Promise.resolve();
  return new Promise((resolve) => {
    l.tts.speak(speakable(text), {
      language: VOICE_LANGUAGE,
      rate: 1.0,
      onDone: () => resolve(),
      onStopped: () => resolve(),
      onError: () => resolve(),
    });
  });
}

export function stopSpeaking(): void {
  void libs()?.tts.stop();
}

/**
 * The reply as it should sound: no markdown symbols, and naira amounts read as words a speech
 * engine pronounces correctly ("₦12,500.00" → "12,500 naira").
 */
export function speakable(text: string): string {
  return text
    .replace(/[*_`#>|~]+/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/₦\s?([\d,]+)(?:\.00)?(?:\.(\d{1,2}))?/g, (_m, whole: string, kobo?: string) =>
      kobo && kobo !== '00' ? `${whole} naira ${Number(kobo)} kobo` : `${whole} naira`,
    )
    .replace(/\s+/g, ' ')
    .trim();
}
