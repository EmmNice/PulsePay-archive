# Look at the UI before shipping it

Assertions cannot see a rendered page. When a change affects what someone LOOKS at — an email
template, a receipt, a web screen, a PDF — render it, screenshot it, and read the screenshot before
saying the work is done. A passing suite is not evidence that the output looks right.

This is not a theory. Every one of these was found by rendering and by nothing else, with the full
suite green at the time:

| Defect | What the assertions saw |
| --- | --- |
| `Date &amp; time` printed literally in a details row | every assertion searched the escaped string, so all passed |
| 40px body gutter against a 24px masthead gutter | both values were valid design tokens; the pair was wrong |
| `&copy; 2026 PulsePay` in the plain-text part | `plainText.ts` had no entry for the entity; nothing asserted on it |
| An OTP email showing "verify your email" as the 6-digit code | argument order was wrong and the arity still typechecked |
| "Locked Until: undefined" | a missing optional argument rendered as a normal-looking row |

The last two were mistakes in a freshly written render harness, caught within a minute of looking.

## The loop

    write code → render to HTML/PNG → LOOK at it → compare to the spec → fix → re-render

Re-render after the fix. A one-shot generate-and-hope is what this exists to replace.

## Emails

    cd artifacts/api-server && pnpm run email:gallery

Writes 12 representative templates to `.email-gallery/`: `<name>.html`, `<name>.txt`, and an
`index.html` contact sheet that frames them all at 390px.

The tool is `src/email/__tests__/gallery.tool.test.ts`. It is shaped as a test because that is the
only path in this repo that executes TypeScript against the real module graph — `email.ts`
transitively reaches the database layer, and `tsx`/`vite-node` are not installed. It is inert unless
`EMAIL_GALLERY_OUT` is set, so it costs `pnpm run verify` nothing.

It fails rather than producing a misleading gallery when a template renders `undefined`, `NaN`,
`null` or `[object Object]` in visible text, or leaves an undecoded HTML entity in the plain-text
part.

**Read the `.txt` files as well as looking at the pictures.** Every email sends a plain-text
alternative, no screenshot will ever show it, and two of the defects above lived there.

## Screenshotting inside the sandbox

The Playwright power's browser is more restricted than a local one. What does NOT work:

- `file://` URLs — blocked outright.
- A local HTTP server — the browser is network-isolated from the sandbox, so `127.0.0.1` is refused.
- `require`, dynamic `import`, or `Buffer` inside `browser_run_code_unsafe` — it is a locked-down VM,
  so the snippet cannot read a file off disk.

What works: percent-encode the HTML, inline it in the snippet, and `decodeURIComponent` it into
`page.setContent`. `decodeURIComponent` is one of the few globals available, and unlike `atob` it
handles UTF-8 correctly, which matters because these templates contain `₦`.

```js
// Generate the snippet, then run it via browser_run_code_unsafe with `filename`.
// The file must live under /projects/sandbox/.kiro/artifacts/screenshots/ — other paths are denied.
async (page) => {
  const shots = [['<percent-encoded html>', 'name.png']];
  await page.setViewportSize({ width: 420, height: 700 });
  for (const [enc, name] of shots) {
    await page.setContent(decodeURIComponent(enc), { waitUntil: 'load' });
    await page.screenshot({ path: '/projects/sandbox/.kiro/artifacts/screenshots/' + name, fullPage: true });
  }
}
```

Screenshot at 390–420px first. Mobile is where the layout breaks, and the gutter and cut-off-footer
defects were both only visible narrow.

## What this cannot do, and what to do instead

**React Native has no headless renderer here.** The mobile app cannot be screenshotted in this
sandbox, so for `artifacts/pulsepay-mobile` the loop is not available and the substitute is
arithmetic: add up the component heights against the viewport.

That is a real technique and it caught a real bug. Swapping `PinPad` from a hidden text input to the
drawn keypad took it from ~60pt to ~480pt. On `pin-setup` — which had no scroll region, because it
never needed one — the worst case came to ~890pt of content on a device with about 850. The overflow
would have been clipped rather than scrollable, and what clips is the bottom keypad row: no `0` key
and no delete, on the screen that sets the PIN.

So for mobile: measure, state the arithmetic in the PR so a reviewer can check it, and ask the owner
to confirm on a device. Do not claim a mobile screen "looks right" — it has not been seen.
