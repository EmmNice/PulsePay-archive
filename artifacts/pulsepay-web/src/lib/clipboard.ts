/**
 * src/lib/clipboard.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Copying text without assuming the Clipboard API is there.
 *
 * ## Why the direct call is not safe
 *
 * `navigator.clipboard` is a secure-context-only API. It is **undefined** — not failing,
 * absent — in every one of these:
 *
 *   - any page served over plain HTTP that is not `localhost`
 *   - a number of in-app browsers (older Android WebViews, some social-app webviews)
 *   - documents in an iframe without the `clipboard-write` permission
 *
 * So `navigator.clipboard.writeText(x)` throws `TypeError: Cannot read properties of
 * undefined` **synchronously**, out of the click handler. A `.catch()` on the end does not
 * help: there is no promise to attach it to. Several call sites in this app were written
 * `navigator.clipboard.writeText(x).then(...)` with no `.catch()` at all, which added a
 * second failure mode — a rejected promise nobody handled — on top of the first.
 *
 * The worst of those was "copy account number" on the dashboard and on the funding screen:
 * the customer taps the number they need in order to send themselves money, and nothing
 * happens at all.
 *
 * ## Why there is a fallback rather than just a guard
 *
 * Because the browsers that lack the modern API mostly still support the old one, and the
 * thing the customer wants is their account number on the clipboard — not a tidy error. So
 * a hidden `<textarea>` plus `document.execCommand("copy")` is tried second. It is
 * deprecated, and it works in exactly the situations that make the good path unavailable,
 * which is the entire reason to keep it.
 *
 * ## The contract
 *
 * Rejects when the text did not reach the clipboard, resolves when it did, and never
 * throws synchronously. Rejecting rather than returning `false` is deliberate: it lets the
 * existing `.then(success).catch(failure)` call sites keep working unchanged, so the fix
 * did not require rewriting the UI around every copy button.
 */

/** Attempt the deprecated path. Returns whether it worked. */
function legacyCopy(text: string): boolean {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    /*
     * Off-screen rather than `display: none` or `hidden`: the selection has to be real for
     * `execCommand` to have anything to copy, and a hidden element cannot be selected.
     * `readOnly` stops the mobile keyboard appearing for the instant it is focused.
     */
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length); // iOS Safari ignores select() alone.
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Copy `text`, or reject if it could not be copied.
 *
 * @throws Rejects with an `Error` when neither the Clipboard API nor the legacy path
 *         succeeded. Callers should tell the customer the copy did not happen — and, where
 *         it is short enough, show the value so it can be selected by hand.
 */
export async function copyText(text: string): Promise<void> {
  try {
    /*
     * Optional chaining on `clipboard` itself, because the object is what goes missing in a
     * non-secure context — not the method on it.
     */
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    /*
     * Swallowed so the legacy path still gets its turn. `writeText` rejects on a permissions
     * refusal and in Safari when the call is judged not to be in response to a user
     * gesture, and `execCommand` sometimes succeeds in both of those cases.
     */
  }

  if (legacyCopy(text)) return;
  throw new Error("Clipboard unavailable");
}
