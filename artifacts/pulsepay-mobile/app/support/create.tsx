import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SUPPORT_CATEGORIES } from '@/lib/dashboardQueries';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { Button } from '@/components/Button';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { api, ApiError, formatNaira } from '@/lib/api';
import { classifyTransaction, parseAmount } from '@/lib/transactionsLogic';
import {
  issueIsSensitive,
  validateTicketDraft,
  type SupportCategory,
  type SupportTicket,
} from '@/lib/supportLogic';
import type { Transaction } from '@/lib/types';

export default function CreateTicketScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  /*
   * `category` and `issue` arrive from the help screen's topic grid and search results, so a
   * customer who tapped "Transfer failed but I was debited" lands on the description field with
   * both already chosen. Without them every case started as an unclassified blank form, and the
   * quickest path through it was to leave the category as whatever was first.
   */
  const { transactionId, category: presetCategory, issue: presetIssue } =
    useLocalSearchParams<{ transactionId?: string; category?: string; issue?: string }>();

  const txId = transactionId ? Number(transactionId) : NaN;
  const hasTransaction = Number.isFinite(txId) && txId > 0;

  const txQ = useQuery({
    queryKey: ['transaction', String(txId)],
    queryFn: () => api.get<Transaction>(`/api/transactions/${txId}`),
    enabled: hasTransaction,
    retry: 1,
  });

  const taxonomyQ = useQuery({
    /*
     * The same spec the help screen reads, so both share one cache entry and one allowlist key.
     * See lib/dashboardQueries.ts — a hardcoded key that drifted would silently stop this
     * persisting to disk, and the only symptom would be a slower screen.
     */
    queryKey: [...SUPPORT_CATEGORIES.key],
    queryFn: () => api.get<{ categories: SupportCategory[] }>(SUPPORT_CATEGORIES.path),
    staleTime: SUPPORT_CATEGORIES.staleTime,
    retry: 1,
  });
  const categories = useMemo(() => taxonomyQ.data?.categories ?? [], [taxonomyQ.data]);

  /*
   * An explicit choice from the help screen wins over the transaction guess: the customer
   * picked that topic, whereas 'transfer' is only what a transaction complaint usually is.
   * Either way the chips below stay editable.
   */
  const [categoryId, setCategoryId] = useState(
    presetCategory || (hasTransaction ? 'transfer' : ''),
  );
  const [issueId, setIssueId] = useState(presetIssue ?? '');
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  /*
   * When the customer arrived having already tapped a category on the support
   * centre's topic grid, DON'T make them pick it again — that re-showing of the
   * whole grid with their choice highlighted was reported as a pointless
   * duplicate step. Start with the picker collapsed and jump straight to the
   * issues, with a "Change" affordance for the rare re-pick. With no preset (e.g.
   * the "More" tile) the picker opens as before.
   */
  const [pickingCategory, setPickingCategory] = useState(!presetCategory);

  const category = categories.find((c) => c.id === categoryId);
  const issues = category?.issues ?? [];
  const sensitive = issueIsSensitive(category, issueId);
  const validation = validateTicketDraft({ category: categoryId, issueType: issueId, description });

  const create = useMutation({
    mutationFn: () =>
      api.post<SupportTicket>('/api/support/tickets', {
        category: categoryId,
        issueType: issueId,
        description: description.trim(),
        subject: subject.trim() || undefined,
        ...(hasTransaction ? { transactionId: txId } : {}),
      }),
    onSuccess: (ticket) => {
      qc.invalidateQueries({ queryKey: ['support', 'tickets'] });
      // Replace so back does not return to the form of a case already opened.
      router.replace({ pathname: '/support/[reference]', params: { reference: ticket.reference } });
    },
    onError: (e) => {
      setError(e instanceof ApiError ? e.message : 'Could not create your ticket. Please try again.');
    },
  });

  const tx = txQ.data;
  const txMeta = tx ? classifyTransaction(tx) : null;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Report an issue" />
      <KeyboardAwareScrollViewCompat
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
          <Text style={[styles.intro, { color: colors.mutedForeground }]}>
            Tell us what happened and we'll open a case you can track.
          </Text>

          {/* Attached transaction */}
          {hasTransaction && (
            <View style={[styles.attached, { backgroundColor: colors.card, borderColor: colors.border }]}>
              {txQ.isLoading ? (
                <ActivityIndicator color={colors.primary} />
              ) : (
                <View style={styles.attachedRow}>
                  <View style={[styles.attachedIcon, { backgroundColor: `${colors.primary}18` }]}>
                    <Feather name="shield" size={16} color={colors.primary} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.attachedTitle, { color: colors.foreground }]}>
                      Attached to this report
                    </Text>
                    <Text style={[styles.attachedMeta, { color: colors.mutedForeground }]}>
                      {txMeta?.label ?? 'Transaction'}
                      {tx ? ` · ${formatNaira(parseAmount(tx.amount))}` : ''}
                      {tx?.status ? ` · ${tx.status}` : ''}
                    </Text>
                    {tx?.walletTransactionReference && (
                      <Text style={[styles.attachedRef, { color: colors.mutedForeground }]}>
                        {tx.walletTransactionReference}
                      </Text>
                    )}
                    <Text style={[styles.attachedHint, { color: colors.mutedForeground }]}>
                      You don't need to retype these details — we've already got them.
                    </Text>
                  </View>
                </View>
              )}
            </View>
          )}

          {/* Category */}
          {taxonomyQ.isLoading ? (
            <ActivityIndicator style={{ marginVertical: 12 }} color={colors.primary} />
          ) : pickingCategory || !category ? (
            <>
              <Text style={[styles.fieldLabel, { color: colors.foreground }]}>What is this about?</Text>
              <View style={styles.categoryGrid}>
                {categories.map((c) => {
                  const active = categoryId === c.id;
                  return (
                    <TouchableOpacity
                      key={c.id}
                      onPress={() => {
                        setCategoryId(c.id);
                        setIssueId('');
                        // Chosen — collapse straight to the issues, no confirm step.
                        setPickingCategory(false);
                      }}
                      style={[
                        styles.categoryChip,
                        {
                          borderColor: active ? colors.primary : colors.border,
                          backgroundColor: active ? `${colors.primary}14` : colors.card,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.categoryText,
                          {
                            color: active ? colors.foreground : colors.mutedForeground,
                            fontFamily: active
                              ? 'PlusJakartaSans_600SemiBold'
                              : 'PlusJakartaSans_500Medium',
                          },
                        ]}
                      >
                        {c.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </>
          ) : (
            /* Collapsed: the category is already chosen, so just name it with a way back. */
            <View style={[styles.selectedCategory, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.selectedCategoryLabel, { color: colors.mutedForeground }]}>About</Text>
                <Text style={[styles.selectedCategoryValue, { color: colors.foreground }]}>{category.label}</Text>
              </View>
              <TouchableOpacity
                onPress={() => setPickingCategory(true)}
                accessibilityRole="button"
                testID="support-change-category"
              >
                <Text style={[styles.changeLink, { color: colors.primary }]}>Change</Text>
              </TouchableOpacity>
            </View>
          )}
          {category?.hint && (
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>{category.hint}</Text>
          )}

          {/* Issue */}
          {category && (
            <>
              <Text style={[styles.fieldLabel, { color: colors.foreground, marginTop: 6 }]}>
                What went wrong?
              </Text>
              <View style={styles.issueList}>
                {issues.map((i) => {
                  const active = issueId === i.id;
                  return (
                    <TouchableOpacity
                      key={i.id}
                      onPress={() => setIssueId(i.id)}
                      style={[
                        styles.issueRow,
                        {
                          borderColor: active ? colors.primary : colors.border,
                          backgroundColor: active ? `${colors.primary}14` : colors.card,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.issueText,
                          {
                            color: active ? colors.foreground : colors.mutedForeground,
                            fontFamily: active
                              ? 'PlusJakartaSans_600SemiBold'
                              : 'PlusJakartaSans_500Medium',
                          },
                        ]}
                      >
                        {i.label}
                      </Text>
                      {active && <Feather name="check" size={16} color={colors.primary} />}
                    </TouchableOpacity>
                  );
                })}
              </View>
            </>
          )}

          {/* Sensitive notice */}
          {issueId !== '' && sensitive && (
            <View style={[styles.sensitive, { borderColor: `${colors.primary}40`, backgroundColor: `${colors.primary}10` }]}>
              <Feather name="shield" size={16} color={colors.primary} />
              <Text style={[styles.sensitiveText, { color: colors.foreground }]}>
                {/*
                  Short, on request: "remove, just say your ticket has been passed to support.
                  Simple, no long talk."

                  Present tense rather than the past tense asked for, and that is the one liberty
                  taken: this banner is on the FORM, before anything has been submitted. "Your
                  ticket has been passed to support" here would be telling the customer something
                  had happened when they have not yet typed their problem. The past-tense line is
                  the right sentence in the wrong place — so it now appears on the confirmation
                  after submit, where it is true.
                */}
                This goes straight to our support team.
              </Text>
            </View>
          )}

          {/* Subject + description */}
          {issueId !== '' && (
            <>
              <Text style={[styles.fieldLabel, { color: colors.foreground, marginTop: 6 }]}>
                Subject <Text style={{ color: colors.mutedForeground }}>(optional)</Text>
              </Text>
              <TextInput
                value={subject}
                onChangeText={setSubject}
                placeholder="A short summary"
                placeholderTextColor={colors.mutedForeground}
                maxLength={120}
                style={[styles.input, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }]}
              />

              <Text style={[styles.fieldLabel, { color: colors.foreground, marginTop: 6 }]}>
                What happened?
              </Text>
              <TextInput
                value={description}
                onChangeText={setDescription}
                placeholder="Tell us what you were doing and what went wrong. Include anything you think might help."
                placeholderTextColor={colors.mutedForeground}
                multiline
                textAlignVertical="top"
                style={[
                  styles.textarea,
                  { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground },
                ]}
              />
              <Text style={[styles.counter, { color: colors.mutedForeground }]}>
                {validation.descriptionLongEnough
                  ? `${validation.descriptionLength} characters`
                  : 'A little more detail helps us resolve this faster.'}
              </Text>

              {error && <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>}

              <Button
                title="Submit report"
                onPress={() => {
                  setError(null);
                  create.mutate();
                }}
                loading={create.isPending}
                disabled={!validation.valid || create.isPending}
                style={{ marginTop: 12 }}
              />
              <Text style={[styles.footNote, { color: colors.mutedForeground }]}>
                Never share your PIN, password or one-time codes. PulsePay staff will never ask for
                them.
              </Text>
            </>
          )}
      </KeyboardAwareScrollViewCompat>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 4, gap: 10 },
  intro: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
  attached: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14 },
  attachedRow: { flexDirection: 'row', gap: 12 },
  attachedIcon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  attachedTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  attachedMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  attachedRef: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 3 },
  attachedHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 6 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  categoryGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  categoryChip: {
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    minWidth: '47%',
    flexGrow: 1,
  },
  categoryText: { fontSize: 13.5 },
  selectedCategory: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  selectedCategoryLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  selectedCategoryValue: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, marginTop: 1 },
  changeLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17 },
  issueList: { gap: 8 },
  issueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    gap: 8,
  },
  issueText: { flex: 1, fontSize: 13.5 },
  sensitive: {
    flexDirection: 'row',
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    padding: 12,
  },
  sensitiveText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  input: {
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    height: 48,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
  },
  textarea: {
    borderWidth: 1.5,
    borderRadius: 12,
    padding: 14,
    minHeight: 120,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
  },
  counter: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  footNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, textAlign: 'center', lineHeight: 17, marginTop: 8 },
});
