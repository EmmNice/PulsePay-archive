export const MERGE_TAGS = ["first_name", "last_name", "email"] as const;
export type MergeTag = (typeof MERGE_TAGS)[number];

export interface MergeTagValues {
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
}

export const MERGE_TAG_FALLBACKS: Record<MergeTag, string> = {
  first_name: "there",
  last_name: "",
  email: "",
};

export function applyMergeTags(text: string, values: MergeTagValues): string {
  return String(text ?? "").replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (whole, rawTag: string) => {
    const tag = rawTag.toLowerCase() as MergeTag;
    if (!(MERGE_TAGS as readonly string[]).includes(tag)) {
      return whole;
    }

    const raw =
      tag === "first_name"
        ? values.firstName
        : tag === "last_name"
          ? values.lastName
          : values.email;

    const value = String(raw ?? "").trim();
    return value.length > 0 ? value : MERGE_TAG_FALLBACKS[tag];
  });
}

export function usesMergeTags(text: string): boolean {
  return /\{\{\s*[a-z_]+\s*\}\}/i.test(String(text ?? ""));
}

export const PREVIEW_MERGE_VALUES: MergeTagValues = {
  firstName: "Ada",
  lastName: "Okoro",
  email: "ada@example.com",
};
