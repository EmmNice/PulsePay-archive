import type { SupportCategory, SupportIssue } from './supportLogic';

export interface SupportTopic {
  categoryId: string;
  categoryLabel: string;
  issueId: string;
  issueLabel: string;
  sensitive: boolean;
}

export function flattenTopics(categories: readonly SupportCategory[]): SupportTopic[] {
  const out: SupportTopic[] = [];
  for (const category of categories) {
    for (const issue of category.issues ?? []) {
      out.push({
        categoryId: category.id,
        categoryLabel: category.label,
        issueId: issue.id,
        issueLabel: issue.label,
        sensitive: issue.sensitive === true,
      });
    }
  }
  return out;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function scoreTopic(topic: SupportTopic, query: string): number {
  const terms = words(query);
  if (terms.length === 0) return 0;

  const issueWords = words(topic.issueLabel);
  const categoryWords = words(topic.categoryLabel);
  let total = 0;

  for (const term of terms) {
    let best = 0;
    for (const w of issueWords) {
      if (w === term) best = Math.max(best, 10);
      else if (w.startsWith(term)) best = Math.max(best, 6);
    }
    for (const w of categoryWords) {
      if (w === term) best = Math.max(best, 5);
      else if (w.startsWith(term)) best = Math.max(best, 3);
    }
    if (best === 0) return 0;
    total += best;
  }

  return total;
}

export const MAX_TOPIC_RESULTS = 8;

export const MIN_QUERY_LENGTH = 2;

export function searchTopics(
  categories: readonly SupportCategory[],
  query: string,
  limit: number = MAX_TOPIC_RESULTS,
): SupportTopic[] {
  const trimmed = query.trim();
  if (trimmed.length < MIN_QUERY_LENGTH) return [];

  const scored = flattenTopics(categories)
    .map((topic, order) => ({ topic, order, score: scoreTopic(topic, trimmed) }))
    .filter((x) => x.score > 0);

  scored.sort((a, b) => (b.score - a.score) || (a.order - b.order));
  return scored.slice(0, limit).map((x) => x.topic);
}

export const TOPIC_ICONS: Record<string, string> = {
  transfer: 'repeat',
  payment: 'zap',
  card: 'credit-card',
  wallet: 'dollar-sign',
  bills: 'file-text',
  account: 'user',
  kyc: 'shield',
  security: 'lock',
  other: 'help-circle',
};

export const FALLBACK_TOPIC_ICON = 'help-circle';

export function topicIcon(categoryId: string): string {
  return TOPIC_ICONS[categoryId] ?? FALLBACK_TOPIC_ICON;
}
