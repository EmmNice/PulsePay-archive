import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Fin speaking on a simulated phone: an audio player, the phone's own text-to-speech, and a speech
 * server whose behaviour each test scripts. What is checked is what a customer hears.
 */

vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
const files = new Map<string, string>();
vi.mock('expo-file-system/legacy', () => ({
  cacheDirectory: '/cache/',
  EncodingType: { Base64: 'base64' },
  writeAsStringAsync: vi.fn(async (uri: string, data: string) => void files.set(uri, data)),
  deleteAsync: vi.fn(async (uri: string) => void files.delete(uri)),
}));
const speechRequests: Array<{ text: string; voice: string; quality: string }> = [];
let server: (body: { text: string; voice: string; quality: string }, n: number) => Response | Promise<Response> = () =>
  new Response(new Uint8Array(2000), { status: 200, headers: { 'x-fin-voice': 'Matthew' } });
vi.mock('@/lib/api', () => ({
  apiFetch: vi.fn(),
  apiFetchWithRefresh: vi.fn(async (_path: string, init: { body: string; signal?: AbortSignal }) => {
    const body = JSON.parse(init.body);
    speechRequests.push(body);
    if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return server(body, speechRequests.length);
  }),
}));
const store = new Map<string, string>();
vi.mock('@/lib/secureStorage', () => ({
  PREFERENCE_KEYS: { finVoice: '@pulsepay_fin_voice' },
  preferenceStore: {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => void store.set(k, v),
  },
}));

const voice = await import('../finVoice');

const phoneVoice = { speak: vi.fn(), stop: vi.fn(async () => {}) };
const played: string[] = [];
function player(uri: string) {
  const listeners = new Set<(st: { didJustFinish?: boolean; isLoaded?: boolean }) => void>();
  return {
    isLoaded: true,
    play: () => {
      played.push(uri);
      setTimeout(() => listeners.forEach((l) => l({ didJustFinish: true })), 5);
    },
    pause: vi.fn(),
    remove: vi.fn(),
    addListener: (_e: string, cb: (st: { didJustFinish?: boolean }) => void) => {
      listeners.add(cb);
      return { remove: () => listeners.delete(cb) };
    },
  };
}
const audio = { createAudioPlayer: vi.fn((src: { uri: string }, _opts?: Record<string, unknown>) => player(src.uri)), setAudioModeAsync: vi.fn(async () => {}) };

function maleClip() {
  return new Response(new Uint8Array(2000), { status: 200, headers: { 'x-fin-voice': 'Matthew' } });
}

beforeEach(async () => {
  speechRequests.length = 0;
  played.length = 0;
  phoneVoice.speak.mockClear();
  audio.createAudioPlayer.mockClear();
  voice.setVoiceModulesForTesting({ rec: {}, tts: phoneVoice, audio });
  await voice.writeFinVoice('male');
  server = () => maleClip();
});

const ANSWER = [
  'You can spend ₦199,600 until 30 November.',
  'That works out to about ₦6,600 a day.',
  'Your DStv of ₦15,700 is due today and school fees of ₦450,000 on 5 November.',
];

