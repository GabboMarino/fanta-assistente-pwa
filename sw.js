/* Fantacalcio PWA — service worker anti-versione-vecchia.
   - HTML, manifest e JSON dati (catalogo, disponibilità, infortuni): network-first,
     così una nuova pubblicazione arriva subito; cache solo come fallback offline.
   - JS/CSS/icone: stale-while-revalidate (veloci, ma si aggiornano in background).
   - API ESPN: network-first con fallback alla cache runtime.
   - La nuova versione NON si attiva da sola a sorpresa: l'app mostra
     "Nuova versione disponibile, tocca per aggiornare" e solo al tocco
     invia SKIP_WAITING. Rosa e dati utente in localStorage non sono toccati. */
const VERSION = "v6";
const STATIC_CACHE = `fantacalcio-static-${VERSION}`;
const RUNTIME_CACHE = `fantacalcio-runtime-${VERSION}`;
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./data/availability.json",
  "./data/espn-injuries.json",
  "./data/example-squad.json",
  "./data/catalog-snapshot.json",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) =>
      // addAll fallirebbe tutto per un singolo file mancante: aggiungi uno a uno.
      Promise.allSettled(APP_SHELL.map((url) => cache.add(url)))
    )
    // Niente skipWaiting automatico: l'utente conferma dal banner in app.
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== STATIC_CACHE && key !== RUNTIME_CACHE)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

async function networkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    throw error;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  const network = fetch(request)
    .then((response) => {
      if (response.ok) cache.put(request, response.clone());
      return response;
    })
    .catch(() => cached);
  return cached || network;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  // API ESPN: sempre rete prima, cache runtime solo offline/fonte giù.
  if (url.hostname === "site.api.espn.com") {
    event.respondWith(networkFirst(request, RUNTIME_CACHE));
    return;
  }
  if (url.origin !== self.location.origin) return;

  const isNavigation = request.mode === "navigate";
  const isDataJson = url.pathname.includes("/data/") && url.pathname.endsWith(".json");
  const isHtmlOrManifest = url.pathname.endsWith(".html") ||
    url.pathname.endsWith("manifest.webmanifest") || url.pathname.endsWith("/");

  if (isNavigation || isDataJson || isHtmlOrManifest) {
    event.respondWith(
      networkFirst(request, STATIC_CACHE).catch(() =>
        caches.match("./index.html", { ignoreSearch: true })
      )
    );
    return;
  }
  // JS/CSS/icone e altri asset statici.
  event.respondWith(staleWhileRevalidate(request));
});

// Push dal server (app chiusa): payload {title, body, tag, url}.
function parsePushPayload(data) {
  let parsed = data;
  if (typeof data === "string") { try { parsed = JSON.parse(data); } catch { parsed = null; } }
  if (!parsed || typeof parsed !== "object") {
    return { title: "Avviso rosa", body: typeof data === "string" ? data : "", tag: "fanta-rosa", url: "./" };
  }
  return {
    title: String(parsed.title || "Avviso rosa"),
    body: String(parsed.body || ""),
    tag: String(parsed.tag || "fanta-rosa"),
    url: String(parsed.url || "./"),
  };
}
self.addEventListener("push", (event) => {
  let raw = null;
  try { raw = event.data ? event.data.json() : null; }
  catch { try { raw = event.data.text(); } catch { raw = null; } }
  const payload = parsePushPayload(raw);
  event.waitUntil(self.registration.showNotification(payload.title, {
    body: payload.body,
    tag: payload.tag,
    icon: "icons/icon-192.png",
    badge: "icons/icon-192.png",
    data: { url: payload.url },
  }));
});

// Tocco sulla notifica evento rosa: riporta l'app in primo piano.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = event.notification.data?.url || "./";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          try { if (client.navigate) await client.navigate(target); } catch { /* resta dov'è */ }
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
