const CACHE_NAME = "inova-ponto-pwa-v8.1"; // Mudança de versão obriga a baixar o código novo
const APP_ASSETS = [
  "./",
  "./index.html",
  "./styles.css?v=8.1",
  "./app.js?v=8.1",
  "./manifest.webmanifest",
  "./brand/inova-logo.svg",
  "./brand/inova-simbolo.svg",
  "./icons/favicon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    // Cada arquivo é armazenado de forma independente: um arquivo ausente
    // não impede a instalação do app nem o cache dos demais.
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(APP_ASSETS.map((asset) => cache.add(asset)))
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") {
    return;
  }
  // Somente arquivos da própria aplicação. Chamadas ao Supabase (outra origem)
  // nunca passam pelo cache: dado de ponto servido do cache seria dado velho
  // apresentado como atual.
  if (new URL(event.request.url).origin !== self.location.origin) {
    return;
  }

  event.respondWith(
    // Tenta baixar da internet primeiro (para ter o código atualizado do GitHub)
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const responseClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseClone));
        }
        return response;
      })
      .catch(() => {
        // Se estiver sem internet, usa o que tem na memória local
        return caches.match(event.request).then((cached) => cached || caches.match("./index.html"));
      })
  );
});
