/**
 * What an uploaded document actually IS, as opposed to what it was named.
 *
 * ## Why this exists
 *
 * Both upload paths — the Tier-3 proof of address and the profile-correction proof — validated
 * on the filename extension and then stored the client's declared MIME type. `StorageService`
 * even documents preferring the extension over the browser's MIME type, and it is right to:
 * the extension is at least the thing `kycUpload`'s filter checked. But neither is evidence.
 * `affidavit.pdf` containing a JPEG, an HTML page, or 40 bytes of a truncated upload is stored
 * and queued for review exactly the same way.
 *
 * The cost lands on the reviewer and then on the customer. A compliance reviewer opens the
 * document, gets a broken-file dialog, has nothing to judge, and declines a correction from
 * somebody who did nothing wrong except lose their connection halfway through an upload.
 * Detecting that at the point of upload turns a rejection three days later into a sentence
 * telling them to try again now.
 *
 * ## What this is NOT
 *
 * It is not a malware boundary and must not be described as one. PDF content can live inside
 * compressed object streams, so a raw scan for active-content markers finds the naive cases
 * and misses the deliberate ones. The actual containment for a document an administrator
 * opens is elsewhere and unchanged: `X-Content-Type-Options: nosniff`, a `Content-Disposition`
 * with a sanitised filename, a content type derived from the extension rather than from the
 * uploader, `Cache-Control: private, no-store`, and the browser's own PDF sandbox.
 *
 * What this adds is integrity: the bytes are the format they claim to be, the file is whole,
 * and a reviewer will be able to read it. Treating the checks below as a security control
 * would be worse than not having them, because it would invite someone to relax one of the
 * headers above on the strength of it.
 */

/** The formats `kycUpload` accepts. Extensions, because that is what its filter validates. */
export type DocumentFormat = "png" | "jpeg" | "pdf" | "webp";

/** Extension → format, for comparing a filename against the bytes behind it. */
const EXTENSION_FORMAT: Record<string, DocumentFormat> = {
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".pdf": "pdf",
  ".webp": "webp",
};

export function formatForExtension(filename: string): DocumentFormat | null {
  const lowered = String(filename ?? "").toLowerCase();
  const dot = lowered.lastIndexOf(".");
  if (dot < 0) return null;
  return EXTENSION_FORMAT[lowered.slice(dot)] ?? null;
}

/**
 * The format the bytes actually are, or null if they are none of the four.
 *
 * Magic numbers only — no parsing. A JPEG starts FF D8 FF, a PNG has an 8-byte signature
 * whose trailing CR/LF pair exists precisely so a corrupted text-mode transfer is detectable,
 * WebP is a RIFF container with a `WEBP` form type, and a PDF begins `%PDF-`.
 */
export function sniffDocumentFormat(buffer: Buffer): DocumentFormat | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;

  // PNG: 89 'P' 'N' 'G' 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "png";
  }

  // JPEG: FF D8 FF — every variant (JFIF, Exif, raw) shares it.
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpeg";

  // WebP: 'RIFF' <4-byte size> 'WEBP'
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }

  /*
   * PDF: `%PDF-`, but not necessarily at offset 0.
   *
   * The specification allows leading bytes before the header, and real scanners emit them —
   * Acrobat itself accepts a header within the first 1024 bytes, so insisting on offset 0
   * would reject documents every PDF reader opens happily. Bounded to 1024 so this cannot be
   * turned into a scan of a 5 MB body.
   */
  const window = buffer.subarray(0, Math.min(buffer.length, 1024));
  if (window.includes("%PDF-")) return "pdf";

  return null;
}

/** Why a document was refused. Codes are internal; the messages are the customer's. */
export type DocumentByteProblem = {
  code:
    | "DOCUMENT_UNREADABLE"
    | "DOCUMENT_FORMAT_MISMATCH"
    | "DOCUMENT_TRUNCATED"
    | "DOCUMENT_PASSWORD_PROTECTED"
    | "DOCUMENT_ACTIVE_CONTENT";
  message: string;
};

/**
 * A PDF a compliance reviewer will actually be able to open and read.
 *
 * Three conditions, each mapping to a specific thing that goes wrong in practice rather than
 * to a checklist:
 *
 *  - **Whole.** A PDF ends with `%%EOF`. A body that lacks it was cut off in transit, which
 *    is what a dropped mobile connection produces. Searched from the end because trailing
 *    whitespace after the marker is legal and common.
 *
 *  - **Readable.** `/Encrypt` in the trailer means the document needs a password. The customer
 *    has it and the reviewer does not, so it is a guaranteed decline unless we say so now.
 *    Note that "encrypted" here includes owner-password PDFs that open without a prompt in
 *    most readers, which is why the wording asks for an unprotected copy rather than accusing
 *    them of setting a password.
 *
 *  - **Inert.** `/JavaScript`, `/JS` and `/Launch` have no business in a photograph of an ID.
 *    This is the naive-case check described in the file docblock — best effort, not a boundary.
 */
