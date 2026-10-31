import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf8');

// A build without the speech modules: the probe finds nothing.
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('expo-file-system/legacy', () => ({ cacheDirectory: '/tmp/', writeAsStringAsync: vi.fn(), deleteAsync: vi.fn() }));
vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), apiFetchWithRefresh: vi.fn() }));
const store = new Map<string, string>();
let failReads = false;
vi.mock('@/lib/secureStorage', () => ({
  PREFERENCE_KEYS: { finVoice: '@pulsepay_fin_voice' },
  preferenceStore: {
    get: async (k: string) => {
      if (failReads) throw new Error('keystore locked');
      return store.get(k) ?? null;
    },
    set: async (k: string, v: string) => void store.set(k, v),
  },
}));

const voice = await import('../finVoice');

describe('voice on a build without the speech modules', () => {
  it('reports voice as unavailable instead of crashing', () => {
    expect(voice.voiceAvailable()).toBe(false);
  });

  it('refuses to listen and says why', () => {
    const onError = vi.fn();
    const stop = voice.listen({ onPartial: vi.fn(), onFinal: vi.fn(), onError });
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/not available/i));
    expect(() => stop()).not.toThrow();
  });

  it('never asks for permission it cannot use', async () => {
    await expect(voice.requestMicPermission()).resolves.toBe(false);
  });

  it('speaking is a silent no-op', async () => {
    await expect(voice.speak('Hello')).resolves.toBeUndefined();
    expect(() => voice.stopSpeaking()).not.toThrow();
  });
});

describe('what Fin says aloud', () => {
  it('reads naira amounts as words a speech engine pronounces', () => {
    expect(voice.speakable('You spent ₦12,500.00 on data.')).toBe('You spent 12,500 naira on data.');
    expect(voice.speakable('Balance ₦1,050.75')).toBe('Balance 1,050 naira 75 kobo');
  });

  it('drops markdown and list markers', () => {
    expect(voice.speakable('**Top spend**\n- Airtime\n- Data')).toBe('Top spend Airtime Data');
  });

  it('turns recognition errors into plain advice', () => {
    expect(voice.describeRecognitionError('not-allowed')).toMatch(/microphone access/i);
    expect(voice.describeRecognitionError('network')).toMatch(/connection/i);
    expect(voice.describeRecognitionError('something-new')).toMatch(/didn't catch that/i);
  });

  it('listens in Nigerian English', () => {
    expect(voice.VOICE_LANGUAGE).toBe('en-NG');
  });
});

describe('Fin starts talking sooner', () => {
  it('voices a short first sentence, then the rest', () => {
    const parts = voice.speechParts(
      'You spent ₦12,500.00 on data this month, which is 2.5% more than you spent in September. Most of it went on MTN bundles that you bought on Saturday evenings after work. If you like, I can set a monthly data budget for you and remind you when you are close to it. Want me to do that?',
    );
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]!.length).toBeLessThanOrEqual(voice.FIRST_PART_CHARS);
    expect(parts[0]).toBe('You spent 12,500 naira on data this month, which is 2.5% more than you spent in September.');
    for (const p of parts.slice(1)) expect(p.length).toBeLessThanOrEqual(voice.NEXT_PART_CHARS);
    // Nothing is lost or reordered.
    expect(parts.join(' ')).toBe(voice.speakable(
      'You spent ₦12,500.00 on data this month, which is 2.5% more than you spent in September. Most of it went on MTN bundles that you bought on Saturday evenings after work. If you like, I can set a monthly data budget for you and remind you when you are close to it. Want me to do that?',
    ));
  });

  it('keeps decimals and amounts whole', () => {
    expect(voice.speechParts('Rate is 1.5 today')).toEqual(['Rate is 1.5 today']);
  });

  it('caps how much is spoken', () => {
    const long = 'This is a sentence that goes on. '.repeat(200);
    expect(voice.speechParts(long).join(' ').length).toBeLessThanOrEqual(voice.MAX_SPOKEN_TOTAL_CHARS);
  });

  it('says nothing for an empty reply', () => {
    expect(voice.speechParts('   ')).toEqual([]);
  });

  it('speaks through the shared speech session, which fetches ahead while a clip plays', () => {
    // Behaviour is tested in lib/fin-voice (speechSession.test.ts) and in finVoiceSpeaking.test.ts.
    const src = read('lib', 'finVoice.ts');
    expect(src).toContain('new SpeechSession<Clip, Player>(');
    expect(src).toContain('PLAYER_UPDATE_INTERVAL_MS');
    expect(voice.PLAYER_UPDATE_INTERVAL_MS).toBeLessThanOrEqual(100);
  });
});

