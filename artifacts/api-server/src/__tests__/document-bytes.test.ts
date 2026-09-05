/**
 * A document that is what it says it is.
 *
 * Both upload paths validated the filename extension and stored the uploader's declared MIME
 * type. Neither is evidence: `affidavit.pdf` holding a renamed JPEG, a truncated body, or a
 * password-protected file all passed, were stored, and reached the review queue — where the
 * reviewer cannot open them and declines a correction from somebody whose only mistake was
 * losing their connection halfway through an upload.
 *
 * These tests build real byte sequences rather than asserting on source text, because the
 * whole point of the module is what it does to bytes.
 */
import { describe, it, expect } from "vitest";
import {
  contentTypeForFormat,
  formatForExtension,
  sniffDocumentFormat,
  validateDocumentBytes,
} from "../documentBytes";

/* ── Minimal but genuine headers for each accepted format ──────────────────── */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WEBPVP8 ", "ascii"),
]);

/** A whole, inert, unencrypted PDF — the shape a scanner produces. */
function pdf(body = "1 0 obj\n<< /Type /Catalog >>\nendobj\n"): Buffer {
  return Buffer.from(`%PDF-1.4\n${body}trailer\n<< /Root 1 0 R >>\nstartxref\n9\n%%EOF\n`, "latin1");
}

describe("sniffing the format", () => {
  it.each([
    ["png", PNG],
    ["jpeg", JPEG],
    ["webp", WEBP],
    ["pdf", pdf()],
  ])("recognises %s", (format, buffer) => {
    expect(sniffDocumentFormat(buffer as Buffer)).toBe(format);
  });

  it("recognises a PDF whose header is not at offset 0", () => {
    /*
     * The specification allows leading bytes, and real scanners emit them — Acrobat accepts a
     * header anywhere in the first 1024 bytes. Insisting on offset 0 would reject documents
     * every PDF reader opens.
     */
    const shifted = Buffer.concat([Buffer.from("\n\n   junk\n"), pdf()]);
    expect(sniffDocumentFormat(shifted)).toBe("pdf");
  });

  it("does not scan an entire body looking for a PDF header", () => {
    // Bounded to 1024 bytes so this cannot become a full scan of a 5 MB upload.
    const late = Buffer.concat([Buffer.alloc(4096, 0x20), pdf()]);
    expect(sniffDocumentFormat(late)).toBeNull();
  });

  it("refuses formats it does not accept", () => {
    expect(sniffDocumentFormat(Buffer.from("<!DOCTYPE html><html>hi</html>"))).toBeNull();
    expect(sniffDocumentFormat(Buffer.from("GIF89a"))).toBeNull();
    // A Windows executable, in case a filename ever gets past the extension filter.
    expect(sniffDocumentFormat(Buffer.from([0x4d, 0x5a, 0x90, 0x00]))).toBeNull();
  });

  it("does not mistake a truncated PNG signature for a PNG", () => {
    // The CR/LF pair in the PNG signature exists so a mangled text-mode transfer is
    // detectable. Honouring the whole 8 bytes is what makes that useful.
    expect(sniffDocumentFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x1a, 0x0a, 0x00]))).toBeNull();
  });

  it("survives a buffer too short to hold any signature", () => {
    for (const b of [Buffer.alloc(0), Buffer.from([0xff]), Buffer.from([0xff, 0xd8])]) {
      expect(() => sniffDocumentFormat(b)).not.toThrow();
      expect(sniffDocumentFormat(b)).toBeNull();
    }
  });
});

describe("the extension mapping", () => {
  it.each([
    [".png", "png"],
    [".jpg", "jpeg"],
    [".jpeg", "jpeg"],
    [".pdf", "pdf"],
    [".webp", "webp"],
  ])("maps %s", (ext, format) => {
    expect(formatForExtension(`proof${ext}`)).toBe(format);
    expect(formatForExtension(`PROOF${ext.toUpperCase()}`)).toBe(format);
  });

  it("reads the LAST extension, not the first", () => {
    // `invoice.pdf.jpg` is a JPG. Taking the first would let a rename choose the content type.
    expect(formatForExtension("invoice.pdf.jpg")).toBe("jpeg");
  });

  it("has no opinion about a name with no extension", () => {
    expect(formatForExtension("scan")).toBeNull();
    expect(formatForExtension("")).toBeNull();
  });
});

