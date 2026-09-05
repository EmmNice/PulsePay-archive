/**
 * Where a customer can fetch the proof of a name correction from, and what to promise them.
 *
 * ## Why the sources are computed rather than listed
 *
 * A PDF cannot be chosen with `expo-image-picker`. Picking an arbitrary file needs
 * `expo-document-picker`, which is a **native** module — so it does not exist on any
 * installed binary until a new APK/IPA is built, and code that imports it cannot run over
 * the air. `nativeBinaryContract.ts` explains what that cost the last time it was ignored:
 * an OTA referencing three absent modules crashed on launch, and the rollback discarded every
 * update, reverting the owner's phone to a months-old bundle.
 *
 * So the source list is derived from `MODULES_IN_BINARY` — the same contract that governs OTA
 * safety — instead of being hardcoded. The "Files" option and the PDF promise appear exactly
 * when the module is genuinely present, which means the build commit that adds it does not
 * also have to remember to update the copy. Getting those two out of step is how a screen ends
 * up offering a format it cannot accept.
 *
 * ## What is deliberately NOT here
 *
 * The `expo-document-picker` import. See `DEFERRED_UNTIL_NATIVE_BUILD` in
 * `nativeBinaryContract.ts` — a lazy `require` in a `try`/`catch` is not sufficient, because
 * the reference is in the bundle either way, and the bundle is what fails. Everything except
 * that one line is written and tested below, so the build commit is a small, obvious diff.
 */
import { MODULES_IN_BINARY } from './nativeBinaryContract';

export type ProofSourceId = 'camera' | 'library' | 'files';

export interface ProofSource {
  id: ProofSourceId;
  /** The button label. */
  label: string;
  /** The `Feather` glyph the screen renders. */
  icon: 'camera' | 'image' | 'file-text';
  /** The native module this source needs, or null when it needs nothing new. */
  requires: string | null;
}

const ALL_SOURCES: readonly ProofSource[] = [
  { id: 'camera', label: 'Take a photo', icon: 'camera', requires: null },
  { id: 'library', label: 'Choose a photo', icon: 'image', requires: null },
  /*
   * The PDF path. `requires` is what keeps it honest: it is filtered out until the module is
   * in the binary, so it cannot be offered on a build that would crash reaching for it.
   */
  { id: 'files', label: 'Choose a file', icon: 'file-text', requires: 'expo-document-picker' },
];

/**
 * The sources this build can actually offer.
 *
 * Takes the module list as an argument rather than closing over the import so the "after the
 * next build" behaviour is testable today — otherwise the PDF path could only be verified by
 * shipping it, which is the opposite of what this file is for.
 */
export function availableProofSources(
  modulesInBinary: readonly string[] = MODULES_IN_BINARY,
): ProofSource[] {
  return ALL_SOURCES.filter((s) => !s.requires || modulesInBinary.includes(s.requires));
}

/** Whether this build can accept a PDF, i.e. whether anything can produce one. */
export function canAttachPdf(modulesInBinary: readonly string[] = MODULES_IN_BINARY): boolean {
  return availableProofSources(modulesInBinary).some((s) => s.id === 'files');
}

/**
 * The formats line under the picker.
 *
 * Derived, not written twice. Promising PDF on a build whose only sources are the camera and
 * the photo library is a dead end: the customer reads "PDF", looks for a way to attach one,
 * and there isn't one. Web says PDF because web has a file input.
 */
export function proofFormatsNote(
  modulesInBinary: readonly string[] = MODULES_IN_BINARY,
): string {
  return canAttachPdf(modulesInBinary) ? 'PNG, JPG, PDF (Max 5MB)' : 'PNG or JPG (Max 5MB)';
}

/** The subtext describing where the proof can come from — same reason as above. */
export function proofSourcesNote(
  modulesInBinary: readonly string[] = MODULES_IN_BINARY,
): string {
  return canAttachPdf(modulesInBinary)
    ? "Upload a photo of your NIN slip, Voter's Card, Passport, or Court Affidavit."
    : "Take or choose a photo of your NIN slip, Voter's Card, Passport, or Court Affidavit.";
}

