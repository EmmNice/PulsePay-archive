import fs from "fs";
import path from "path";

import { describe, expect, it } from "vitest";

import {
  CONTENT_IMAGE_MAX_BYTES,
  decodeImageDataUrl,
  isLive,
  readContentInput,
  sniffImage,
} from "../content/homeContent";
import { stepUpActionFor } from "../staff/stepUp";

const DEST = ["home", "send_bank", "cards"];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);

describe("a 'The Latest' card", () => {
  it("needs a headline and keeps text short", () => {
    expect(readContentInput({ title: "" }, DEST).ok).toBe(false);
    expect(readContentInput({ title: "x".repeat(81) }, DEST).ok).toBe(false);
    expect(readContentInput({ title: "Get a card", body: "y".repeat(201) }, DEST).ok).toBe(false);
    expect(readContentInput({ title: "Get a card" }, DEST).ok).toBe(true);
  });

  it("opens only a screen the app has, or an https link", () => {
    expect(readContentInput({ title: "a", ctaType: "screen", ctaDestination: "cards" }, DEST).ok).toBe(true);
    expect(readContentInput({ title: "a", ctaType: "screen", ctaDestination: "admin" }, DEST).ok).toBe(false);
    expect(readContentInput({ title: "a", ctaType: "url", ctaUrl: "https://pulsepay.com.ng/x" }, DEST).ok).toBe(true);
    expect(readContentInput({ title: "a", ctaType: "url", ctaUrl: "http://evil.example" }, DEST).ok).toBe(false);
    expect(readContentInput({ title: "a", ctaType: "url", ctaUrl: "javascript:alert(1)" }, DEST).ok).toBe(false);
  });

  it("refuses a schedule that ends before it starts, and bad colours", () => {
    expect(readContentInput({ title: "a", startsAt: "2026-11-02", endsAt: "2026-11-01" }, DEST).ok).toBe(false);
    expect(readContentInput({ title: "a", bgColor: "red" }, DEST).ok).toBe(false);
  });

  it("is live only while published and inside its window", () => {
    const now = new Date("2026-11-01T12:00:00Z");
    expect(isLive({ isActive: true, startsAt: null, endsAt: null }, now)).toBe(true);
    expect(isLive({ isActive: false, startsAt: null, endsAt: null }, now)).toBe(false);
    expect(isLive({ isActive: true, startsAt: "2026-11-02T00:00:00Z", endsAt: null }, now)).toBe(false);
    expect(isLive({ isActive: true, startsAt: null, endsAt: "2026-11-01T12:00:00Z" }, now)).toBe(false);
  });
});

describe("content images", () => {
  it("are recognised by their bytes, not their claimed type", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(JPG)).toBe("image/jpeg");
    expect(sniffImage(Buffer.from("<svg onload=alert(1)>"))).toBeNull();
    const lying = decodeImageDataUrl(`data:image/png;base64,${Buffer.from("<html>").toString("base64")}`);
    expect(lying.ok).toBe(false);
  });

  it("refuse SVG and oversized files", () => {
    expect(decodeImageDataUrl("data:image/svg+xml;base64,PHN2Zz4=").ok).toBe(false);
    const big = Buffer.concat([JPG, Buffer.alloc(CONTENT_IMAGE_MAX_BYTES)]);
    const r = decodeImageDataUrl(`data:image/jpeg;base64,${big.toString("base64")}`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(413);
  });
});

describe("posting content is a sensitive console action", () => {
  it("every content write needs the Staff ID step-up", () => {
    expect(stepUpActionFor("POST", "/api/admin/content/latest")).toBe("content.change");
    expect(stepUpActionFor("PATCH", "/api/admin/content/latest/4")).toBe("content.change");
    expect(stepUpActionFor("DELETE", "/api/admin/content/latest/4")).toBe("content.change");
    expect(stepUpActionFor("POST", "/api/admin/content/images")).toBe("content.change");
    expect(stepUpActionFor("POST", "/api/admin/content/latest/reorder")).toBe("content.change");
    expect(stepUpActionFor("GET", "/api/admin/content/latest")).toBeNull();
  });

  it("only operations or a super admin may publish, banners included", () => {
    const routes = fs.readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8");
    expect(routes).toContain("requireContentAdmin: [isContentAdminMiddleware]");
    for (const sig of [
      'app.post("/api/admin/banners", isAdminMiddleware, isContentAdminMiddleware,',
      'app.patch("/api/admin/banners/:id", isAdminMiddleware, isContentAdminMiddleware,',
      'app.delete("/api/admin/banners/:id", isAdminMiddleware, isContentAdminMiddleware,',
    ]) expect(routes).toContain(sig);
  });
});
