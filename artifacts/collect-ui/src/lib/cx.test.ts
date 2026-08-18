import { describe, expect, it } from "vitest";
import { cx, variantClass } from "./cx.js";

describe("cx", () => {
  it("joins truthy class names and drops falsy ones", () => {
    expect(cx("a", false && "b", undefined, null, "c")).toBe("a c");
  });

  it("supports the conditional-object form", () => {
    expect(cx("base", { on: true, off: false })).toBe("base on");
  });
});

describe("variantClass", () => {
  it("emits one modifier per named variant value", () => {
    expect(variantClass("pp-btn", { variant: "primary", size: "sm" })).toBe(
      "pp-btn pp-btn--primary pp-btn--sm",
    );
  });

  it("emits the KEY as the modifier for a boolean flag", () => {
    // `loading: true` must produce `--loading`, not `--true`, or every boolean flag on
    // every component would collide on one meaningless class.
    expect(variantClass("pp-btn", { loading: true })).toBe("pp-btn pp-btn--loading");
  });

  it("omits a variant that is absent, false, or explicitly the default", () => {
    /*
     * The base class alone must represent the default appearance. If "default" emitted a
     * modifier, the stylesheet would need a redundant rule that restates the base — and the
     * two would drift the first time someone edited only one of them.
     */
    expect(
      variantClass("pp-card", {
        tone: "default",
        size: undefined,
        interactive: false,
        pad: null,
      }),
    ).toBe("pp-card");
  });

  it("appends caller-supplied classes last so a consumer can still override", () => {
    expect(variantClass("pp-btn", { variant: "ghost" }, "my-utility")).toBe(
      "pp-btn pp-btn--ghost my-utility",
    );
  });

  it("keeps numeric variant values usable", () => {
    expect(variantClass("pp-col", { span: 6 })).toBe("pp-col pp-col--6");
  });
});
