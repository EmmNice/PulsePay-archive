import { requireOptionalNativeModule } from 'expo';
import * as FileSystem from 'expo-file-system/legacy';
import {
  FIRST_MAX_CHARS,
  FinRequestError,
  NEXT_MAX_CHARS,
  SpeechSession,
  kindForError,
  kindForStatus,
  speakable,
  splitSentences,
  takeClip,
  type SpeechQuality,
  type SynthResult,
} from '@workspace/fin-voice';
import { apiFetchWithRefresh } from '@/lib/api';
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

/** Native modules supplied by a test, standing in for the phone. Never set in the app. */
let injected: { rec: Recognition; tts: Speech; audio: Audio | null } | null = null;
export function setVoiceModulesForTesting(m: { rec: unknown; tts: unknown; audio: unknown | null } | null): void {
  injected = m as typeof injected;
  current = null;
}

export function voiceAvailable(): boolean {
  if (injected) return true;
  return !!recognizerNative && !!speechNative;
}

type Recognition = typeof import('expo-speech-recognition');
type Speech = typeof import('expo-speech');
type Audio = typeof import('expo-audio');

let audio: Audio | null = null;
function audioLib(): Audio | null {
  if (injected) return injected.audio;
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

/**
 * The choice, held in memory once known. Reading storage can fail transiently (the keystore is
 * briefly locked, the app is resuming); that used to fall back to 'female', which switched a
 * customer who had chosen the male voice. Now a failed read keeps the last known choice.
 */
let cachedVoice: FinVoiceChoice | null = null;

export async function readFinVoice(): Promise<FinVoiceChoice> {
  try {
    const v = await preferenceStore.get(PREFERENCE_KEYS.finVoice);
    if (v === 'male' || v === 'female') cachedVoice = v;
    else cachedVoice ??= 'female';
    return cachedVoice;
  } catch {
    return cachedVoice ?? 'female';
  }
}

export async function writeFinVoice(v: FinVoiceChoice): Promise<void> {
  cachedVoice = v;
  await preferenceStore.set(PREFERENCE_KEYS.finVoice, v);
}

let recognition: Recognition | null = null;
let speech: Speech | null = null;

function libs(): { rec: Recognition; tts: Speech } | null {
  if (injected) return { rec: injected.rec, tts: injected.tts };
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
 * Android's speech recogniser plays a beep every time it starts and stops. In Live that beep came
 * on every turn and on every quiet restart, an on-off-on sound that made it seem nothing was
 * happening. On Android 13 and later, continuous recognition reads the microphone through a
 * different audio source and makes no sound, so it is used there: the first final result ends the
 * turn, and the recogniser is then aborted (silently) instead of being left to time out.
 * Older Android keeps the default mode, which has the beep; iPhones never beep.
 */
let silentOverride: boolean | null = null;
export function setSilentRecognitionForTesting(v: boolean | null): void {
  silentOverride = v;
}

export function silentRecognitionSupported(): boolean {
  if (silentOverride !== null) return silentOverride;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Platform } = require('react-native') as { Platform: { OS: string; Version: number | string } };
    return Platform.OS === 'android' && Number(Platform.Version) >= 33;
  } catch {
    return false;
  }
}

/** In continuous mode the recogniser never gives up by itself, so a turn with no speech ends here. */
export const NO_SPEECH_MS = 8_000;

/**
 * Listen for one utterance. Returns a function that stops listening early (the customer tapped
 * the mic again), which still delivers whatever was heard.
 */
