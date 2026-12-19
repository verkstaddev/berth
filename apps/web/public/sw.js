/* Berth service worker: caches the app shell so the installed PWA opens
   quickly and shows a clear offline page. API, WebSocket and event streams
   are never cached. */
const CACHE = "berth-shell-v2";
const SHELL = ["/", "/index.html", "/manifest.webmanifest", "/icon.svg", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/icon-maskable-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/ws" || url.pathname === "/design-mode.js") return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put("/index.html", copy)).catch(() => undefined);
          }
          return response;
        })
        .catch(() => caches.match("/index.html").then((cached) => cached || offlinePage())),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response.ok && (url.pathname.startsWith("/assets/") || SHELL.includes(url.pathname))) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => undefined);
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    }),
  );
});

function offlinePage() {
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Berth — offline</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#07141b;color:#e9f1f4;font-family:system-ui,sans-serif;text-align:center;padding:24px}main{max-width:420px}h1{font-size:24px;margin:0 0 10px}p{color:#91a9b4;line-height:1.6;margin:0 0 18px}button{background:#ff7a59;color:#1d0c06;border:0;border-radius:9px;padding:10px 16px;font-weight:700;font-size:14px;cursor:pointer}</style></head><body><main><h1>Berth is offline</h1><p>This device cannot reach the Berth server right now. Agents keep running on the server. Reconnect to the network or your paired server, then try again.</p><button onclick="location.reload()">Try again</button></main></body></html>',
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}
