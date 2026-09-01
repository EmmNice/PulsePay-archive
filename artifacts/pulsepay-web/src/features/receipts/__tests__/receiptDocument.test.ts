/**
 * The web receipt was a `.txt` file.
 *
 * `UnifiedReceipt`'s Download button wrote `PulsePay-<ref>.txt` — plain text with
 * box-drawing characters for a border. Nobody disputing a payment or filing an expense claim
 * is asked for a `.txt`, and it renders as broken boxes in any non-monospaced viewer.
 *
 * The mobile app had the same defect (`Share.share({ message })`) and that is what the
 * customer reported. These assertions cover the same properties as the mobile receipt test,
 * because the two documents have to stay recognisably the same artifact.
 */
import { describe, expect, it } from "vitest";

import {
  buildReceiptHtml,
  escapeHtml,
  formatReceiptTimestamp,
  receiptFileName,
  type ReceiptDocumentData,
} from "../receiptDocument";

const BASE: ReceiptDocumentData = {
  title: "Bank Transfer",
  amount: "₦1,500.00",
  incoming: false,
  statusLabel: "Successful",
  statusTone: "success",
  reference: "PP-9F3A1B0C",
  timestamp: "2026-08-25T18:40:24.591Z",
  accountName: "Ada Obi",
  rows: [
    { label: "Type", value: "Bank Transfer" },
    { label: "Amount", value: "₦1,500.00" },
    { label: "Fee", value: null },
  ],
};

describe("the document carries the money and the reference", () => {
  it("prints the amount as given", () => {
    expect(buildReceiptHtml(BASE)).toContain("₦1,500.00");
  });

  it("includes the reference", () => {
    expect(buildReceiptHtml(BASE)).toContain("PP-9F3A1B0C");
  });

  it("drops rows with no value instead of printing a blank", () => {
    // The old text receipt filtered nulls with `.filter(Boolean)`; the table has to do the
    // same or every optional field leaves an empty row.
    const out = buildReceiptHtml(BASE);
    expect(out).not.toContain(">Fee<");
  });

  it("omits the reference block rather than printing a placeholder", () => {
    const out = buildReceiptHtml({ ...BASE, reference: null });
    expect(out).not.toMatch(/N\/A/);
  });
});

describe("it does not claim a payment that did not happen", () => {
  it("confirms completion only when successful", () => {
    expect(buildReceiptHtml(BASE)).toMatch(/confirms the transaction above was completed/i);
  });

  it("says a pending transaction is not confirmation", () => {
    const out = buildReceiptHtml({ ...BASE, statusLabel: "Pending", statusTone: "pending" });
    expect(out).toMatch(/not confirmation of a completed payment/i);
    expect(out).not.toMatch(/confirms the transaction above was completed/i);
  });

  it("says a failed transaction did not complete", () => {
    const out = buildReceiptHtml({ ...BASE, statusLabel: "Failed", statusTone: "destructive" });
    expect(out).toMatch(/did not complete/i);
  });
});

describe("customer-supplied text cannot break the document", () => {
  it("escapes markup in a narration", () => {
    // Receipts get forwarded, so the payer's narration is attacker-controlled from the
    // recipient's point of view.
    const out = buildReceiptHtml({
      ...BASE,
      rows: [{ label: "Narration", value: "</style><script>alert(1)</script>" }],
    });
    expect(out).not.toContain("<script>");
    expect(out).toContain("&lt;script&gt;");
  });

  it("escapes every character that matters", () => {
    expect(escapeHtml(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");
  });
});

describe("the filename can be found again", () => {
  it("carries the type, date and reference", () => {
    expect(receiptFileName(BASE)).toMatch(/^PulsePay-Bank-Transfer-2026-08-25-PP-9F3A1B0C$/);
  });

  it("strips path characters a reference could smuggle in", () => {
    const name = receiptFileName({ ...BASE, reference: "../../etc/passwd" });
    expect(name).not.toMatch(/[/\\:]/);
    expect(name).not.toContain("..");
  });

  it("produces something usable with nothing to work from", () => {
    expect(receiptFileName({ title: "", reference: null, timestamp: null })).toBe("PulsePay-receipt");
  });
});

describe("timestamps", () => {
  it("renders a date and a time", () => {
    expect(formatReceiptTimestamp("2026-08-25T18:40:24.591Z")).toContain(" at ");
  });

  it("never prints Invalid Date", () => {
    expect(formatReceiptTimestamp(null)).toBe("—");
    expect(formatReceiptTimestamp("nonsense")).toBe("—");
  });
});

describe("the document is self-contained", () => {
  it("references no remote asset", () => {
    // It must render identically when printed offline; a remote webfont produces a reflowed
    // or blank page on the one occasion somebody needs the receipt.
    const out = buildReceiptHtml(BASE);
    expect(out).not.toMatch(/https?:\/\//);
    expect(out).not.toMatch(/<link\b/);
    expect(out).not.toMatch(/@import/);
  });

  it("sets a print margin, so the sheet is not edge-to-edge", () => {
    expect(buildReceiptHtml(BASE)).toMatch(/@page\s*\{[^}]*margin/);
  });

  it("forces colour printing, so the status is not lost as grey", () => {
    // Browsers strip background colours when printing by default, which would turn the
    // status pill into an unreadable outline.
    expect(buildReceiptHtml(BASE)).toMatch(/print-color-adjust:\s*exact/);
  });
});

describe("the .txt download is gone", () => {
  it("UnifiedReceipt no longer writes a text blob", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "..", "components", "UnifiedReceipt.tsx"),
      "utf8",
    );
    expect(src).not.toMatch(/\.download\s*=\s*`PulsePay-\$\{reference\}\.txt`/);
    expect(src).not.toMatch(/new Blob\(\[receiptLines\]/);
    expect(src).toContain("printReceipt");
  });

  it("tells the customer when printing could not start", () => {
    // A Download button that silently does nothing is the complaint being fixed, not an
    // improvement on it.
    const fs = require("node:fs") as typeof import("node:fs");
    const path = require("node:path") as typeof import("node:path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "..", "components", "UnifiedReceipt.tsx"),
      "utf8",
    );
    const handler = src.slice(src.indexOf("const handleDownload"));
    expect(handler.slice(0, 2500)).toMatch(/if \(!started\)/);
    expect(handler.slice(0, 2500)).toMatch(/variant: "destructive"/);
  });
});