export function listen(handlers: ListenHandlers, lang: string = VOICE_LANGUAGE, onDevice: boolean = false): () => void {
  const l = libs();
  if (!l) {
    handlers.onError('Voice is not available in this version of the app.');
    return () => {};
  }
  const mod = l.rec.ExpoSpeechRecognitionModule;
  const silent = silentRecognitionSupported();
  let latest = '';
  let finished = false;
  let started = false;
  let noSpeech: ReturnType<typeof setTimeout> | null = null;
  /** Set when Nigerian English is not installed and the same turn moves to general English. */
  let fallbackStop: (() => void) | null = null;
  const done = () => {
    finished = true;
    if (noSpeech) clearTimeout(noSpeech);
    subs.forEach((s) => s.remove());
  };
  const finish = (text: string) => {
    if (finished) return;
    done();
    // Continuous recognition keeps the mic open after a result; end it without a sound.
    if (silent && started) {
      try {
        mod.abort();
      } catch {}
    }
    handlers.onFinal(text.trim());
  };
  const subs = [
    mod.addListener('start', () => {
      if (!finished) handlers.onStart?.();
    }),
    mod.addListener('result', (e: { results: { transcript: string }[]; isFinal: boolean }) => {
      latest = e.results?.[0]?.transcript ?? latest;
      if (noSpeech && latest) {
        clearTimeout(noSpeech);
        noSpeech = null;
      }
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
        fallbackStop = listen(handlers, FALLBACK_VOICE_LANGUAGE, onDevice);
        return;
      }
      // The phone's cloud recogniser could not be reached (a weak signal, not no signal). Recognise on
      // the phone itself when it can, instead of telling the customer to check their connection.
      if (e.error === 'network' && !onDevice && supportsOnDevice(mod)) {
        fallbackStop = listen(handlers, lang, true);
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
        continuous: silent,
        maxAlternatives: 1,
        addsPunctuation: true,
        ...(onDevice ? { requiresOnDeviceRecognition: true } : {}),
        // Android ends a sentence after very short pauses by default, which cut people off mid-thought.
        androidIntentOptions: {
          EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS: 1600,
          EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS: 1600,
          EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS: 1500,
        },
      });
      if (silent) noSpeech = setTimeout(() => finish(latest), NO_SPEECH_MS);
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

function supportsOnDevice(mod: { supportsOnDeviceRecognition?: () => boolean }): boolean {
  try {
    return Boolean(mod.supportsOnDeviceRecognition?.());
  } catch {
    return false;
  }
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

/* ── Fin speaking ─────────────────────────────────────────────────────────────────────────────
 *
 * One answer is one `FinUtterance`: sentences go in as the server streams them, and a SpeechSession
 * (lib/fin-voice) turns them into continuous speech. The rules that matter, each with a test:
 *
 *   - The voice is read once, when the utterance starts, and every clip uses it. If Fin's voice fails
 *     after its retries, Fin stops speaking: the rest is NOT read by the phone's own voice. That
 *     hand-over was what turned a chosen male voice female in the middle of an answer.
 *   - The phone's voice is used only on a build that has no audio player at all, and then for whole
 *     answers, never mixed with Fin's.
 *   - Clips are fetched in order while the previous one plays, and the next player is loaded before
 *     the current one ends, with fast status updates so the hand-over is not delayed.
 */

/** Old name kept for the tests and for one-shot speech: the parts a whole reply is spoken in. */
export const FIRST_PART_CHARS = FIRST_MAX_CHARS;
export const NEXT_PART_CHARS = NEXT_MAX_CHARS;
export const MAX_SPOKEN_TOTAL_CHARS = 1_500;

export function speechParts(text: string): string[] {
  const queue = splitSentences(speakable(text).slice(0, MAX_SPOKEN_TOTAL_CHARS));
  const parts: string[] = [];
  while (queue.length) {
    const part = takeClip(queue, { first: parts.length === 0, ended: true });
    if (!part) break;
    parts.push(part);
  }
  return parts;
}

/** The Polly voice the server must answer with for each choice (echoed in X-Fin-Voice). */
const SERVER_VOICE_ID: Record<FinVoiceChoice, string> = { female: 'Ruth', male: 'Matthew' };

/** How often the player reports progress. Its "finished" report arrives on this tick, so it is the hand-over delay. */
export const PLAYER_UPDATE_INTERVAL_MS = 50;

interface Clip {
  uri: string;
  bytes: number;
}
interface Player {
  play: () => void;
  pause: () => void;
  remove: () => void;
  addListener: (event: 'playbackStatusUpdate', cb: (st: { didJustFinish?: boolean; isLoaded?: boolean }) => void) => { remove: () => void };
  isLoaded?: boolean;
}

/* The new file API writes bytes natively; the legacy one needs base64 built on the JS thread. */
const fileSystemNative = requireOptionalNativeModule('FileSystem');
type NewFileApi = { File: new (...uris: string[]) => { write: (b: Uint8Array) => void; uri: string } };
let newFiles: NewFileApi | null | undefined;
function newFileApi(): NewFileApi | null {
  if (newFiles !== undefined) return newFiles;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    newFiles = fileSystemNative ? (require('expo-file-system') as NewFileApi) : null;
  } catch {
    newFiles = null;
  }
  return newFiles;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out.push(
      chars[(n >> 18) & 63]! + chars[(n >> 12) & 63]! + (i + 1 < bytes.length ? chars[(n >> 6) & 63]! : '=') + (i + 2 < bytes.length ? chars[n & 63]! : '='),
    );
  }
  return out.join('');
}

async function saveClip(bytes: Uint8Array): Promise<string> {
  const name = `fin-voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`;
  const api = newFileApi();
  if (api && FileSystem.cacheDirectory) {
    try {
      const f = new api.File(`${FileSystem.cacheDirectory}${name}`);
      f.write(bytes);
      return f.uri;
    } catch {
      // Fall through to the legacy writer.
    }
  }
  const uri = `${FileSystem.cacheDirectory ?? ''}${name}`;
  await FileSystem.writeAsStringAsync(uri, bytesToBase64(bytes), { encoding: FileSystem.EncodingType.Base64 });
  return uri;
}

function discard(uri: string | null): void {
  if (uri) void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
}

/** One clip from the server, in exactly the voice asked for. Throws a FinRequestError on failure. */
async function synthesizeClip(text: string, voice: FinVoiceChoice, quality: SpeechQuality, signal: AbortSignal): Promise<SynthResult<Clip>> {
  const started = Date.now();
  // The whole download is bounded, not just the wait for headers: a clip that stalls half-way on a
  // weak signal is abandoned and retried rather than holding Fin silent.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), quality === 'low' ? 30_000 : 20_000);
  try {
    let res: Response;
    try {
      res = await apiFetchWithRefresh('/api/ai/fin/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice, quality }),
        signal: controller.signal,
      });
    } catch (e) {
      if (signal.aborted) throw new FinRequestError('aborted', 'aborted');
      if (controller.signal.aborted) throw new FinRequestError('timeout', 'speech request timed out');
      throw new FinRequestError(kindForError(e), String((e as Error)?.message ?? e));
    }
    if (!res.ok) {
      let body: Record<string, unknown> | null = null;
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {}
      throw new FinRequestError(kindForStatus(res.status, body), `speech HTTP ${res.status}`, res.status, body);
    }
    // Never play a different voice. An older server sends no header; any other value is refused.
    const served = res.headers.get('x-fin-voice');
    if (served && served !== SERVER_VOICE_ID[voice]) throw new FinRequestError('client', `wrong voice ${served}`);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      if (signal.aborted) throw new FinRequestError('aborted', 'aborted');
      throw new FinRequestError(controller.signal.aborted ? 'stalled' : kindForError(e), 'speech download failed');
    }
    if (bytes.length < 100) throw new FinRequestError('server', 'empty clip');
    const uri = await saveClip(bytes);
    return { clip: { uri, bytes: bytes.length }, bytes: bytes.length, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function createPlayer(a: Audio, uri: string): Player {
  const make = a.createAudioPlayer as unknown as (src: { uri: string }, o?: Record<string, unknown>) => Player;
  try {
    return make({ uri }, { updateInterval: PLAYER_UPDATE_INTERVAL_MS, keepAudioSessionActive: true });
  } catch {
    return make({ uri });
  }
}

/** A player for the clip, loaded and paused, so starting it when the previous clip ends is instant. */
async function prepareClip(a: Audio, clip: Clip): Promise<Player> {
  const player = createPlayer(a, clip.uri);
  if (player.isLoaded) return player;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(t);
      sub.remove();
      resolve();
    };
    // Loading a local file takes milliseconds; never wait long, `play` works on a loading player too.
    const t = setTimeout(done, 1_500);
    const sub = player.addListener('playbackStatusUpdate', (st) => {
      if (st.isLoaded) done();
    });
  });
  return player;
}

