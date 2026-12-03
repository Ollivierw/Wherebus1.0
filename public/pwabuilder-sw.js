// WhereBus Service Worker - Robust Offline & Push
const CACHE_NAME = "wherebus-offline-v3";
const OFFLINE_URL = "/index.html";

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

// Instalacja - bezpieczne buforowanie głównej struktury
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll([
        '/',
        '/index.html',
        '/manifest.json'
      ]).catch(err => console.log('Cachowanie wstępne pominięte:', err));
    })
  );
  self.skipWaiting();
});

// Aktywacja i czyszczenie starego cache
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    })
  );
  self.clients.claim();
});

// Obsługa żądań sieciowych
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // 1. Zapytania do API: najpierw sieć, a offline zwracamy komunikat JSON
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(event.request).catch(() => {
        return new Response(JSON.stringify({ blad: 'Brak połączenia z internetem' }), {
          headers: { 'Content-Type': 'application/json' }
        });
      })
    );
    return;
  }

  // 2. Żądania stron (nawigacja): zwróć index.html z cache, jeśli brak sieci
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() => {
        return caches.match(OFFLINE_URL);
      })
    );
    return;
  }

  // 3. Pozostałe zasoby (style, mapy, skrypty): najpierw cache, potem sieć z zapisywaniem w locie
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) {
        return cachedResponse;
      }
      return fetch(event.request).then((response) => {
        // Klonujemy odpowiedź, bo strumień może być zużyty tylko raz
        if (!response || response.status !== 200 || response.type !== 'basic' && !event.request.url.startsWith('http')) {
          return response;
        }
        const responseToCache = response.clone();
        caches.open(CACHE_NAME).then((cache) => {
          cache.put(event.request, responseToCache);
        });
        return response;
      }).catch(() => {
        // Jeśli zasób jest niedostępny offline, zwracamy pustą odpowiedź zamiast błędu
        return new Response('', { status: 408, statusText: 'Offline' });
      });
    })
  );
});

// ==========================================
// POWIADOMIENIA PUSH (Twoje działające)
// ==========================================
self.addEventListener('push', (event) => {
  let data = { title: 'WhereBus', body: 'Nowe powiadomienie' };
  if (event.data) {
    try { data = event.data.json(); } catch (e) { data.body = event.data.text(); }
  }
  const options = {
    body: data.body,
    icon: '/icon.png',
    badge: '/icon.png'
  };
  event.waitUntil(self.registration.showNotification(data.title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow('/'));
});
