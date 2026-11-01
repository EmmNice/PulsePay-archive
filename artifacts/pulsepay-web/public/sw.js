/*
 * Self-removing service worker. Web Push has been replaced by Expo push, so the old push handlers
 * are gone. Deleting the file would not uninstall the worker (a 404 leaves the last version running),
 * so this stub replaces it, clears caches and unregisters. Remove the file once active browsers have
 * picked it up.
 */
self.addEventListener("install", () => {
  // Replace the old worker without waiting for its tabs to close.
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
        // Cache API unavailable or already cleared; still unregister.
      }

      await self.registration.unregister();

      // Reload controlled pages so they run without a controller.
      const clients = await self.clients.matchAll({ type: "window" });
      for (const client of clients) {
        client.navigate(client.url);
      }
    })(),
  );
});