function playClip(player: Player, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      sub.remove();
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      try { player.pause(); } catch {}
      finish();
    };
    const sub = player.addListener('playbackStatusUpdate', (st) => {
      if (st.didJustFinish) finish();
    });
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    player.play();
  });
}

/** Lower quality is remembered between answers for a few minutes: a slow connection rarely recovers in seconds. */
let rememberedQuality: { quality: SpeechQuality; at: number } | null = null;
const QUALITY_MEMORY_MS = 5 * 60_000;

/** Every utterance and request that a "stop" must end. */
let current: { cancel: () => void } | null = null;
const interruptibles = new Set<AbortController>();
/** Bumped on every stop, so phone-voice speech queued before the stop never starts. */
let speechGeneration = 0;

/** Register a request (a question to Fin) that stopping Fin should also abort. */
export function interruptible(): AbortController {
  const c = new AbortController();
  interruptibles.add(c);
  c.signal.addEventListener('abort', () => interruptibles.delete(c), { once: true });
  return c;
}

export function releaseInterruptible(c: AbortController): void {
  interruptibles.delete(c);
}

export interface FinUtterance {
  push(sentence: string): void;
  end(): void;
  cancel(): void;
  /** Resolves when speech has finished, been stopped, or Fin's voice could not continue. */
  done: Promise<{ completed: boolean; voiceLost: boolean; voice: FinVoiceChoice }>;
}

/**
 * Start speaking an answer whose sentences will be pushed as they arrive.
 * `onStart` fires when sound actually begins.
 */