describe("accepting a good document", () => {
  it.each([
    ["nin.png", PNG],
    ["nin.jpg", JPEG],
    ["nin.jpeg", JPEG],
    ["proof.webp", WEBP],
    ["affidavit.pdf", pdf()],
  ])("accepts %s", (name, buffer) => {
    expect(validateDocumentBytes(buffer as Buffer, name)).toBeNull();
  });

  it("accepts a PDF with trailing whitespace after %%EOF", () => {
    // Legal and common. Searching from the end has to tolerate it.
    const padded = Buffer.concat([pdf(), Buffer.from("\n\n   \n")]);
    expect(validateDocumentBytes(padded, "affidavit.pdf")).toBeNull();
  });

  it("accepts a PDF containing a benign /OpenAction", () => {
    /*
     * Deliberately allowed. `/OpenAction` is routinely used to set the initial zoom, so
     * refusing it would reject ordinary documents — the refusal is scoped to the markers that
     * have no legitimate place in a scan.
     */
    const withZoom = pdf("1 0 obj\n<< /Type /Catalog /OpenAction [1 0 R /Fit] >>\nendobj\n");
    expect(validateDocumentBytes(withZoom, "affidavit.pdf")).toBeNull();
  });

  it("does not refuse a name that merely starts with /JS", () => {
    // `/JSName` is not `/JS`. A delimiter is required after the token.
    const named = pdf("1 0 obj\n<< /JSName (harmless) >>\nendobj\n");
    expect(validateDocumentBytes(named, "affidavit.pdf")).toBeNull();
  });
});

describe("refusing a document a reviewer could not use", () => {
  it("refuses an empty file", () => {
    const problem = validateDocumentBytes(Buffer.alloc(0), "nin.jpg");
    expect(problem?.code).toBe("DOCUMENT_UNREADABLE");
  });

  it("refuses something that is neither an image nor a PDF", () => {
    const problem = validateDocumentBytes(Buffer.from("<html>not a document</html>"), "nin.jpg");
    expect(problem?.code).toBe("DOCUMENT_UNREADABLE");
  });

  it("refuses a JPEG wearing a .pdf name", () => {
    /*
     * The stored content type is derived from the extension, so a mismatch means an admin's
     * browser is told to render a JPEG as a PDF. It fails to open and the reviewer has
     * nothing to judge.
     */
    const problem = validateDocumentBytes(JPEG, "affidavit.pdf");
    expect(problem?.code).toBe("DOCUMENT_FORMAT_MISMATCH");
    expect(problem?.message).toMatch(/named as a PDF/i);
    expect(problem?.message).toMatch(/contents are a JPG/i);
  });

  it("refuses a PNG wearing a .jpg name", () => {
    const problem = validateDocumentBytes(PNG, "nin.jpg");
    expect(problem?.code).toBe("DOCUMENT_FORMAT_MISMATCH");
  });

  it("treats .jpg and .jpeg as the same claim", () => {
    // Otherwise every iPhone upload named .jpeg would read as a mismatch against a JPEG.
    expect(validateDocumentBytes(JPEG, "nin.jpeg")).toBeNull();
    expect(validateDocumentBytes(JPEG, "nin.jpg")).toBeNull();
  });

  it("refuses a PDF that was cut off in transit", () => {
    /*
     * The failure a dropped mobile connection produces, and the one this whole module is
     * most worth having for: it is indistinguishable from a valid upload until a human tries
     * to open it three days later.
     */
    const truncated = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n", "latin1");
    const problem = validateDocumentBytes(truncated, "affidavit.pdf");
    expect(problem?.code).toBe("DOCUMENT_TRUNCATED");
    expect(problem?.message).toMatch(/incomplete|finished uploading/i);
  });

  it("refuses a password-protected PDF", () => {
    // The customer has the password and the reviewer does not, so it is a guaranteed decline.
    const encrypted = Buffer.from(
      "%PDF-1.4\ntrailer\n<< /Root 1 0 R /Encrypt 5 0 R >>\nstartxref\n9\n%%EOF\n",
      "latin1",
    );
    const problem = validateDocumentBytes(encrypted, "affidavit.pdf");
    expect(problem?.code).toBe("DOCUMENT_PASSWORD_PROTECTED");
    // Asks for an unprotected copy rather than accusing them of setting a password — owner
    // passwords open silently in most readers, so they may not know it is protected.
    expect(problem?.message).toMatch(/unprotected copy/i);
  });

  it.each(["/JavaScript (app.alert\\(1\\))", "/JS (x)", "/Launch /F (calc.exe)"])(
    "refuses a PDF carrying %s",
    (marker) => {
      const active = pdf(`1 0 obj\n<< /Type /Action ${marker} >>\nendobj\n`);
      const problem = validateDocumentBytes(active, "affidavit.pdf");
      expect(problem?.code).toBe("DOCUMENT_ACTIVE_CONTENT");
    },
  );

  it("checks the file is whole before it checks anything else about it", () => {
    /*
     * Ordering matters for the message. A truncated PDF that also happens to contain the
     * string `/Encrypt` should be reported as incomplete — that is the actionable fault, and
     * telling the customer their document is password-protected when it simply did not
     * finish uploading sends them to fix the wrong thing.
     */
    const both = Buffer.from("%PDF-1.4\n<< /Encrypt 5 0 R >>\n", "latin1");
    expect(validateDocumentBytes(both, "affidavit.pdf")?.code).toBe("DOCUMENT_TRUNCATED");
  });
});

