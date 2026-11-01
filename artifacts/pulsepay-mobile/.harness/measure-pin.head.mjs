/**
 * Measure and screenshot the two PIN contexts in a real layout engine.
 *
 * The Playwright runner has no `node:fs` or dynamic import and cannot reach the sandbox over the
 * network or `file://`, so the page is inlined as a gzipped base64 string and unpacked with
 * `DecompressionStream`. `build-measure-pin.sh` joins this header, the payload line and the footer.
 *
 * The key figure is the gap from the bottom of the `0` key to the bottom of the phone frame. It
 * must not be negative (key hidden under the tab bar) or leave a large dead band.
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
       * The sheet: rounded at the top only. Requiring square bottom corners stops it matching the
       * 56pt lock circle, which also has a radius over 20.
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
       * Scoped to this frame. The frames sit side by side at the same height, so a document-wide
       * query or coordinate test would find the other frame's tab bar.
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
    path: './.harness/screenshots/pin-contexts-compared.png',
    fullPage: true,
  });

  return JSON.stringify(measured, null, 2);
}
