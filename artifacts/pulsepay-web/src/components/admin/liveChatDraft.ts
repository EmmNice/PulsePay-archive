export interface PendingStaffDraft {
  text: string;
  token: string;
}

export function tokenForStaffDraft(
  pending: PendingStaffDraft | null,
  text: string,
  createToken: () => string,
): PendingStaffDraft {
  return pending?.text === text ? pending : { text, token: createToken() };
}

export function staffDraftAfterEdit(
  pending: PendingStaffDraft | null,
  nextText: string,
): PendingStaffDraft | null {
  return pending && pending.text === nextText.trim() ? pending : null;
}
