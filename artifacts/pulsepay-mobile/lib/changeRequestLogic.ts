import { requestPayload, type ChangeRequestDraft, type CurrentDetails } from "@workspace/change-requests";

/*
 * The rules for a profile change request live in @workspace/change-requests, shared with web. This file
 * adds only how mobile uploads the supporting document: React Native passes a `{ uri, name, type }`
 * descriptor, which its FormData accepts in place of a Blob.
 */
export * from "@workspace/change-requests";

export function requestFormData(
  draft: ChangeRequestDraft,
  current: CurrentDetails,
  document: { uri: string; name: string; type: string },
  documentType: string,
  authorisationLetter?: { uri: string; name: string; type: string } | null,
): FormData {
  const { changes, reason } = requestPayload(draft, current);
  const form = new FormData();
  form.append("changes", JSON.stringify(changes));
  form.append("reason", reason);
  form.append("documentType", documentType);
  form.append("document", document as unknown as Blob);
  if (authorisationLetter) {
    form.append("authorisationLetter", authorisationLetter as unknown as Blob);
  }
  return form;
}
