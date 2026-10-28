import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Feather } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useSystemColors } from '@/hooks/useSystemColors';
import { collectBuildInfo, runProbes, type BuildInfo } from '@/lib/diagnostics';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  classify,
  describeBundleAge,
  describeProbe,
  explanationFor,
  headlineFor,
  type ProbeResult,
  type Verdict,
} from '@/lib/diagnosticsLogic';

function Diagnostics() {
  const colors = useSystemColors();
  const [info, setInfo] = useState<BuildInfo | null>(null);
  const [probes, setProbes] = useState<ProbeResult[] | null>(null);
  const [running, setRunning] = useState(true);
  const [copied, setCopied] = useState(false);

  const run = useCallback(async () => {
    setRunning(true);
    setProbes(null);
    try {
      const [i, p] = await Promise.all([collectBuildInfo(), runProbes()]);
      setInfo(i);
      setProbes(p);
    } catch {
    } finally {
      setRunning(false);
    }
  }, []);

  useEffect(() => {
    void run();
  }, [run]);

  const verdict: Verdict = probes ? classify(probes) : 'unknown';
  const pinningOn = info?.pinningConfigured ?? false;

  const report = [
    'PulsePay connection diagnostics',
    info ? `app ${info.version} (build ${info.buildNumber}) ${info.platform} ${info.osVersion}` : 'build info unavailable',
    info ? `api ${info.apiBase}` : '',
    info ? `pinning configured=${info.pinningConfigured} result=${info.pinningResult}` : '',
    `verdict ${verdict}`,
    ...(probes ?? []).map(describeProbe),
  ]
    .filter(Boolean)
    .join('\n');

  const copy = async () => {
    try {
      await Clipboard.setStringAsync(report);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
    }
  };

  const tone =
    verdict === 'healthy' ? colors.success : verdict === 'unknown' ? colors.mutedForeground : colors.warning;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={styles.content}
    >
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} accessibilityLabel="Go back" testID="button-diagnostics-back">
          <Feather name="chevron-left" size={26} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.h1, { color: colors.foreground }]}>Connection check</Text>
      </View>

      {running ? (
        <View style={styles.centre}>
          <ActivityIndicator color={colors.primary} />
          <Text style={[styles.body, { color: colors.mutedForeground }]}>Testing the connection…</Text>
        </View>
      ) : (
        <>
          <View style={[styles.verdictBox, { borderColor: tone, backgroundColor: `${tone}12` }]}>
            <Text style={[styles.verdictTitle, { color: colors.foreground }]} testID="text-diagnostics-verdict">
              {headlineFor(verdict)}
            </Text>
            <Text style={[styles.body, { color: colors.mutedForeground }]}>
              {explanationFor(verdict, pinningOn)}
            </Text>
          </View>

          {}
          <Text style={[styles.h2, { color: colors.foreground }]}>Running code</Text>
          {info ? (
            (() => {
              const age = describeBundleAge(info);
              const tint =
                age.tone === 'ok'
                  ? colors.success
                  : age.tone === 'warn'
                    ? colors.warning
                    : colors.destructive;
              return (
                <View
                  style={[styles.verdict, { backgroundColor: `${tint}14`, borderColor: `${tint}44` }]}
                  testID="diagnostics-bundle-age"
                >
                  <Feather
                    name={age.tone === 'ok' ? 'check-circle' : 'alert-triangle'}
                    size={16}
                    color={tint}
                  />
                  <Text style={[styles.probeText, { color: colors.foreground }]} selectable>
                    {age.text}
                  </Text>
                </View>
              );
            })()
          ) : null}
          <Row
            label="Bundle published"
            value={info?.bundleCreatedAt ?? (info?.runningEmbeddedBundle ? 'never (built in)' : '—')}
            colors={colors}
            testID="text-diagnostics-bundle-date"
          />
          <Row label="Update channel" value={info?.updateChannel ?? '—'} colors={colors} testID="text-diagnostics-channel" />
          <Row label="Update runtime" value={info?.updateRuntimeVersion ?? '—'} colors={colors} />
          <Row label="Bundle id" value={info?.updateId ?? '(built in)'} colors={colors} />

          <Text style={[styles.h2, { color: colors.foreground }]}>This build</Text>
          <Row label="App version" value={info ? `${info.version} (build ${info.buildNumber})` : '—'} colors={colors} testID="text-diagnostics-build" />
          <Row label="API address" value={info?.apiBase ?? '—'} colors={colors} />
          <Row
            label="Certificate pinning"
            value={info ? (info.pinningConfigured ? 'ENABLED' : 'disabled') : '—'}
            colors={colors}
            testID="text-diagnostics-pinning"
          />
          <Row label="Pinning result" value={info?.pinningResult ?? '—'} colors={colors} />
          <Row label="Device" value={info ? `${info.platform} ${info.osVersion}` : '—'} colors={colors} />

          <Text style={[styles.h2, { color: colors.foreground }]}>What responded</Text>
          {(probes ?? []).map((p) => (
            <View key={p.url} style={[styles.probe, { borderColor: colors.border }]}>
              <Feather
                name={p.outcome.ok ? 'check-circle' : 'x-circle'}
                size={16}
                color={p.outcome.ok ? colors.success : colors.destructive}
              />
              <Text style={[styles.probeText, { color: colors.foreground }]} selectable>
                {describeProbe(p)}
              </Text>
            </View>
          ))}

          <TouchableOpacity
            onPress={copy}
            style={[styles.button, { backgroundColor: colors.primary }]}
            testID="button-diagnostics-copy"
          >
            <Text style={[styles.buttonText, { color: colors.primaryForeground }]}>
              {copied ? 'Copied' : 'Copy this report'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity onPress={run} style={styles.secondary} testID="button-diagnostics-rerun">
            <Text style={[styles.secondaryText, { color: colors.primary }]}>Run the check again</Text>
          </TouchableOpacity>

          <Text style={[styles.note, { color: colors.mutedForeground }]}>
            Nothing on this screen identifies you or your account, and no money can move from
            here. It is safe to share with support.
          </Text>
        </>
      )}
    </ScrollView>
  );
}