/* ────────────────────────────────────────────────────────────────────────────
 * Turning a picker result into an upload part
 * ──────────────────────────────────────────────────────────────────────────── */

/** The shape both `expo-image-picker` and `expo-document-picker` results reduce to. */
export interface PickedProof {
  uri: string;
  name: string;
  type: string;
  size?: number;
}

/**
 * The subset of a picker asset this cares about.
 *
 * Declared structurally rather than importing either library's type, so this module stays free
 * of native imports and can be unit-tested in Node. The field names are the ones both
 * libraries happen to share: `expo-image-picker` gives `fileName`/`mimeType`/`fileSize`, and
 * `expo-document-picker` gives `name`/`mimeType`/`size`.
 */
export interface PickerAsset {
  uri: string;
  fileName?: string | null;
  name?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  size?: number | null;
}

/** Extension → MIME, for the cases a picker leaves `mimeType` null. */
function mimeForName(name: string): string {
  const lowered = name.toLowerCase();
  if (lowered.endsWith('.png')) return 'image/png';
  if (lowered.endsWith('.pdf')) return 'application/pdf';
  if (lowered.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

/**
 * A filename ending in an extension the server's filter accepts.
 *
 * ## Why this is not optional
 *
 * The server validates on extension AND now on magic bytes (`documentBytes.ts`), and the two
 * must agree or the upload is refused as a format mismatch. Two real gaps make that easy to
 * get wrong:
 *
 *  - `expo-image-picker` leaves `fileName` null for Android camera captures, so there is no
 *    name at all and the part would be refused as an unaccepted type.
 *  - `expo-document-picker` returns the user's own filename, which can be anything —
 *    including a name with no extension, or one whose extension contradicts the bytes.
 *
 * The MIME type the picker reports is preferred over the filename when the two disagree,
 * because it is derived from the file rather than from what somebody typed. That is what keeps
 * the extension we send consistent with the bytes the server will sniff.
 */
export function proofFileName(asset: PickerAsset, fallbackBase = 'correction-proof'): string {
  const given = (asset.fileName ?? asset.name ?? '').trim();

  /*
   * Trust the reported MIME over the given extension. A file the customer renamed
   * `receipt.pdf` that is really a JPEG would otherwise be sent as `.pdf` and refused by the
   * byte check — a refusal caused by our own naming, not by anything they did.
   */
  const fromMime = extensionForMime(asset.mimeType);
  if (given) {
    const dot = given.lastIndexOf('.');
    const hasKnownExtension = dot > 0 && ACCEPTED_EXTENSIONS.includes(given.slice(dot).toLowerCase());
    if (hasKnownExtension && (!fromMime || given.slice(dot).toLowerCase() === fromMime)) {
      return given;
    }
    // Keep their filename, correct the extension.
    const base = dot > 0 ? given.slice(0, dot) : given;
    return `${base}${fromMime ?? extensionFromUri(asset.uri)}`;
  }

  return `${fallbackBase}${fromMime ?? extensionFromUri(asset.uri)}`;
}

const ACCEPTED_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.pdf', '.webp'];

function extensionForMime(mime: string | null | undefined): string | null {
  switch ((mime ?? '').toLowerCase()) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg';
    case 'application/pdf':
      return '.pdf';
    case 'image/webp':
      return '.webp';
    default:
      return null;
  }
}

/** Last resort: read it off the URI, falling back to what a camera produces. */
function extensionFromUri(uri: string): string {
  const match = String(uri ?? '').match(/\.(jpe?g|png|pdf|webp)(\?|$)/i);
  return match ? `.${match[1]!.toLowerCase()}` : '.jpg';
}

/**
 * One asset from any picker, reduced to the part `requestFormData` sends.
 *
 * Shared by all three sources so a PDF chosen from Files and a photo from the camera go
 * through the same normalisation — the alternative is three call sites that each get the
 * filename fallback slightly differently.
 */
export function proofFromAsset(asset: PickerAsset): PickedProof {
  const name = proofFileName(asset);
  return {
    uri: asset.uri,
    name,
    // The picker's own MIME when it gave one, else derived from the name we just settled on.
    type: asset.mimeType ?? mimeForName(name),
    size: asset.fileSize ?? asset.size ?? undefined,
  };
}
