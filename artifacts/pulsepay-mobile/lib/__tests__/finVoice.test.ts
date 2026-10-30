import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf8');

// A build without the speech modules: the probe finds nothing.
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('expo-file-system/legacy', () => ({ cacheDirectory: '/tmp/', writeAsStringAsync: vi.fn(), deleteAsync: vi.fn() }));
vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
const store = new Map<string, string>();
vi.mock('@/lib/secureStorage', () => ({
  PREFERENCE_KEYS: { finVoice: '@pulsepay_fin_voice' },
  preferenceStore: {
    get: async (k: string) => store.get(k) ?? null,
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
});

describe('the speech libraries never load on a build that lacks them', () => {
  it('guards the audio player the same way', () => {
    const src = read('lib', 'finVoice.ts');
    expect(src).toContain("requireOptionalNativeModule('ExpoAudio')");
    expect(src).not.toMatch(/^import .* from 'expo-audio'/m);
  });

  it("uses Fin's server voice first and the phone's voice only as a fallback", () => {
    const src = read('lib', 'finVoice.ts');
    expect(src).toContain("'/api/ai/fin/speech'");
    expect(src).toMatch(/if \(await speakWithFinVoice\(text, generation\)\) return;/);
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
    expect(fin).toContain('...(opts.voice ? { voice: true } : {})');
    expect(fin).toContain("sendMessage(t, { voice: true })");
    expect(fin).toContain('ask={(text) => sendMessage(text, { voice: true })}');
  });

  it('uses Fin\'s own endpoint, not the support chat', () => {
    expect(fin).toContain("'/api/ai/money-chat'");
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
    expect(live).toContain('await askRef.current(text)');
    expect(live).not.toMatch(/\}, \[ask\]\);/);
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
