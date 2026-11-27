const CACHE = "agenda-shell-v2";

// Cache only public app-shell files. Account requests always go to the network.
self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const response = await fetch("/", { cache: "reload" });
    if (!response.ok) throw new Error("Agenda shell is unavailable.");
    const html = await response.clone().text();
    const assets = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), (match) => match[1]);
    const cache = await caches.open(CACHE);
    await cache.addAll(["/manifest.webmanifest", "/icon-192.png", "/icon-512.png", ...assets]);
    await cache.put("/", response);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (path === "/" && request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match("/")));
  } else if (path.startsWith("/assets/") || path === "/manifest.webmanifest" || path === "/icon-192.png" || path === "/icon-512.png") {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const stored = await cache.match(request);
      if (stored) return stored;
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    })());
  }
});