describe('Fin speaking on the phone', () => {
  it('starts on the first sentence and speaks the rest as it arrives, all in the chosen voice', async () => {
    let started = false;
    const u = voice.startUtterance({ onStart: () => (started = true) });
    u.push(ANSWER[0]!);
    await new Promise((r) => setTimeout(r, 30));
    expect(started).toBe(true);
    u.push(ANSWER[1]!);
    u.push(ANSWER[2]!);
    u.end();
    const r = await u.done;
    expect(r.completed).toBe(true);
    expect(speechRequests.every((q) => q.voice === 'male')).toBe(true);
    expect(speechRequests[0]!.text).toBe('You can spend 199,600 naira until 30 November.');
    // Players are made with fast status updates, so the hand-over between clips is not held for 500 ms.
    expect(audio.createAudioPlayer.mock.calls[0]![1]).toMatchObject({ updateInterval: voice.PLAYER_UPDATE_INTERVAL_MS, keepAudioSessionActive: true });
    expect(phoneVoice.speak).not.toHaveBeenCalled();
  });

  it('retries a clip that fails on a weak connection, and never switches to the phone voice', async () => {
    server = (_b, n) => (n === 2 ? Promise.reject(new TypeError('Network request failed')) : maleClip());
    const u = voice.startUtterance();
    ANSWER.forEach((s) => u.push(s));
    u.end();
    const r = await u.done;
    expect(r.completed).toBe(true);
    expect(speechRequests.length).toBeGreaterThan(2);
    expect(phoneVoice.speak).not.toHaveBeenCalled();
  });

  it("stops rather than speaking in another voice when Fin's voice cannot continue", async () => {
    server = (_b, n) => (n === 1 ? maleClip() : new Response('{"message":"bad"}', { status: 400 }));
    let lost = false;
    const u = voice.startUtterance({ onVoiceLost: () => (lost = true) });
    ANSWER.forEach((s) => u.push(s));
    u.end();
    const r = await u.done;
    expect(r.completed).toBe(false);
    expect(lost).toBe(true);
    expect(phoneVoice.speak).not.toHaveBeenCalled();
  });

  it('refuses a clip in a different voice from the one chosen', async () => {
    server = () => new Response(new Uint8Array(2000), { status: 200, headers: { 'x-fin-voice': 'Ruth' } });
    const u = voice.startUtterance();
    u.push(ANSWER[0]!);
    u.end();
    const r = await u.done;
    expect(r.completed).toBe(false);
    expect(played).toEqual([]);
  });

  it('keeps the voice fixed for the whole answer even if the setting changes mid-answer', async () => {
    const u = voice.startUtterance();
    u.push(ANSWER[0]!);
    await new Promise((r) => setTimeout(r, 5));
    await voice.writeFinVoice('female');
    u.push(ANSWER[1]!);
    u.end();
    await u.done;
    expect(new Set(speechRequests.map((q) => q.voice))).toEqual(new Set(['male']));
    // The next answer uses the new choice.
    server = () => new Response(new Uint8Array(2000), { status: 200, headers: { 'x-fin-voice': 'Ruth' } });
    speechRequests.length = 0;
    const next = voice.startUtterance();
    next.push(ANSWER[2]!);
    next.end();
    expect((await next.done).voice).toBe('female');
    expect(speechRequests.every((q) => q.voice === 'female')).toBe(true);
  });

  it('stops at once when the customer interrupts, and aborts the question on its way', async () => {
    const u = voice.startUtterance();
    ANSWER.forEach((s) => u.push(s));
    const ask = voice.interruptible();
    voice.stopSpeaking();
    const r = await u.done;
    expect(r.completed).toBe(false);
    expect(ask.signal.aborted).toBe(true);
  });

  it('speaks many answers in a row without leaving clips on the phone', async () => {
    for (let i = 0; i < 10; i++) {
      const u = voice.startUtterance();
      ANSWER.slice(0, 1 + (i % 3)).forEach((s) => u.push(s));
      u.end();
      expect((await u.done).completed).toBe(true);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(files.size).toBe(0);
  });

  it('uses the phone voice for whole answers only on a build without an audio player', async () => {
    voice.setVoiceModulesForTesting({ rec: {}, tts: phoneVoice, audio: null });
    phoneVoice.speak.mockImplementation((_t: string, o: { onDone: () => void }) => setTimeout(o.onDone, 1));
    const u = voice.startUtterance();
    ANSWER.forEach((s) => u.push(s));
    u.end();
    expect((await u.done).completed).toBe(true);
    expect(phoneVoice.speak).toHaveBeenCalledTimes(3);
    expect(speechRequests).toEqual([]);
  });
});

describe('listening without the start and stop beeps', () => {
  function recogniser() {
    const listeners = new Map<string, (e: any) => void>();
    const mod = {
      started: [] as Array<Record<string, unknown>>,
      aborted: 0,
      stopped: 0,
      addListener: (ev: string, cb: (e: any) => void) => {
        listeners.set(ev, cb);
        return { remove: () => listeners.delete(ev) };
      },
      start: (o: Record<string, unknown>) => void mod.started.push(o),
      stop: () => void mod.stopped++,
      abort: () => void mod.aborted++,
      emit: (ev: string, e: unknown) => listeners.get(ev)?.(e),
    };
    return mod;
  }

  it('uses continuous recognition on Android 13+, which has no beep, and ends the turn on the first final result', async () => {
    const mod = recogniser();
    voice.setVoiceModulesForTesting({ rec: { ExpoSpeechRecognitionModule: mod }, tts: phoneVoice, audio });
    voice.setSilentRecognitionForTesting(true);
    let final: string | null = null;
    voice.listen({ onPartial: () => {}, onFinal: (t) => (final = t), onError: () => {} });
    await new Promise((r) => setTimeout(r, voice.MIC_HANDOFF_MS + 30));
    expect(mod.started[0]).toMatchObject({ continuous: true });
    mod.emit('result', { results: [{ transcript: 'How much can I spend' }], isFinal: true });
    expect(final).toBe('How much can I spend');
    // The mic is released straight away and quietly, not left open.
    expect(mod.aborted).toBe(1);
    voice.setSilentRecognitionForTesting(null);
  });

  it('ends a silent turn by itself, since continuous recognition never times out', async () => {
    vi.useFakeTimers();
    const mod = recogniser();
    voice.setVoiceModulesForTesting({ rec: { ExpoSpeechRecognitionModule: mod }, tts: phoneVoice, audio });
    voice.setSilentRecognitionForTesting(true);
    let final: string | null = null;
    voice.listen({ onPartial: () => {}, onFinal: (t) => (final = t), onError: () => {} });
    await vi.advanceTimersByTimeAsync(voice.MIC_HANDOFF_MS + voice.NO_SPEECH_MS + 10);
    expect(final).toBe('');
    vi.useRealTimers();
    voice.setSilentRecognitionForTesting(null);
  });

  it('keeps the default mode where silent recognition is not available', async () => {
    const mod = recogniser();
    voice.setVoiceModulesForTesting({ rec: { ExpoSpeechRecognitionModule: mod }, tts: phoneVoice, audio });
    voice.setSilentRecognitionForTesting(false);
    voice.listen({ onPartial: () => {}, onFinal: () => {}, onError: () => {} });
    await new Promise((r) => setTimeout(r, voice.MIC_HANDOFF_MS + 30));
    expect(mod.started[0]).toMatchObject({ continuous: false });
    voice.setSilentRecognitionForTesting(null);
  });
});
