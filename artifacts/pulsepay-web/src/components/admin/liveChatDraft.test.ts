import { describe, expect, it, vi } from "vitest";
import { staffDraftAfterEdit, tokenForStaffDraft } from "./liveChatDraft";

describe("staff logical reply identity", () => {
  it("reuses one token after an ambiguous response and clears only after confirmation", () => {
    const create = vi.fn().mockReturnValueOnce("draft-token-1").mockReturnValueOnce("draft-token-2");
    const first = tokenForStaffDraft(null, "I am checking", create);
    const ambiguousRetry = tokenForStaffDraft(first, "I am checking", create);
    expect(ambiguousRetry).toBe(first);
    expect(ambiguousRetry.token).toBe("draft-token-1");
    expect(create).toHaveBeenCalledTimes(1);

    const afterConfirmedSuccess = null;
    const nextLogicalReply = tokenForStaffDraft(afterConfirmedSuccess, "I am checking", create);
    expect(nextLogicalReply.token).toBe("draft-token-2");
  });

  it("keeps the token for equivalent text and drops it when the draft changes", () => {
    const pending = { text: "same", token: "stable" };
    expect(staffDraftAfterEdit(pending, " same ")).toBe(pending);
    expect(staffDraftAfterEdit(pending, "changed")).toBeNull();
  });
});
