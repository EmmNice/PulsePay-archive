/**
 * Measure and screenshot the two PIN contexts in a real layout engine.
 *
 * ## Why the payload is inlined instead of read from disk
 *
 * The Playwright snippet runner has no `node:fs` and no dynamic import, and the browser process is
 * in a different network namespace from the sandbox — `127.0.0.1:PORT` is ERR_CONNECTION_REFUSED and
 * `file://` is blocked. So the page has to arrive as a STRING inside this file.
 *
 * The rendered comparison is ~40 kB, which is too long to be practical as a literal. Gzipped and
 * base64'd it is ~8.8 kB, and the browser can undo both with `DecompressionStream` — a platform API,
 * no library. `build-measure-pin.sh` concatenates this header, the payload line and the footer.
 *
 * ## What it measures
 *
 * The distance from the bottom of the `0` key to the bottom of the phone frame, in each context.
 * That single number is what four rounds of this complaint were really about: it was NEGATIVE in the
 * card gate (the key was under the floating tab bar, so a PIN containing a zero could not be typed),
 * and then ~106pt on the schedule screen, which has no tab bar — a band of dead space that lifted
 * the keypad away from the thumb and made the prompt read as a different design.
 */
async (page) => {
  const payload = PAYLOAD_GOES_HERE;

  await page.setViewportSize({ width: 820, height: 960 });
  await page.setContent('<!doctype html><html><body></body></html>');

  const html = await page.evaluate(async (b) => {
    const bytes = Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  }, payload);

  await page.setContent(html, { waitUntil: 'load' });
  await page.waitForTimeout(600);

  const measured = await page.evaluate(() => {
    const frames = [...document.querySelectorAll('[data-harness="phone-frame"]')];

    return frames.map((frame, i) => {
      const fr = frame.getBoundingClientRect();

      // The `0` key: a leaf node whose only text is "0", inside this frame.
      const keys = [...frame.querySelectorAll('*')].filter(
        (e) => e.children.length === 0 && e.textContent.trim() === '0',
      );
      const zero = keys.length ? keys[keys.length - 1].getBoundingClientRect() : null;

      /*
       * The rounded panel: rounded at the TOP ONLY, which is what makes it a sheet.
       *
       * The first version of this took "top-left radius > 20" and silently matched the lock mark
       * instead — a 56pt circle has a 28pt radius. It reported the gate's panel as 56pt tall, and
       * that number looked plausible enough to quote. Requiring square bottom corners distinguishes
       * a sheet from a circle.
       */
      const panel = [...frame.querySelectorAll('div')].find((e) => {
        const s = getComputedStyle(e);
        return (
          parseFloat(s.borderTopLeftRadius) > 20 &&
          parseFloat(s.borderTopRightRadius) > 20 &&
          parseFloat(s.borderBottomLeftRadius) < 1
        );
      });
      const p = panel ? panel.getBoundingClientRect() : null;

      // The lock mark: a 56×56 circle.
      const lock = [...frame.querySelectorAll('div')].find((e) => {
        const r = e.getBoundingClientRect();
        return Math.round(r.width) === 56 && Math.round(r.height) === 56;
      });

      /*
       * Scoped to THIS frame. Querying the document found the gate's bar while measuring the payment
       * frame — the two frames sit side by side at the same vertical offset, so a coordinate test
       * cannot tell them apart. It reported `hasTabBar: true` for a scene that has none.
       */
      const ownBar = frame.querySelector('[data-harness="tab-bar"]');
      const barTop = ownBar ? ownBar.getBoundingClientRect().top : null;
      const barInThisFrame = !!ownBar;

      return {
        frame: i,
        frameHeight: +fr.height.toFixed(1),
        hasTabBar: !!barInThisFrame,
        lockMarkPresent: !!lock,
        panelTop: p ? +(p.top - fr.top).toFixed(1) : null,
        panelHeight: p ? +p.height.toFixed(1) : null,
        zeroKeyBottomFromFrameTop: zero ? +(zero.bottom - fr.top).toFixed(1) : null,
        gapUnderZeroKey: zero ? +(fr.bottom - zero.bottom).toFixed(1) : null,
        zeroKeyClearsTabBar: zero && barInThisFrame ? +(barTop - zero.bottom).toFixed(1) : null,
      };
    });
  });

  await page.screenshot({
    path: '/projects/sandbox/.kiro/artifacts/screenshots/pin-contexts-compared.png',
    fullPage: true,
  });

  return JSON.stringify(measured, null, 2);
}
