// Service Worker de Cuentas Personales: funcionamiento offline.
//
// Qué hace:
// - Guarda la app (index.html, manifest, iconos) y sus librerías (Tailwind,
//   Lucide, Chart.js, jsPDF, XLSX, fuentes y los módulos de Firebase) en el
//   dispositivo, para que la app abra y todos los widgets funcionen sin
//   internet después de haberla abierto una vez con conexión.
// - La página principal se pide primero a la red (así las actualizaciones
//   llegan en cuanto hay internet) y solo si no hay conexión se usa la
//   copia guardada.
// - Las librerías se sirven de la copia guardada y se actualizan en segundo
//   plano cuando hay internet.
// - NUNCA guarda datos de Firebase/Firestore/Auth ni del clima: los datos
//   offline los maneja la caché persistente de Firestore dentro de la app,
//   que además sube los cambios a la nube al volver la conexión.
//
// Este archivo debe vivir en la misma carpeta que index.html.

const VERSION = 'v2';
const APP_CACHE = `cuentas-app-${VERSION}`;
const RUNTIME_CACHE = `cuentas-runtime-${VERSION}`;
const KEEP_CACHES = [APP_CACHE, RUNTIME_CACHE];

// Archivos propios de la app
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

// Librerías que la app carga desde CDN (deben coincidir con index.html)
const CDN_PRECACHE = [
  'https://cdn.tailwindcss.com',
  'https://unpkg.com/lucide@latest',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.5.31/jspdf.plugin.autotable.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js',
  'https://cdn.jsdelivr.net/npm/chart.js',
  'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js'
];

const FONTS_CSS = 'https://fonts.googleapis.com/css2?family=Caveat:wght@600&family=DM+Sans:wght@500;600&family=Inter:wght@500;600&family=Kalam:wght@400;500&family=Lora:wght@400;500&family=Manrope:wght@500;600&family=Nunito:wght@500;600&family=Patrick+Hand&family=Poppins:wght@500;600&display=swap';

const FIREBASE_MODULES = [
  'https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js',
  'https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js',
  'https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js'
];

// Dominios de librerías que sí se pueden guardar para uso offline
const CDN_HOSTS = new Set([
  'cdn.tailwindcss.com',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'cdn.jsdelivr.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'placehold.co'
]);

// Dominios que jamás se guardan: datos en vivo (Firebase, clima)
function isNeverCache(url) {
  const host = url.hostname;
  return host === 'firestore.googleapis.com' ||
    host === 'identitytoolkit.googleapis.com' ||
    host === 'securetoken.googleapis.com' ||
    host.endsWith('.firebaseio.com') ||
    host.endsWith('.firebasedatabase.app') ||
    host === 'api.open-meteo.com' ||
    host === 'geocoding-api.open-meteo.com';
}

function isCacheableCdn(url) {
  if (CDN_HOSTS.has(url.hostname)) return true;
  // Solo los módulos de Firebase en gstatic, nada más de ese dominio
  return url.hostname === 'www.gstatic.com' && url.pathname.startsWith('/firebasejs/');
}

// Las respuestas que llegaron tras una redirección (ej. lucide@latest o
// chart.js) no se pueden servir tal cual desde la caché en todos los casos;
// se guardan como una respuesta limpia con el mismo contenido.
async function cleanResponse(response) {
  if (!response.redirected) return response.clone();
  const body = await response.clone().blob();
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  headers.delete('location');
  return new Response(body, { status: 200, statusText: 'OK', headers });
}

async function storeResponse(cacheName, key, response) {
  if (!response || (!response.ok && response.type !== 'opaque')) return;
  try {
    const cache = await caches.open(cacheName);
    await cache.put(key, await cleanResponse(response));
  } catch (e) {
    // Sin espacio o respuesta no guardable: la app sigue funcionando en línea
  }
}

async function precacheUrl(url, cacheName) {
  const isSameOrigin = new URL(url, self.registration.scope).origin === self.location.origin;
  const response = await fetch(url, isSameOrigin
    ? { credentials: 'same-origin' }
    : { mode: 'cors', credentials: 'omit' });
  await storeResponse(cacheName, url, response);
}

