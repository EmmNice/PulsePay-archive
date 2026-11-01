import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { QUICK_HELP } from '@/lib/supportQuickHelp';

/** FAQs only: questions and their answers, with a search. */
export default function FaqsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  const items = q
    ? QUICK_HELP.filter((i) => i.question.toLowerCase().includes(q) || i.answer.toLowerCase().includes(q))
    : QUICK_HELP;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="FAQs" />
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 24 }]} keyboardShouldPersistTaps="handled">
        <View style={[styles.search, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Feather name="search" size={16} color={colors.mutedForeground} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search for help"
            placeholderTextColor={colors.mutedForeground}
            style={[styles.searchInput, { color: colors.foreground }]}
            testID="faqs-search"
          />
        </View>
        {items.length === 0 ? (
          <Text style={[styles.empty, { color: colors.mutedForeground }]}>Nothing matches “{query.trim()}”.</Text>
        ) : null}
        {items.map((item) => {
          const expanded = open === item.id;
          return (
            <TouchableOpacity
              key={item.id}
              onPress={() => setOpen(expanded ? null : item.id)}
              style={[styles.item, { borderBottomColor: colors.border }]}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              testID={`faq-${item.id}`}
            >
              <View style={styles.row}>
                <Text style={[styles.question, { color: colors.foreground }]}>{item.question}</Text>
                <Feather name={expanded ? 'chevron-up' : 'chevron-down'} size={18} color={colors.mutedForeground} />
              </View>
              {expanded ? <Text style={[styles.answer, { color: colors.mutedForeground }]}>{item.answer}</Text> : null}
            </TouchableOpacity>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 8 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, paddingHorizontal: 12, height: 46, marginBottom: 8 },
  searchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },
  empty: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, paddingVertical: 16 },
  item: { paddingVertical: 16, borderBottomWidth: StyleSheet.hairlineWidth, gap: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  question: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  answer: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 21 },
});