export function startUtterance(opts: { onStart?: () => void; onVoiceLost?: () => void } = {}): FinUtterance {
  current?.cancel();
  const l = libs();
  const generation = ++speechGeneration;
  const a = audioLib();
  if (!l) {
    const noop: FinUtterance = { push() {}, end() {}, cancel() {}, done: Promise.resolve({ completed: false, voiceLost: false, voice: cachedVoice ?? 'female' }) };
    return noop;
  }
  if (!a) return phoneVoiceUtterance(l, generation, opts.onStart);

  let resolveVoice: (v: FinVoiceChoice) => void = () => {};
  const voiceReady = new Promise<FinVoiceChoice>((r) => (resolveVoice = r));
  void readFinVoice().then(resolveVoice);
  const pending: string[] = [];
  let ended = false;
  let cancelled = false;
  let session: SpeechSession<Clip, Player> | null = null;
  let modeSet = false;

  const done = voiceReady.then(async (voice) => {
    if (cancelled || generation !== speechGeneration) return { completed: false, voiceLost: false, voice };
    const quality = rememberedQuality && Date.now() - rememberedQuality.at < QUALITY_MEMORY_MS ? rememberedQuality.quality : 'standard';
    let voiceLost = false;
    session = new SpeechSession<Clip, Player>(
      {
        synthesize: (text, v, q, signal) => synthesizeClip(text, v, q, signal),
        prepare: (clip) => prepareClip(a, clip),
        play: async (player, signal) => {
          if (!modeSet) {
            modeSet = true;
            await a.setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false }).catch(() => {});
          }
          await playClip(player, signal);
        },
        dispose: (clip, player) => {
          try { player?.remove(); } catch {}
          discard(clip.uri);
        },
      },
      { voice, quality },
      {
        onFirstAudio: () => opts.onStart?.(),
        onVoiceLost: () => {
          voiceLost = true;
          opts.onVoiceLost?.();
        },
      },
    );
    pending.splice(0).forEach((x) => session!.push(x));
    if (ended) session.end();
    const r = await session.done;
    if (r.quality === 'low') rememberedQuality = { quality: 'low', at: Date.now() };
    else if (r.completed) rememberedQuality = null;
    return { completed: r.completed, voiceLost, voice };
  });

  const utterance: FinUtterance = {
    push(sentence) {
      const text = speakable(sentence);
      if (!text) return;
      if (session) session.push(text);
      else pending.push(text);
    },
    end() {
      ended = true;
      session?.end();
    },
    cancel() {
      cancelled = true;
      session?.cancel();
    },
    done,
  };
  current = utterance;
  void done.finally(() => {
    if (current === utterance) current = null;
  });
  return utterance;
}

/** A build without an audio player: the phone's own voice, for the whole answer, every time. */
function phoneVoiceUtterance(l: { tts: Speech }, generation: number, onStart?: () => void): FinUtterance {
  const sentences: string[] = [];
  let finish: (r: { completed: boolean; voiceLost: boolean; voice: FinVoiceChoice }) => void = () => {};
  const done = new Promise<{ completed: boolean; voiceLost: boolean; voice: FinVoiceChoice }>((r) => (finish = r));
  let started = false;
  let endedFlag = false;
  let speaking = false;
  const result = (completed: boolean) => ({ completed, voiceLost: false, voice: cachedVoice ?? ('female' as FinVoiceChoice) });
  const speakNext = () => {
    if (generation !== speechGeneration) return finish(result(false));
    const next = sentences.shift();
    if (next === undefined) {
      speaking = false;
      if (endedFlag) finish(result(true));
      return;
    }
    speaking = true;
    if (!started) {
      started = true;
      onStart?.();
    }
    l.tts.speak(next, {
      language: VOICE_LANGUAGE,
      rate: 1.0,
      onDone: () => speakNext(),
      onStopped: () => finish(result(false)),
      onError: () => finish(result(false)),
    });
  };
  const u: FinUtterance = {
    push(s) {
      const t = speakable(s);
      if (!t) return;
      sentences.push(t);
      if (!speaking) speakNext();
    },
    end() {
      endedFlag = true;
      if (!speaking) finish({ completed: true, voiceLost: false, voice: cachedVoice ?? 'female' });
    },
    cancel() {
      void l.tts.stop();
      finish({ completed: false, voiceLost: false, voice: cachedVoice ?? 'female' });
    },
    done,
  };
  current = u;
  return u;
}

/**
 * Read a whole reply aloud and resolve when it has finished or been stopped. Used where the text is
 * already complete (the voice preview in Settings, an error message).
 */
export async function speak(text: string, onStart?: () => void): Promise<void> {
  if (!libs() || !text.trim()) return;
  const u = startUtterance({ onStart });
  splitSentences(text).forEach((s) => u.push(s));
  u.end();
  await u.done;
}

/** Stop Fin: end the current speech and abort any question still on its way. */
export function stopSpeaking(): void {
  speechGeneration++;
  current?.cancel();
  current = null;
  for (const c of [...interruptibles]) c.abort();
  interruptibles.clear();
  void libs()?.tts.stop();
}

export { speakable };