// Guarda la hoja de fuentes y también cada archivo de fuente que menciona,
// para que las tipografías de notas y tareas se vean igual sin internet.
async function precacheFonts() {
  const response = await fetch(FONTS_CSS, { mode: 'cors', credentials: 'omit' });
  await storeResponse(RUNTIME_CACHE, FONTS_CSS, response);
  const css = await response.clone().text();
  const fontUrls = new Set();
  const urlPattern = /url\((https:[^)]+)\)/g;
  let match;
  while ((match = urlPattern.exec(css)) !== null) {
    fontUrls.add(match[1].replace(/['"]/g, ''));
  }
  await Promise.allSettled([...fontUrls].map((url) => precacheUrl(url, RUNTIME_CACHE)));
}

// Guarda un módulo de Firebase y, de forma recursiva, cualquier módulo que
// él importe, para que el arranque completo funcione sin internet.
async function precacheModule(url, seen) {
  if (seen.has(url)) return;
  seen.add(url);
  const response = await fetch(url, { mode: 'cors', credentials: 'omit' });
  await storeResponse(RUNTIME_CACHE, url, response);
  if (!response.ok) return;
  const code = await response.clone().text();
  const imports = new Set();
  const importPattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s*)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match;
  while ((match = importPattern.exec(code)) !== null) {
    const specifier = match[1] || match[2];
    if (!specifier) continue;
    try {
      const resolved = new URL(specifier, url);
      if (isCacheableCdn(resolved) && !isNeverCache(resolved)) {
        imports.add(resolved.href);
      }
    } catch (e) { /* especificador no resoluble: se ignora */ }
  }
  await Promise.allSettled([...imports].map((dep) => precacheModule(dep, seen)));
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    // Cada archivo se guarda por separado: si uno falta (ej. un icono),
    // los demás igual quedan listos para offline.
    await Promise.allSettled([
      ...APP_SHELL.map((url) => precacheUrl(url, APP_CACHE)),
      ...CDN_PRECACHE.map((url) => precacheUrl(url, RUNTIME_CACHE)),
      precacheFonts(),
      ...FIREBASE_MODULES.map((url) => precacheModule(url, new Set()))
    ]);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith('cuentas-') && !KEEP_CACHES.includes(name))
        .map((name) => caches.delete(name))
    );
    await self.clients.claim();
  })());
});

// Sirve la copia guardada al instante y la actualiza en segundo plano
// cuando hay internet, para la próxima vez que se abra la app.
async function staleWhileRevalidate(event, request, cacheName, fetchOptions) {
  const cached = await caches.match(request.url, { ignoreSearch: false });
  const update = (async () => {
    try {
      const response = await fetch(request.url, fetchOptions);
      await storeResponse(cacheName, request.url, response);
      return response;
    } catch (e) {
      return null;
    }
  })();
  event.waitUntil(update);
  if (cached) return cached;
  const fresh = await update;
  if (fresh) return fresh;
  // Último recurso: pedirlo tal como lo pidió la página
  return fetch(request);
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch (e) {
    return;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
  if (isNeverCache(url)) return; // datos en vivo: siempre a la red

  // Abrir la app: primero internet (actualizaciones al día) y, si no hay
  // conexión, la copia guardada de index.html.
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          event.waitUntil(storeResponse(APP_CACHE, './index.html', response));
        }
        return response;
      } catch (e) {
        const cached = await caches.match('./index.html', { ignoreSearch: true }) ||
          await caches.match('./', { ignoreSearch: true });
        if (cached) return cached;
        return new Response(
          '<!DOCTYPE html><html lang="es"><meta charset="utf-8">' +
          '<title>Sin conexión</title><body style="font-family:sans-serif;' +
          'background:#050409;color:#f3f4f6;text-align:center;padding:40px">' +
          '<h1>Sin conexión</h1><p>Abre Cuentas Personales una vez con ' +
          'internet en este dispositivo para poder usarla sin conexión.</p>',
          { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
    })());
    return;
  }

  // Archivos propios (manifest, iconos, etc.)
  if (url.origin === self.location.origin) {
    event.respondWith(staleWhileRevalidate(event, request, APP_CACHE, { credentials: 'same-origin' }));
    return;
  }

  // Librerías y fuentes desde CDN
  if (isCacheableCdn(url)) {
    event.respondWith(staleWhileRevalidate(event, request, RUNTIME_CACHE, { mode: 'cors', credentials: 'omit' }));
  }
  // Cualquier otro dominio: comportamiento normal del navegador
});

// Notificaciones: al tocar una, abrir o enfocar la app
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const appUrl = new URL('./index.html', self.registration.scope).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
        return client.focus();
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(appUrl);
  })());
});

// Si en el futuro se activa Web Push, mostrar la notificación recibida
self.addEventListener('push', (event) => {
  let title = 'Cuentas Personales';
  let body = 'Tienes un recordatorio.';
  try {
    const data = event.data ? event.data.json() : null;
    if (data) {
      title = data.title || title;
      body = data.body || body;
    }
  } catch (e) {
    try { body = event.data.text() || body; } catch (err) { /* sin texto */ }
  }
  event.waitUntil(self.registration.showNotification(title, {
    body,
    icon: './icons/icon-192.png'
  }));
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
