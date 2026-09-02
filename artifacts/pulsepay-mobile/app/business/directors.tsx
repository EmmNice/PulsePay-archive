import { useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { SelectField } from '@/components/SelectField';
import { DateField } from '@/components/DateField';
import { directorName, validateDirector, type DirectorDraft } from '@/lib/business';
import { useBusinessDraft } from './_layout';

const emptyDirector = (): DirectorDraft => ({
  firstName: '',
  lastName: '',
  otherNames: '',
  address: '',
  gender: '',
  dateOfBirth: '',
  email: '',
  phoneNo: '',
  bankVerificationNumber: '',
  role: '',
});

/**
 * Step 2 — directors.
 *
 * ## Why each director needs this much
 *
 * 9PSB's `CorporateMember` marks firstName, lastName, address, gender,
 * dateOfBirth, email, phoneNo and bankVerificationNumber all mandatory. Their
 * rejection for a missing one is a generic "Validation failed" that names no
 * field, so collecting less here does not save the customer anything — it moves
 * the failure to a point where nobody can explain it.
 *
 * ## About the BVN
 *
 * A director's BVN is as sensitive as the account holder's, and the director never
 * signed up here — they cannot consent through us. It is held in memory only while
 * this form is open, sent once, and encrypted server-side with the same AES-256-GCM
 * helper that protects the account holder's own BVN. It is never written to this
 * phone's storage, and every screen that reads an application back shows only the
 * last four digits.
 */
export default function BusinessDirectorsScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { draft, update } = useBusinessDraft();

  const [editing, setEditing] = useState<DirectorDraft | null>(
    draft.directors.length === 0 ? emptyDirector() : null,
  );
  const [editIndex, setEditIndex] = useState<number | null>(null);
  const [error, setError] = useState<{ field: string; message: string } | null>(null);

  const errFor = (field: string) => (error?.field === field ? error.message : undefined);
  const patch = (p: Partial<DirectorDraft>) => setEditing((d) => (d ? { ...d, ...p } : d));

  const save = () => {
    if (!editing) return;
    const problem = validateDirector(editing);
    setError(problem);
    if (problem) return;

    const bvn = editing.bankVerificationNumber.replace(/\D/g, '');
    const clash = draft.directors.findIndex(
      (d, i) => i !== editIndex && d.bankVerificationNumber.replace(/\D/g, '') === bvn,
    );
    if (clash > -1) {
      // A BVN identifies one human, so this is nearly always a copy-paste while
      // filling in the second director. 9PSB would reject the whole bundle for it
      // without saying which two collided.
      setError({
        field: 'bankVerificationNumber',
        message: `This BVN is already used by ${directorName(draft.directors[clash]) || `director ${clash + 1}`}.`,
      });
      return;
    }

    const next = [...draft.directors];
    if (editIndex === null) next.push(editing);
    else next[editIndex] = editing;
    update({ directors: next });
    setEditing(null);
    setEditIndex(null);
  };

  const remove = (index: number) => {
    update({ directors: draft.directors.filter((_, i) => i !== index) });
  };

  const maxDob = new Date(Date.now() - 18 * 365.25 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Directors" subtitle="Step 2 of 3 · Who runs the business" />

      <ScrollView
        contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {draft.directors.length > 0 ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>
              {draft.directors.length} added
            </Text>
            {draft.directors.map((d, i) => (
              <View
                key={`${d.bankVerificationNumber}-${i}`}
                style={[
                  styles.row,
                  i === draft.directors.length - 1
                    ? null
                    : { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                ]}
              >
                <View style={styles.flex}>
                  <Text style={[styles.rowTitle, { color: colors.foreground }]}>{directorName(d)}</Text>
                  <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>
                    {d.role ? `${d.role} · ` : ''}BVN •••••••{d.bankVerificationNumber.replace(/\D/g, '').slice(-4)}
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => { setEditing(d); setEditIndex(i); setError(null); }}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={`Edit ${directorName(d)}`}
                >
                  <Feather name="edit-2" size={16} color={colors.primary} />
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => remove(i)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${directorName(d)}`}
                >
                  <Feather name="trash-2" size={16} color={colors.destructive} />
                </TouchableOpacity>
              </View>
            ))}
          </View>
        ) : null}

        {editing ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>
              {editIndex === null ? 'Add a director' : `Edit director ${editIndex + 1}`}
            </Text>

            <FormInput
              label="First name"
              value={editing.firstName}
              onChangeText={(firstName) => patch({ firstName })}
              autoCapitalize="words"
              error={errFor('firstName')}
            />
            <FormInput
              label="Last name"
              value={editing.lastName}
              onChangeText={(lastName) => patch({ lastName })}
              autoCapitalize="words"
              error={errFor('lastName')}
            />
            <FormInput
              label="Middle name (optional)"
              value={editing.otherNames ?? ''}
              onChangeText={(otherNames) => patch({ otherNames })}
              autoCapitalize="words"
            />
            <SelectField
              label="Gender"
              value={editing.gender}
              options={[
                { value: 'male', label: 'Male' },
                { value: 'female', label: 'Female' },
              ]}
              onChange={(gender) => patch({ gender })}
              error={errFor('gender')}
            />
            <DateField
              label="Date of birth"
              value={editing.dateOfBirth}
              max={maxDob}
              onChange={(dateOfBirth) => patch({ dateOfBirth })}
            />
            {errFor('dateOfBirth') ? (
              <Text style={[styles.error, { color: colors.destructive }]}>{errFor('dateOfBirth')}</Text>
            ) : null}
            <FormInput
              label="Home address"
              value={editing.address}
              onChangeText={(address) => patch({ address })}
              placeholder="Street, city, state"
              error={errFor('address')}
            />
            <FormInput
              label="Email"
              value={editing.email}
              onChangeText={(email) => patch({ email })}
              keyboardType="email-address"
              autoCapitalize="none"
              error={errFor('email')}
            />
            <FormInput
              label="Phone"
              value={editing.phoneNo}
              onChangeText={(phoneNo) => patch({ phoneNo })}
              keyboardType="phone-pad"
              placeholder="0801 234 5678"
              error={errFor('phoneNo')}
            />
            <FormInput
              label="BVN"
              value={editing.bankVerificationNumber}
              // Digits only at the source, same as the individual KYC BVN field.
              onChangeText={(v) => patch({ bankVerificationNumber: v.replace(/\D/g, '').slice(0, 11) })}
              keyboardType="number-pad"
              maxLength={11}
              placeholder="11 digits"
              error={errFor('bankVerificationNumber')}
            />
            <FormInput
              label="Role (optional)"
              value={editing.role ?? ''}
              onChangeText={(role) => patch({ role })}
              placeholder="e.g. Managing Director"
              autoCapitalize="words"
            />

            <Text style={[styles.privacy, { color: colors.mutedForeground }]}>
              This BVN is encrypted as soon as it reaches us and is never stored on your phone. Only the last four
              digits are ever shown again.
            </Text>

            <Button title={editIndex === null ? 'Add director' : 'Save changes'} size="sm" onPress={save} />
            {draft.directors.length > 0 ? (
              <Button
                title="Cancel"
                variant="ghost"
                size="sm"
                onPress={() => { setEditing(null); setEditIndex(null); setError(null); }}
              />
            ) : null}
          </View>
        ) : (
          <Button
            title="Add another director"
            variant="outline"
            size="sm"
            onPress={() => { setEditing(emptyDirector()); setEditIndex(null); setError(null); }}
          />
        )}

        {draft.directors.length > 0 && !editing ? (
          <Button title="Continue to review" onPress={() => router.push('/business/review')} />
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  flex: { flex: 1 },
  card: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 14,
    overflow: 'hidden',
  },
  sectionLabel: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11.5,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 13 },
  rowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  rowSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, marginTop: -6 },
  privacy: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17 },
});
