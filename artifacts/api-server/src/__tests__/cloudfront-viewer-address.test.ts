import { describe, expect, it } from "vitest";

import { addressFromViewerHeader, resolveClientAddress } from "../clientAddress";

describe("CloudFront-Viewer-Address", () => {
  it("takes the address and drops the port", () => {
    expect(addressFromViewerHeader("102.89.33.10:51544")).toBe("102.89.33.10");
    expect(addressFromViewerHeader("2c0f:2a80:10::7:443")).toBe("2c0f:2a80:10::7");
  });

  it("rejects junk", () => {
    expect(addressFromViewerHeader("")).toBeNull();
    expect(addressFromViewerHeader("not-an-ip:80")).toBeNull();
    expect(addressFromViewerHeader(undefined)).toBeNull();
  });

  it("still resolves the visitor when Cloudflare is in front of CloudFront", () => {
    const hop = addressFromViewerHeader("172.68.10.4:443");
    expect(resolveClientAddress(hop, "102.89.33.10")).toBe("102.89.33.10");
  });
});
