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
  /** The recogniser is capturing: the customer can talk now. */
  onStart?: () => void;
  /** Text so far, updated while the customer speaks. */
  onPartial: (text: string) => void;
  /** The finished sentence, once the customer stops talking. Empty when nothing was heard. */
  onFinal: (text: string) => void;
  onError: (message: string) => void;
}

/** Pause between Fin's voice stopping and the mic opening, so the mic does not hear Fin. */
export const MIC_HANDOFF_MS = 250;

/**
 * Get the audio session ready for the mic. Fin's voice plays with recording off (on iPhones a
 * recording-ready session sends sound to the quiet earpiece), and the mic was being opened while
 * that was still the case, and while the player was still letting go of the speaker. That is what
 * made the mic miss words, report itself busy or stop straight away.
 */
async function readyMicrophone(): Promise<void> {
  try {
    await libs()?.tts.stop();
  } catch {}
  await audioLib()?.setAudioModeAsync({ playsInSilentMode: true, allowsRecording: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, MIC_HANDOFF_MS));
}

/**
 * Listen for one utterance. Returns a function that stops listening early (the customer tapped
 * the mic again), which still delivers whatever was heard.
 */
export function listen(handlers: ListenHandlers, lang: string = VOICE_LANGUAGE): () => void {
  const l = libs();
  if (!l) {
    handlers.onError('Voice is not available in this version of the app.');
    return () => {};
  }
  const mod = l.rec.ExpoSpeechRecognitionModule;
  let latest = '';
  let finished = false;
  let started = false;
  /** Set when Nigerian English is not installed and the same turn moves to general English. */
  let fallbackStop: (() => void) | null = null;
  const done = () => {
    finished = true;
    subs.forEach((s) => s.remove());
  };
  const finish = (text: string) => {
    if (finished) return;
    done();
    handlers.onFinal(text.trim());
  };
  const subs = [
    mod.addListener('start', () => {
      if (!finished) handlers.onStart?.();
    }),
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
      done();
      if (e.error === 'language-not-supported' && lang !== FALLBACK_VOICE_LANGUAGE) {
        fallbackStop = listen(handlers, FALLBACK_VOICE_LANGUAGE);
        return;
      }
      handlers.onError(describeRecognitionError(e.error));
    }),
    mod.addListener('end', () => finish(latest)),
  ];
  void readyMicrophone().then(() => {
    if (finished) return;
    started = true;
    try {
      mod.start({
        lang,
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
    } catch {
      done();
      handlers.onError(describeRecognitionError('start-failed'));
    }
  });
  return () => {
    if (fallbackStop) return fallbackStop();
    if (started) mod.stop();
    else finish(latest);
  };
}

/** Used when the phone's recogniser has no Nigerian English. */
export const FALLBACK_VOICE_LANGUAGE = 'en-US';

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

/**
 * Fin's answer in parts that are voiced one after another. The first part is short, so Fin starts
 * talking as soon as one sentence is ready instead of after the whole answer has been made into
 * audio and downloaded, which on a mobile network took several seconds. The next part downloads
 * while the current one plays.
 */
export const FIRST_PART_CHARS = 160;
export const NEXT_PART_CHARS = 600;
export const MAX_SPOKEN_TOTAL_CHARS = 1_500;

export function speechParts(text: string): string[] {
  const clean = speakable(text).slice(0, MAX_SPOKEN_TOTAL_CHARS);
  // Sentence ends: . ! ? followed by a space. "2.5%" and "12,500.50" stay whole.
  const sentences: string[] = [];
  let from = 0;
  for (let i = 0; i < clean.length; i++) {
    if ('.!?'.includes(clean[i]!) && (i + 1 === clean.length || clean[i + 1] === ' ')) {
      sentences.push(clean.slice(from, i + 1).trim());
      from = i + 1;
    }
  }
  if (from < clean.length) sentences.push(clean.slice(from).trim());
  const parts: string[] = [];
  let current = '';
  for (const sentence of sentences.filter(Boolean)) {
    const limit = parts.length === 0 ? FIRST_PART_CHARS : NEXT_PART_CHARS;
    if (current && current.length + 1 + sentence.length > limit) {
      parts.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) parts.push(current);
  return parts;
}

/** One part made into audio by the server and saved to a file. Null when that was not possible. */
async function fetchSpokenPart(text: string, voice: FinVoiceChoice): Promise<string | null> {
  try {
    const res = await apiFetch('/api/ai/fin/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice }),
      timeoutMs: 20_000,
    });
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length < 100) return null;
    const uri = `${FileSystem.cacheDirectory ?? ''}fin-voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`;
    await FileSystem.writeAsStringAsync(uri, bytesToBase64(bytes), { encoding: FileSystem.EncodingType.Base64 });
    return uri;
  } catch {
    return null;
  }
}

function discard(uri: string | null): void {
  if (uri) void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
}

async function playFile(a: Audio, uri: string): Promise<void> {
  const player = a.createAudioPlayer({ uri });
  currentPlayer = player;
  await new Promise<void>((resolve) => {
    const finish = () => {
      sub.remove();
      playbackDone = null;
      try { player.remove(); } catch {}
      if (currentPlayer === player) currentPlayer = null;
      discard(uri);
      resolve();
    };
    playbackDone = finish;
    const sub = player.addListener('playbackStatusUpdate', (st: { didJustFinish?: boolean }) => {
      if (st.didJustFinish) finish();
    });
    player.play();
  });
}

/**
 * Play Fin's human-sounding voice from the server, part by part. Returns how many parts were
 * spoken: fewer than `parts.length` means the server voice stopped working part-way.
 */
async function speakWithFinVoice(
  parts: string[],
  generation: number,
  onStart?: () => void,
): Promise<number> {
  const a = audioLib();
  if (!a || parts.length === 0) return 0;
  const voice = await readFinVoice();
  let next: Promise<string | null> | null = fetchSpokenPart(parts[0]!, voice);
  for (let i = 0; i < parts.length; i++) {
    const uri: string | null = await next!;
    next = i + 1 < parts.length ? fetchSpokenPart(parts[i + 1]!, voice) : null;
    if (generation !== speechGeneration || !uri) {
      discard(uri);
      if (next) void next.then(discard);
      return generation !== speechGeneration ? parts.length : i;
    }
    if (i === 0) {
      await a.setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false }).catch(() => {});
      onStart?.();
    }
    await playFile(a, uri);
    if (generation !== speechGeneration) {
      if (next) void next.then(discard);
      return parts.length;
    }
  }
  return parts.length;
}

/**
 * Read a reply aloud and resolve when it has finished or been stopped. Fin's own voice (Amazon
 * Polly) first; the phone's built-in voice for whatever that could not say (old build, offline,
 * outage). `onStart` fires when sound actually begins.
 */
export async function speak(text: string, onStart?: () => void): Promise<void> {
  const l = libs();
  if (!l || !text.trim()) return;
  const generation = ++speechGeneration;
  const parts = speechParts(text);
  const spoken = await speakWithFinVoice(parts, generation, onStart);
  if (generation !== speechGeneration || spoken >= parts.length) return;
  if (spoken === 0) onStart?.();
  await new Promise<void>((resolve) => {
    l.tts.speak(parts.slice(spoken).join(' '), {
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
