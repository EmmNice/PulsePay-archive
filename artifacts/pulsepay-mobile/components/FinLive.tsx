import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Easing, Modal, Pressable, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { FinMark } from '@/components/brand/FinMark';
import { listen, requestMicPermission, stopListening, stopSpeaking } from '@/lib/finVoice';
import type { FinChatStatus } from '@workspace/fin-voice';
import { finStatusLine } from '@/lib/finAsk';

type Phase = 'listening' | 'thinking' | 'speaking' | 'paused' | 'error';

/**
 * Live ends by itself after this long with SILENCE: nothing heard from the customer. It is not a
 * limit on how long anyone may talk; every word heard restarts it. Voice assistants use the same
 * pattern: a no-input timeout of several seconds, and a short pause (here 1.6 s, set in
 * finVoice) to tell that a sentence has ended.
 */
export const LIVE_SILENCE_LIMIT_MS = 10_000;

const PHASE_LABEL: Record<Phase, string> = {
  listening: 'Listening…',
  thinking: 'Thinking…',
  speaking: 'Tap to interrupt',
  // Fin can be stopped while it is still working out the answer too.
  paused: 'Tap to talk',
  error: 'Tap to try again',
};

/**
 * Live voice conversation with Fin, PulsePay's financial assistant.
 *
 * A loop: listen to one sentence, send it to Fin, read the answer aloud, listen again. Tapping
 * the mark while Fin is speaking cuts it off and listens straight away, as in other voice
 * assistants. Everything said is also added to the Fin chat, so the conversation is on screen
 * afterwards. Fin never asks for a PIN, password or code by voice; anything that moves money
 * still appears in the chat to confirm.
 */