function inspectPdf(buffer: Buffer): DocumentByteProblem | null {
  const tail = buffer.subarray(Math.max(0, buffer.length - 2048)).toString("latin1");
  if (!tail.includes("%%EOF")) {
    return {
      code: "DOCUMENT_TRUNCATED",
      message:
        "That PDF looks incomplete — it may not have finished uploading. Please try attaching it again.",
    };
  }

  /*
   * Scanned as latin1 over the whole body: every byte maps to a character, so no sequence is
   * lost the way it would be under a UTF-8 decode. Cheap enough at a 5 MB ceiling.
   */
  const text = buffer.toString("latin1");

  if (/\/Encrypt\b/.test(text)) {
    return {
      code: "DOCUMENT_PASSWORD_PROTECTED",
      message:
        "That PDF is password-protected, so our compliance team would not be able to open it. " +
        "Please attach an unprotected copy, or a photo of the document instead.",
    };
  }

  /*
   * `/JS` needs a delimiter after it or it matches `/JSomething`. PDF names end at whitespace
   * or one of the delimiter characters, so the boundary is explicit rather than `\b` — `\b`
   * would not treat `/JS#20` correctly and would match `/JS` inside `/JSName`.
   */
  if (/\/JavaScript[\s/<[(]/.test(text) || /\/JS[\s/<[(]/.test(text) || /\/Launch[\s/<[(]/.test(text)) {
    return {
      code: "DOCUMENT_ACTIVE_CONTENT",
      message:
        "That PDF contains an embedded action, which we cannot accept for an identity " +
        "document. Please attach a plain scan or a photo instead.",
    };
  }

  return null;
}

/**
 * Whether a stored-bound upload is the document it claims to be.
 *
 * Returns null when the file is acceptable. The caller owns the HTTP shape; this returns a
 * code and a sentence so the same rule can back a 400 on either upload route.
 *
 * `declaredMimeType` is accepted but deliberately NOT trusted — it is only used to make the
 * mismatch message specific. The comparison is extension against bytes, because those are the
 * two things that have to agree for the stored content type to be honest: `StorageService`
 * derives what it stores from the extension, and an admin's browser renders what is stored.
 */
export function validateDocumentBytes(
  buffer: Buffer,
  filename: string,
): DocumentByteProblem | null {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return {
      code: "DOCUMENT_UNREADABLE",
      message: "That file appears to be empty. Please attach the document again.",
    };
  }

  const claimed = formatForExtension(filename);
  const actual = sniffDocumentFormat(buffer);

  if (!actual) {
    return {
      code: "DOCUMENT_UNREADABLE",
      message:
        "We could not read that file as an image or a PDF. Please attach a PNG, JPG or PDF.",
    };
  }

  /*
   * A `.jpg` holding a PNG is harmless in itself, but it means the content type we store is
   * wrong, and a reviewer's browser is then told to render a PNG as a JPEG. Refused with a
   * message about re-saving rather than a technical one, because the commonest cause is a
   * renamed file rather than anything deliberate.
   */
  if (claimed && claimed !== actual) {
    return {
      code: "DOCUMENT_FORMAT_MISMATCH",
      message:
        `That file is named as ${claimed === "jpeg" ? "a JPG" : `a ${claimed.toUpperCase()}`} ` +
        `but its contents are ${actual === "jpeg" ? "a JPG" : `a ${actual.toUpperCase()}`}. ` +
        "Please re-save it or attach a photo of the document.",
    };
  }

  if (actual === "pdf") return inspectPdf(buffer);

  return null;
}

/**
 * The content type implied by the BYTES, for storing alongside the object.
 *
 * Only meaningful once `validateDocumentBytes` has passed, at which point bytes and extension
 * agree and this cannot contradict what `StorageService` derives from the key.
 */
export function contentTypeForFormat(format: DocumentFormat): string {
  switch (format) {
    case "png":
      return "image/png";
    case "jpeg":
      return "image/jpeg";
    case "pdf":
      return "application/pdf";
    case "webp":
      return "image/webp";
  }
}