describe("what the customer is told", () => {
  const ALL_MESSAGES = [
    validateDocumentBytes(Buffer.alloc(0), "a.jpg"),
    validateDocumentBytes(Buffer.from("<html>"), "a.jpg"),
    validateDocumentBytes(JPEG, "a.pdf"),
    validateDocumentBytes(Buffer.from("%PDF-1.4\n", "latin1"), "a.pdf"),
    validateDocumentBytes(
      Buffer.from("%PDF-1.4\ntrailer\n<< /Encrypt 5 0 R >>\n%%EOF", "latin1"),
      "a.pdf",
    ),
    validateDocumentBytes(pdf("<< /JS (x) >>"), "a.pdf"),
  ].map((p) => p!.message);

  it("produced a message for every refusal path", () => {
    expect(ALL_MESSAGES).toHaveLength(6);
    for (const m of ALL_MESSAGES) expect(m.length).toBeGreaterThan(20);
  });

  it("names no vendor, no library and no raw code", () => {
    /*
     * The same rule the rest of this feature follows: the customer is told what to do, not
     * what went wrong internally. A message naming a MIME type or a magic number is a
     * message that reads as a bug report.
     */
    for (const m of ALL_MESSAGES) {
      expect(m).not.toMatch(/9psb|swerv|allawee|flutterwave|multer|s3|bucket|magic|latin1/i);
      expect(m).not.toMatch(/partner|vendor|third[- ]party|provider/i);
      expect(m).not.toMatch(/DOCUMENT_[A-Z_]+/);
      expect(m).not.toMatch(/0x[0-9a-f]{2}/i);
    }
  });

  it("tells the customer what to do next", () => {
    for (const m of ALL_MESSAGES) {
      expect(m, `"${m}" gives no next step`).toMatch(
        /please|try again|attach|re-save|instead/i,
      );
    }
  });
});

describe("the stored content type", () => {
  it.each([
    ["png", "image/png"],
    ["jpeg", "image/jpeg"],
    ["pdf", "application/pdf"],
    ["webp", "image/webp"],
  ])("%s is served as %s", (format, mime) => {
    expect(contentTypeForFormat(format as any)).toBe(mime);
  });

  it("agrees with what the storage layer derives from the key", () => {
    /*
     * Two places compute a content type: this, from the verified bytes, and
     * `StorageService.contentTypeForKey`, from the extension. Once validateDocumentBytes has
     * passed they cannot disagree — but only because the mapping below is the same one.
     */
    // The extension→MIME map lives in the disk adapter; StorageService imports
    // `contentTypeForKey` from it and prefers it over the uploader's declared type.
    const adapter = require("fs").readFileSync(
      require("path").join(__dirname, "..", "documentStorage", "adapters", "LocalDiskAdapter.ts"),
      "utf8",
    );
    expect(adapter).toContain('".pdf": "application/pdf"');
    expect(adapter).toContain('".png": "image/png"');
    expect(adapter).toContain('".webp": "image/webp"');
    expect(
      require("fs").readFileSync(
        require("path").join(__dirname, "..", "documentStorage", "StorageService.ts"),
        "utf8",
      ),
    ).toContain("contentTypeForKey(key)");
  });
});

describe("the upload route uses it", () => {
  const routes = require("fs").readFileSync(
    require("path").join(__dirname, "..", "routes", "routes.ts"),
    "utf8",
  );

  it("checks the bytes before storing anything", () => {
    /*
     * Order is the whole point. Validating after the put would leave an unreadable object in
     * the bucket for every refused upload, and the storage-before-insert ordering exists so
     * that a queued request always has its evidence.
     */
    const handler = routes.slice(
      routes.indexOf('app.post(\n    "/api/profile/change-requests"'),
      routes.indexOf('app.post("/api/profile/change-requests/:id/withdraw"'),
    );
    expect(handler.length).toBeGreaterThan(400);
    expect(handler).toContain("validateDocumentBytes(");
    expect(handler.indexOf("validateDocumentBytes(")).toBeLessThan(
      handler.indexOf("StorageService.putKycDocument("),
    );
  });

  it("returns the refusal code to the client", () => {
    const handler = routes.slice(
      routes.indexOf('app.post(\n    "/api/profile/change-requests"'),
      routes.indexOf('app.post("/api/profile/change-requests/:id/withdraw"'),
    );
    expect(handler).toContain("byteProblem.code");
    expect(handler).toContain("byteProblem.message");
  });
});
