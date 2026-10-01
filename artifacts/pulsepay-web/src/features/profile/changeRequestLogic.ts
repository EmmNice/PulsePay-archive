import {
  DOCUMENT_ACCEPTED_EXTENSIONS,
  requestPayload,
  type ChangeRequestDraft,
  type CurrentDetails,
} from "@workspace/change-requests";

/*
 * The rules for a profile change request live in @workspace/change-requests, shared with mobile. This
 * file adds only what is web's own: the file picker's `accept` attribute, and uploading a browser File.
 */
export * from "@workspace/change-requests";

export const DOCUMENT_ACCEPT_ATTRIBUTE = DOCUMENT_ACCEPTED_EXTENSIONS.join(",");

export function requestFormData(
  draft: ChangeRequestDraft,
  current: CurrentDetails,
  document: File,
  documentType: string,
  authorisationLetter?: File | null,
): FormData {
  const { changes, reason } = requestPayload(draft, current);
  const form = new FormData();
  form.append("changes", JSON.stringify(changes));
  form.append("reason", reason);
  form.append("documentType", documentType);
  form.append("document", document);
  if (authorisationLetter) form.append("authorisationLetter", authorisationLetter);
  return form;
}
