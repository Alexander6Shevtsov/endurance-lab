const cachePrefix = `endurance-lab-${self.registration.scope}-`;
// Bump with each deployment that changes the local shell.
const cacheName = `${cachePrefix}22`;
const localAssets = [
  "./index.html", "./src/app.mjs", "./src/account-ui.mjs", "./src/app-data.mjs", "./src/cloud-cleanup.mjs",
  "./src/firebase-client.mjs", "./src/firebase-config.mjs", "./src/initial.mjs",
  "./src/local-store.mjs", "./src/shared.mjs", "./src/sync.mjs", "./src/training.mjs",
  "./src/adaptive-crossfit-day.mjs", "./src/adaptive-training.mjs", "./src/adaptive-history.mjs", "./src/adaptive-workload.mjs", "./src/adaptive-pacing.mjs", "./src/adaptive-replan.mjs", "./src/adaptive-next-week.mjs", "./src/adaptive-weekly-volume.mjs", "./src/progress-forecast.mjs"
].map(path => new URL(path, self.registration.scope).href);
const firebaseAssets = ["app", "auth", "firestore"].map(name => `https://www.gstatic.com/firebasejs/12.7.0/firebase-${name}.js`);

self.addEventListener("install", event => {
  const requests = localAssets.map(asset => new Request(asset, { cache: "reload" }));
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(requests)));
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(cachePrefix) && name !== cacheName).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", event => {
  if (event.data !== "cache-firebase") return;
  event.waitUntil(caches.open(cacheName).then(cache => Promise.allSettled(firebaseAssets.map(async asset => {
    if (!await cache.match(asset)) await cache.add(new Request(asset, { mode: "cors" }));
  }))));
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const isFirebase = firebaseAssets.includes(request.url);
  const isHome = request.mode === "navigate" &&
    [self.registration.scope, localAssets[0]].includes(request.url.split(/[?#]/, 1)[0]);
  if (!isFirebase && !isHome && !localAssets.includes(request.url)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(isHome ? localAssets[0] : request);
    // Serve the complete installed shell together, including during an update.
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response.ok) {
        await cache.put(isHome ? localAssets[0] : request, response.clone()).catch(() => {});
      }
      return response;
    } catch (failure) {
      if (cached) return cached;
      throw failure;
    }
  })());
});
