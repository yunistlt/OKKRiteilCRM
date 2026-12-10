// 10.12.2026: внутренний мессенджер убран, push-уведомления больше не
// принимаем. Имя файла и кеша не меняем: браузеры уже держат воркер по этому
// адресу, новое имя оставило бы старый воркер с push-обработчиком жить.
// v3: та же логика, что в v2, но новое имя кеша — чтобы у тех, у кого остался
// старый воркер, при активации сработала чистка (старые чанки кода отдавались
// после деплоя, и интерфейс не обновлялся: инцидент 01.10.2026).
// v2: воркер больше НЕ кеширует код приложения (/_next/**, JS, CSS, HTML).
// Раньше эти ресурсы кешировались cache-first и навсегда (CACHE_NAME не менялся),
// поэтому после деплоя браузер отдавал протухшие чанки и страница открывалась
// без стилей/скриптов («белый» нестилизованный экран, вечное колёсико).
// Теперь кешируем только иконки/манифест и только network-first (с откатом в офлайне).
const CACHE_NAME = 'okk-messenger-pwa-v3';
const STATIC_ASSETS = [
  '/manifest.webmanifest',
  '/favicon-v2.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => undefined)
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  // Код приложения отдаём как есть, без воркера — иначе деплои ломают страницу.
  const isCacheable =
    url.pathname.startsWith('/images/') ||
    STATIC_ASSETS.includes(url.pathname);

  if (!isCacheable) {
    return;
  }

  // network-first: всегда тянем свежую версию, кеш — только офлайн-резерв.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok) {
          const responseClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, responseClone)).catch(() => undefined);
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});
