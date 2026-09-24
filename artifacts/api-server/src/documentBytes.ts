export type DocumentFormat = "png" | "jpeg" | "pdf" | "webp";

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

export function sniffDocumentFormat(buffer: Buffer): DocumentFormat | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;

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

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpeg";

  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }

  const window = buffer.subarray(0, Math.min(buffer.length, 1024));
  if (window.includes("%PDF-")) return "pdf";

  return null;
}

export type DocumentByteProblem = {
  code:
    | "DOCUMENT_UNREADABLE"
    | "DOCUMENT_FORMAT_MISMATCH"
    | "DOCUMENT_TRUNCATED"
    | "DOCUMENT_PASSWORD_PROTECTED"
    | "DOCUMENT_ACTIVE_CONTENT";
  message: string;
};

function inspectPdf(buffer: Buffer): DocumentByteProblem | null {
  const tail = buffer.subarray(Math.max(0, buffer.length - 2048)).toString("latin1");
  if (!tail.includes("%%EOF")) {
    return {
      code: "DOCUMENT_TRUNCATED",
      message:
        "That PDF looks incomplete — it may not have finished uploading. Please try attaching it again.",
    };
  }

  const text = buffer.toString("latin1");

  if (/\/Encrypt\b/.test(text)) {
    return {
      code: "DOCUMENT_PASSWORD_PROTECTED",
      message:
        "That PDF is password-protected, so our compliance team would not be able to open it. " +
        "Please attach an unprotected copy, or a photo of the document instead.",
    };
  }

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
