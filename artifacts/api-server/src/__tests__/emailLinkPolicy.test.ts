import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const LAYER = [
  "email.ts",
  "email/components.ts",
  "email/theme.ts",
  "device-auth.ts",
  "support/notify.ts",
] as const;

const ALLOWED_INTERNAL_LINKS = ["https://pulsepay.com.ng/admin"] as const;

const ALLOWED_RUNTIME_LINK_BUILDERS = ["broadcastUnsubscribeUrl"] as const;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

const SOURCES = LAYER.map((rel) => ({
  file: rel,
  code: stripComments(fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8")),
}));

const CODE = SOURCES.map((s) => s.code).join("\n");

describe("no email links into the web app or the mobile app", () => {
  it("contains no anchor pointing at pulsepay.com.ng", () => {
    const offenders = SOURCES.flatMap(({ file, code }) =>
      [...code.matchAll(/<a href="(https:\/\/pulsepay\.com\.ng[^"]*)"/g)]
        .map((m) => m[1]!)
        .filter((href) => !ALLOWED_INTERNAL_LINKS.includes(href as (typeof ALLOWED_INTERNAL_LINKS)[number]))
        .map((href) => `${file}: ${href}`),
    );
    expect(
      offenders,
      `these emails link into the product: ${offenders.join(", ")}. Transactional mail does ` +
        `not send the customer anywhere — it teaches them to click links in messages claiming ` +
        `to be from PulsePay, which is the reflex phishing depends on.`,
    ).toEqual([]);
  });

  it("only the unsubscribe footer interpolates a product URL", () => {
    const offenders = SOURCES.flatMap(({ file, code }) =>
      code.includes("appOrigin") ? [file] : [],
    );
    expect(
      offenders,
      `these files build a product URL at runtime: ${offenders.join(", ")}. Only ` +
        `${ALLOWED_RUNTIME_LINK_BUILDERS.join(", ")} may, and its exemption is argued in ` +
        `email/broadcastUnsubscribe.ts. Everything else must stay link-free.`,
    ).toEqual([]);
  });

  it("keeps the unsubscribe exemption to a signed, per-recipient token", () => {
    const builder = fs.readFileSync(
      path.resolve(__dirname, "..", "email/broadcastUnsubscribe.ts"),
      "utf8",
    );
    expect(builder).toContain("createHmac");
    expect(builder, "an HMAC compared with === leaks its bytes").toContain("timingSafeEqual");
    expect(builder).toMatch(/throw new Error\([\s\S]{0,200}forgeable/);
  });

  it("has no deep links into the mobile app either", () => {
    expect(CODE).not.toContain("pulsepay://");
  });

  it("no longer carries a receipt button", () => {
    expect(CODE).not.toContain("Download PDF receipt");
    expect(CODE).not.toContain("View receipt in PulsePay");
  });

  it("kept no helper for building one", () => {
    expect(CODE).not.toMatch(/function actionButton\(/);
    expect(CODE).not.toMatch(/function receiptLink\(/);
  });
});

describe("the two functional links survive, and only those", () => {
  it("password reset still carries its link", async () => {
    const { passwordResetEmailHtml } = await import("../email.js");
    const html = passwordResetEmailHtml("Ada", "https://pulsepay.com.ng/reset?token=t0ken");
    expect(html).toContain('<a href="https://pulsepay.com.ng/reset?token=t0ken"');
  });

  it("the admin invitation still carries its link", async () => {
    const { adminInviteEmailHtml } = await import("../email.js");
    const html = adminInviteEmailHtml({
      inviterName: "Emmanuel N.",
      email: "ops@pulsepay.com.ng",
      role: "admin",
      inviteLink: "https://pulsepay.com.ng/admin/accept?token=t0ken",
      expiresIn: "48 hours",
    });
    expect(html).toContain('<a href="https://pulsepay.com.ng/admin/accept?token=t0ken"');
  });

  it("every other anchor is a mailto", () => {
    const ALLOWED_INTERPOLATIONS = ["${resetLink}", "${inviteLink}", "${href}", "${unsubscribeMailto}"];
    const hrefs = SOURCES.flatMap(({ file, code }) =>
      [...code.matchAll(/<a href="([^"]*)"/g)].map((m) => ({ file, href: m[1]! })),
    );
    const unexpected = hrefs
      .filter(
        ({ href }) =>
          !href.startsWith("mailto:") &&
          !ALLOWED_INTERPOLATIONS.includes(href) &&
          !ALLOWED_INTERNAL_LINKS.includes(href as (typeof ALLOWED_INTERNAL_LINKS)[number]),
      )
      .map(({ file, href }) => `${file}: ${href}`);
    expect(unexpected, `unexpected link targets: ${unexpected.join(", ")}`).toEqual([]);
  });

  it("finds anchors at all, so the sweep is not vacuous", () => {
    expect([...CODE.matchAll(/<a href="/g)].length).toBeGreaterThan(2);
  });
});

describe("the footer says how to reach a human without a link", () => {
  it("keeps the support address as a mailto", () => {
    expect(CODE).toContain("mailto:support@pulsepay.com.ng");
  });

  it("no longer points at a Help centre it cannot link to", () => {
    expect(CODE).not.toContain("Help centre");
  });

  it("still says PulsePay never asks for a PIN or a code by email", () => {
    expect(CODE).toMatch(/never request your transaction PIN, password, or OTP/);
  });
});
