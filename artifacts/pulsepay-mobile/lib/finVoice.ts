import { requireOptionalNativeModule } from 'expo';
import * as FileSystem from 'expo-file-system/legacy';
import { apiFetch } from '@/lib/api';
import { PREFERENCE_KEYS, preferenceStore } from '@/lib/secureStorage';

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
/** Plays Fin's human-sounding voice. Absent on builds before 24, which fall back to the phone's voice. */
const audioNative = requireOptionalNativeModule('ExpoAudio');

export function voiceAvailable(): boolean {
  return !!recognizerNative && !!speechNative;
}

type Recognition = typeof import('expo-speech-recognition');
type Speech = typeof import('expo-speech');
type Audio = typeof import('expo-audio');

let audio: Audio | null = null;
function audioLib(): Audio | null {
  if (!audioNative) return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  audio ??= require('expo-audio') as Audio;
  return audio;
}

/** Fin's voice, chosen in Settings. */
export type FinVoiceChoice = 'female' | 'male';
export const FIN_VOICE_OPTIONS: { value: FinVoiceChoice; label: string; hint: string }[] = [
  { value: 'female', label: 'Female', hint: 'A warm, clear female voice' },
  { value: 'male', label: 'Male', hint: 'A calm, clear male voice' },
];

export async function readFinVoice(): Promise<FinVoiceChoice> {
  try {
    const v = await preferenceStore.get(PREFERENCE_KEYS.finVoice);
    return v === 'male' ? 'male' : 'female';
  } catch {
    return 'female';
  }
}

export async function writeFinVoice(v: FinVoiceChoice): Promise<void> {
  await preferenceStore.set(PREFERENCE_KEYS.finVoice, v);
}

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
    // Android ends a sentence after very short pauses by default, which cut people off mid-thought.
    androidIntentOptions: {
      EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS: 1600,
      EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS: 1600,
      EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS: 1500,
    },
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

let currentPlayer: { pause: () => void; remove: () => void } | null = null;
let playbackDone: (() => void) | null = null;
/** Bumped on every stop, so a reply still downloading does not start playing afterwards. */
let speechGeneration = 0;

function bytesToBase64(bytes: Uint8Array): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += chars[(n >> 18) & 63]! + chars[(n >> 12) & 63]!;
    out += i + 1 < bytes.length ? chars[(n >> 6) & 63]! : '=';
    out += i + 2 < bytes.length ? chars[n & 63]! : '=';
  }
  return out;
}

/** Fetch Fin's human-sounding voice from the server and play it. False if that was not possible. */
async function speakWithFinVoice(text: string, generation: number): Promise<boolean> {
  const a = audioLib();
  if (!a) return false;
  try {
    const voice = await readFinVoice();
    const res = await apiFetch('/api/ai/fin/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice }),
      timeoutMs: 20_000,
    });
    if (!res.ok) return false;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (generation !== speechGeneration || bytes.length < 100) return generation !== speechGeneration;
    const uri = `${FileSystem.cacheDirectory ?? ''}fin-voice-${Date.now()}.mp3`;
    await FileSystem.writeAsStringAsync(uri, bytesToBase64(bytes), { encoding: FileSystem.EncodingType.Base64 });
    if (generation !== speechGeneration) return true;
    await a.setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false }).catch(() => {});
    const player = a.createAudioPlayer({ uri });
    currentPlayer = player;
    await new Promise<void>((resolve) => {
      const finish = () => {
        sub.remove();
        playbackDone = null;
        try { player.remove(); } catch {}
        if (currentPlayer === player) currentPlayer = null;
        void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
        resolve();
      };
      playbackDone = finish;
      const sub = player.addListener('playbackStatusUpdate', (st: { didJustFinish?: boolean }) => {
        if (st.didJustFinish) finish();
      });
      player.play();
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a reply aloud and resolve when it has finished or been stopped. Fin's own voice (Amazon
 * Polly) first; the phone's built-in voice if that is unavailable (old build, offline, outage).
 */
export async function speak(text: string): Promise<void> {
  const l = libs();
  if (!l || !text.trim()) return;
  const generation = ++speechGeneration;
  if (await speakWithFinVoice(text, generation)) return;
  if (generation !== speechGeneration) return;
  await new Promise<void>((resolve) => {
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
  speechGeneration++;
  if (currentPlayer) {
    try { currentPlayer.pause(); } catch {}
  }
  playbackDone?.();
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