describe('the mic', () => {
  const src = read('lib', 'finVoice.ts');

  it('switches the audio session to recording before it listens', () => {
    const ready = src.slice(src.indexOf('async function readyMicrophone'), src.indexOf('export function listen('));
    expect(ready).toContain('allowsRecording: true');
    expect(ready).toContain('MIC_HANDOFF_MS');
    expect(voice.MIC_HANDOFF_MS).toBeGreaterThanOrEqual(150);
  });

  it('starts the recogniser only after the hand-off', () => {
    const fn = src.slice(src.indexOf('export function listen('), src.indexOf('export const FALLBACK_VOICE_LANGUAGE'));
    expect(fn).toMatch(/readyMicrophone\(\)\.then\(\(\) => \{\s*if \(finished\) return;\s*started = true;/);
  });

  it('plays with recording off, so the voice comes from the speaker', () => {
    expect(src).toContain('setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false })');
  });

  it('moves to general English when the phone has no Nigerian English', () => {
    expect(voice.FALLBACK_VOICE_LANGUAGE).toBe('en-US');
    expect(src).toContain("e.error === 'language-not-supported' && lang !== FALLBACK_VOICE_LANGUAGE");
  });
});

describe("Fin's voice choice", () => {
  it('offers a female and a male voice, female by default', async () => {
    expect(voice.FIN_VOICE_OPTIONS.map((o) => o.value)).toEqual(['female', 'male']);
    store.clear();
    await expect(voice.readFinVoice()).resolves.toBe('female');
  });

  it('remembers the choice', async () => {
    await voice.writeFinVoice('male');
    await expect(voice.readFinVoice()).resolves.toBe('male');
    await voice.writeFinVoice('female');
    await expect(voice.readFinVoice()).resolves.toBe('female');
  });

  it('keeps the chosen voice when storage cannot be read for a moment', async () => {
    await voice.writeFinVoice('male');
    failReads = true;
    await expect(voice.readFinVoice()).resolves.toBe('male');
    failReads = false;
  });
});

describe('the speech libraries never load on a build that lacks them', () => {
  it('guards the audio player the same way', () => {
    const src = read('lib', 'finVoice.ts');
    expect(src).toContain("requireOptionalNativeModule('ExpoAudio')");
    expect(src).not.toMatch(/^import .* from 'expo-audio'/m);
  });

  it("never hands part of an answer to the phone's voice", () => {
    const src = read('lib', 'finVoice.ts');
    expect(src).toContain("'/api/ai/fin/speech'");
    // The phone's voice is only for a build with no audio player, and then for whole answers.
    expect(src).toContain('if (!a) return phoneVoiceUtterance(l, generation, opts.onStart);');
    const finPath = src.slice(src.indexOf('export function startUtterance('), src.indexOf('function phoneVoiceUtterance('));
    expect(finPath).not.toContain('tts.speak(');
  });

  it('gives people time to finish a sentence before it stops listening', () => {
    const src = read('lib', 'finVoice.ts');
    expect(src).toContain('EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS: 1600');
  });

  const src = read('lib', 'finVoice.ts');

  it('probes the native modules before requiring the libraries', () => {
    expect(src).toContain("requireOptionalNativeModule('ExpoSpeechRecognition')");
    expect(src).toContain("requireOptionalNativeModule('ExpoSpeech')");
    expect(src).not.toMatch(/^import .* from 'expo-speech(-recognition)?'/m);
  });

  it('only the voice module touches them', () => {
    for (const file of ['app/(tabs)/fin.tsx', 'components/FinLive.tsx']) {
      const code = read(...file.split('/'));
      expect(code, file).not.toMatch(/from 'expo-speech/);
    }
  });
});

describe('the Fin screen', () => {
  const fin = read('app', '(tabs)', 'fin.tsx');
  const live = read('components', 'FinLive.tsx');

  it('shows the mic and Live only when voice is available', () => {
    expect(fin).toContain('const canVoice = voiceAvailable();');
    expect(fin).toMatch(/canVoice && !input\.trim\(\) && !listening/);
    expect(fin).toMatch(/\{canVoice \? \(\s*<FinLive/);
  });

  it('asks Fin for a spoken-style answer when the customer spoke', () => {
    expect(fin).toContain('voice: opts.voice,');
    expect(fin).toContain('void askAloud(t);');
    expect(fin).toContain('ask={(text, hooks) => askAloud(text, hooks)}');
    const ask = read('lib', 'finAsk.ts');
    expect(ask).toContain('{ message, voice: opts.voice }');
  });

  it('uses Fin\'s own endpoint, not the support chat', () => {
    expect(read('lib', 'finAsk.ts')).toContain("'/api/ai/money-chat'");
    expect(fin).not.toContain('/api/support/chat');
    expect(live).not.toMatch(/support team|human agent|speak to a person/i);
  });

  it('lets the customer interrupt Fin and end the conversation', () => {
    expect(live).toContain("speaking: 'Tap to interrupt'");
    expect(live).toContain('stopSpeaking();');
    expect(live).toContain('testID="fin-live-end"');
  });

  it('warns never to say a PIN or code aloud', () => {
    expect(live).toMatch(/Never say your PIN, password or codes/);
  });

  it('does not restart the listening loop every time the chat updates', () => {
    expect(live).toContain('askRef.current = ask;');
    expect(live).toContain('await askRef.current(text, {');
    expect(live).not.toMatch(/\}, \[ask\]\);/);
  });

  it('ends Live after 10 seconds of silence, never because someone talked for long', () => {
    expect(live).toContain('export const LIVE_SILENCE_LIMIT_MS = 10_000;');
    // Every word heard restarts the silence clock.
    expect(live).toMatch(/if \(t\) \{\s*heardAnything\.current = true;\s*armSilence\(\);/);
    const arm = live.slice(live.indexOf('const armSilence = () => {'), live.indexOf('if (fresh) {', live.indexOf('const armSilence')));
    expect(arm).toContain('clearSilence();');
    expect(arm).toContain('waitingSince.current = Date.now();');
    expect(arm).toContain('LIVE_SILENCE_LIMIT_MS');
    // An early "nothing heard" from the phone's recogniser listens again until the silence is up.
    expect(live).toMatch(/if \(Date\.now\(\) - waitingSince\.current < LIVE_SILENCE_LIMIT_MS\) \{\s*startListening\(false\);/);
  });

  it('a tap while Fin speaks does not open a second mic', () => {
    expect(live).toContain('const mine = () => open.current && turn.current === myTurn;');
    expect(live).toContain('if (mine()) startListening(true);');
    expect(live).toContain('const myTurn = fresh ? ++turn.current : turn.current;');
  });

  it('shows the words as Fin speaks them, then the whole checked answer', () => {
    expect(live).not.toContain('numberOfLines={6}');
    expect(live).toContain('testID="fin-live-reply"');
    expect(live).toMatch(/onText: \(t\) => \{\s*if \(mine\(\)\) setReply\(t\);/);
    expect(live).toContain('if (!answer.cancelled) setReply(answer.reply);');
  });

  it('can be stopped while Fin is still thinking', () => {
    expect(live).not.toContain("if (phase === 'thinking') return;");
  });

  it('stops listening and speaking when Live closes', () => {
    expect(live).toMatch(/open\.current = false;\s*stopListening\(\);\s*stopSpeaking\(\);/);
  });
});

describe('the build carries the speech modules', () => {
  it('declares the microphone wording for the permission prompt', () => {
    const app = JSON.parse(read('app.json')).expo;
    const plugin = app.plugins.find((p: unknown) => Array.isArray(p) && p[0] === 'expo-speech-recognition');
    expect(plugin?.[1]?.microphonePermission).toMatch(/talk to Fin/);
    expect(app.android.permissions).toContain('android.permission.RECORD_AUDIO');
    // It was blocked when nothing used the microphone; a blocked permission is stripped from the
    // manifest even when requested, and the mic would then be refused on every phone.
    expect(app.android.blockedPermissions ?? []).not.toContain('android.permission.RECORD_AUDIO');
  });
});

describe('amount colours', () => {
  const item = read('components', 'TransactionItem.tsx');
  const detail = read('app', 'transaction-detail.tsx');

  it('pending is yellow, money in green, money out the text colour', () => {
    expect(item).toContain("const amountColor = pending ? colors.warning : isCredit ? colors.credit : colors.foreground;");
    expect(detail).toMatch(/tone === 'pending' \? colors\.warning : incoming \? colors\.credit : colors\.foreground/);
  });
});

describe('the wallet panel on a card', () => {
  it('shows the Google Pay / Apple Pay brand mark, not a generic phone', () => {
    const card = read('app', 'card-detail.tsx');
    expect(card).toMatch(/FontAwesome5 brand name=\{Platform\.OS === 'ios' \? 'apple-pay' : 'google-pay'\}/);
    expect(card).not.toContain('<MenuIcon name="smartphone" />');
  });
});

beforeEach(() => vi.clearAllMocks());