function Row({
  label,
  value,
  colors,
  testID,
}: {
  label: string;
  value: string;
  colors: ReturnType<typeof useSystemColors>;
  testID?: string;
}) {
  return (
    <View style={[styles.row, { borderColor: colors.border }]}>
      <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[styles.rowValue, { color: colors.foreground }]} selectable testID={testID}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: 20, paddingTop: 56, gap: 10, paddingBottom: 48 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 8 },
  h1: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 22 },
  h2: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 18, marginBottom: 2 },
  centre: { alignItems: 'center', justifyContent: 'center', gap: 12, paddingVertical: 60 },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },
  verdictBox: { borderWidth: 1, borderRadius: 14, padding: 14, gap: 6 },
  verdictTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 9,
  },
  rowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  rowValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, flexShrink: 1, textAlign: 'right' },
  probe: { flexDirection: 'row', gap: 8, alignItems: 'flex-start', borderWidth: 1, borderRadius: 10, padding: 10 },
  verdict: { flexDirection: 'row', gap: 8, alignItems: 'flex-start', borderWidth: 1, borderRadius: 12, padding: 12, marginBottom: 4 },
  probeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18, flexShrink: 1 },
  button: { marginTop: 20, paddingVertical: 15, borderRadius: 12, alignItems: 'center' },
  buttonText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  secondary: { paddingVertical: 12, alignItems: 'center' },
  secondaryText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  note: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17, textAlign: 'center', marginTop: 6 },
});

export default function DiagnosticsRoute() {
  return <Diagnostics key={useScreenInstance('/diagnostics')} />;
}