export function FinLive({
  visible,
  onClose,
  ask,
}: {
  visible: boolean;
  onClose: () => void;
  /**
   * Sends what the customer said to Fin, speaks the answer as it streams in, and resolves when Fin
   * has finished speaking. `onSpeaking` fires when sound starts; `onText` carries the answer so far.
   */
  ask: (
    text: string,
    hooks: { onSpeaking: () => void; onText: (text: string) => void; onStatus: (s: FinChatStatus) => void },
  ) => Promise<{ reply: string; cancelled: boolean }>;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [phase, setPhase] = useState<Phase>('paused');
  const [heard, setHeard] = useState('');
  const [reply, setReply] = useState('');
  const [error, setError] = useState<string | null>(null);
  /** Shown while Fin is thinking on a struggling connection. */
  const [netNote, setNetNote] = useState<string | null>(null);
  const open = useRef(false);
  const stopRef = useRef<() => void>(() => {});
  const pulse = useRef(new Animated.Value(0)).current;
  /*
   * The parent passes a new `ask` on every render (each message re-renders the Fin screen). Held
   * in a ref so the listening loop is not torn down and restarted each time, which is what made
   * Live start and stop on its own.
   */
  const askRef = useRef(ask);
  askRef.current = ask;

  useEffect(() => {
    const active = phase === 'listening' || phase === 'speaking';
    if (!active) {
      pulse.stopAnimation();
      pulse.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 700, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0, duration: 700, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [phase, pulse]);

  /*
   * Each listen-think-speak round is a "turn". Tapping the mark while Fin speaks starts a new turn;
   * the old one must then stop where it is, or it would open a second mic when its speech ended.
   */
  const turn = useRef(0);
  /** When the customer was last heard (or the wait began); Live ends after LIVE_SILENCE_LIMIT_MS of silence. */
  const waitingSince = useRef(0);
  const heardAnything = useRef(false);
  const silenceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const clearSilence = () => {
    if (silenceTimer.current) clearTimeout(silenceTimer.current);
    silenceTimer.current = null;
  };

  const endLive = useCallback(() => {
    clearSilence();
    turn.current++;
    open.current = false;
    stopListening();
    stopSpeaking();
    setPhase('paused');
    onCloseRef.current();
  }, []);

  const startListening = useCallback((fresh: boolean = true) => {
    if (!open.current) return;
    const myTurn = fresh ? ++turn.current : turn.current;
    stopSpeaking();
    setError(null);
    // Ten seconds of silence ends Live. Re-armed by every word heard, so talking never runs it out.
    const armSilence = () => {
      clearSilence();
      waitingSince.current = Date.now();
      silenceTimer.current = setTimeout(() => {
        if (open.current && turn.current === myTurn) endLive();
      }, LIVE_SILENCE_LIMIT_MS);
    };
    if (fresh) {
      setHeard('');
      heardAnything.current = false;
      armSilence();
    }
    setPhase('listening');
    let tappedToStop = false;
    stopRef.current = () => {
      tappedToStop = true;
      stop();
    };
    const stop = listen({
      onPartial: (t) => {
        if (t) {
          heardAnything.current = true;
          armSilence();
        }
        setHeard(t);
      },
      onError: (message) => {
        if (!open.current || turn.current !== myTurn) return;
        clearSilence();
        setError(message);
        setPhase('error');
      },
      onFinal: async (text) => {
        if (!open.current || turn.current !== myTurn) return;
        if (!text) {
          if (tappedToStop) {
            clearSilence();
            setPhase('paused');
            return;
          }
          // The phone's recogniser gives up after a few quiet seconds. Keep listening until there
          // have been 10 seconds of silence, so the customer has time to answer Fin.
          if (Date.now() - waitingSince.current < LIVE_SILENCE_LIMIT_MS) {
            startListening(false);
            return;
          }
          endLive();
          return;
        }
        clearSilence();
        setHeard(text);
        setReply('');
        setPhase('thinking');
        const mine = () => open.current && turn.current === myTurn;
        // Fin speaks as the answer streams in; the words appear as they are spoken.
        const answer = await askRef.current(text, {
          onSpeaking: () => {
            if (mine()) setPhase('speaking');
          },
          onText: (t) => {
            if (mine()) setReply(t);
          },
          onStatus: (s) => {
            if (mine()) setNetNote(s === 'connecting' ? null : finStatusLine(s));
          },
        }).catch(() => ({ reply: 'Sorry, I could not answer that just now. Please try again.', cancelled: false }));
        if (!mine()) return;
        setNetNote(null);
        if (!answer.cancelled) setReply(answer.reply);
        // Keep the conversation going hands-free, unless the customer closed it or interrupted.
        if (mine()) startListening(true);
      },
    });
  }, [endLive]);

  useEffect(() => {
    if (!visible) return;
    open.current = true;
    setReply('');
    setHeard('');
    void requestMicPermission().then((ok) => {
      if (!open.current) return;
      if (!ok) {
        setError('PulsePay needs microphone access to hear you. Turn it on in your phone settings.');
        setPhase('error');
        return;
      }
      startListening();
    });
    return () => {
      clearSilence();
      turn.current++;
      open.current = false;
      stopListening();
      stopSpeaking();
    };
  }, [visible, startListening]);

  const onOrbPress = () => {
    if (phase === 'listening') {
      stopRef.current();
      return;
    }
    // Tapping while Fin is still working stops that question and listens again (startListening stops
    // Fin, which also cancels the request on its way).
    startListening();
  };

  const close = () => {
    clearSilence();
    turn.current++;
    open.current = false;
    stopListening();
    stopSpeaking();
    setPhase('paused');
    onClose();
  };

  const scale = pulse.interpolate({ inputRange: [0, 1], outputRange: [1, phase === 'speaking' ? 1.12 : 1.06] });
  const halo = pulse.interpolate({ inputRange: [0, 1], outputRange: [0.18, 0.35] });

  return (
    <Modal visible={visible} animationType="fade" onRequestClose={close} statusBarTranslucent>
      <View style={[styles.screen, { backgroundColor: colors.background, paddingTop: insets.top + 12, paddingBottom: insets.bottom + 24 }]}>
        <View style={styles.top}>
          <Text style={[styles.title, { color: colors.foreground }]}>Fin Live</Text>
          <Text style={[styles.sub, { color: colors.mutedForeground }]}>Your financial assistant</Text>
        </View>

        <View style={styles.middle}>
          <Pressable
            onPress={onOrbPress}
            accessibilityRole="button"
            accessibilityLabel={PHASE_LABEL[phase]}
            testID="fin-live-orb"
          >
            <Animated.View style={[styles.halo, { backgroundColor: colors.primaryFill, opacity: halo, transform: [{ scale }] }]} />
            <Animated.View style={[styles.orb, { backgroundColor: colors.primaryFill, transform: [{ scale }] }]}>
              {phase === 'listening' ? (
                <Feather name="mic" size={44} color={colors.primaryForeground} />
              ) : (
                <View style={{ opacity: phase === 'thinking' ? 0.6 : 1 }}>
                  <FinMark size={56} variant="line" color={colors.primaryForeground} />
                </View>
              )}
            </Animated.View>
          </Pressable>
          <Text style={[styles.phase, { color: colors.foreground }]} testID="fin-live-phase">
            {PHASE_LABEL[phase]}
          </Text>
          <View style={styles.captions}>
            {netNote && phase === 'thinking' ? (
              <Text style={[styles.heard, { color: colors.mutedForeground }]} testID="fin-live-network">
                {netNote}
              </Text>
            ) : null}
            {heard ? (
              <Text style={[styles.heard, { color: colors.mutedForeground }]} numberOfLines={3}>
                “{heard}”
              </Text>
            ) : null}
            {error ? (
              <Text style={[styles.reply, { color: colors.destructive }]}>{error}</Text>
            ) : reply && phase !== 'listening' ? (
              // The full answer, scrollable, rather than six lines cut off with "…".
              <ScrollView style={styles.replyScroll} contentContainerStyle={styles.replyContent} testID="fin-live-reply">
                <Text style={[styles.reply, { color: colors.foreground }]}>{reply}</Text>
              </ScrollView>
            ) : null}
          </View>
        </View>

        <View style={styles.bottom}>
          <Text style={[styles.note, { color: colors.mutedForeground }]}>
            Never say your PIN, password or codes. Anything that moves money appears in the chat to confirm.
          </Text>
          <TouchableOpacity
            onPress={close}
            style={[styles.end, { backgroundColor: colors.destructive }]}
            accessibilityRole="button"
            accessibilityLabel="End voice conversation"
            testID="fin-live-end"
          >
            <Feather name="x" size={26} color="#FFFFFF" />
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const ORB = 132;

const styles = StyleSheet.create({
  screen: { flex: 1, paddingHorizontal: 28, justifyContent: 'space-between' },
  top: { alignItems: 'center', gap: 4 },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  middle: { alignItems: 'center', gap: 22 },
  halo: { position: 'absolute', width: ORB + 56, height: ORB + 56, borderRadius: (ORB + 56) / 2, left: -28, top: -28 },
  orb: { width: ORB, height: ORB, borderRadius: ORB / 2, alignItems: 'center', justifyContent: 'center' },
  phase: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16, marginTop: 18 },
  captions: { minHeight: 140, alignItems: 'center', gap: 12 },
  heard: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  replyScroll: { maxHeight: 220, alignSelf: 'stretch' },
  replyContent: { alignItems: 'center', paddingBottom: 4 },
  reply: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16, textAlign: 'center', lineHeight: 23 },
  bottom: { alignItems: 'center', gap: 18 },
  note: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, textAlign: 'center', lineHeight: 17 },
  end: { width: 64, height: 64, borderRadius: 32, alignItems: 'center', justifyContent: 'center' },
});
