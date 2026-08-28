/*
 * This service worker exists only to remove itself.
 *
 * It used to handle Web Push `push` and `notificationclick` events. That transport has
 * been replaced by Expo push for the mobile apps, and the server no longer sends Web
 * Push at all, so the handlers had nothing to receive.
 *
 * The file is not simply deleted because deleting it does not uninstall anything. A
 * service worker persists in the browser once registered, and a 404 on the script does
 * NOT unregister it — the browser keeps serving the last version it successfully
 * fetched. Every visitor who ever loaded the old app would keep a dead worker installed
 * indefinitely.
 *
 * Browsers re-check the worker script on navigation within its scope, so shipping this
 * stub is what actually clears it: the update is fetched, this replaces the old script,
 * and then it unregisters itself and releases the clients it controls.
 *
 * Once this has been deployed long enough for active browsers to have picked it up, the
 * file can be removed for real.
 */
self.addEventListener("install", () => {
  // Take over from the previous worker immediately rather than waiting for every tab
  // holding the old one to close.
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      try {
        // Drop any caches the old worker left behind.
        const keys = await caches.keys();
        await Promise.all(keys.map((key) => caches.delete(key)));
      } catch {
        // Cache API unavailable or already cleared. Unregistering still matters.
      }

      await self.registration.unregister();

      // Reload the pages this worker controls so they continue with no controller
      // rather than being driven by a worker that has just unregistered.
      const clients = await self.clients.matchAll({ type: "window" });
      for (const client of clients) {
        client.navigate(client.url);
      }
    })(),
  );
});
