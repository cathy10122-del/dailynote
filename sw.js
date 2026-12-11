// Daily Note Service Worker (P2-2)
// 一般改版只要更新 index.html，不需要改這個檔案。
const SHELL_CACHE = 'dailynote-shell-v1';
const ASSET_CACHE = 'dailynote-assets-v1';
const INDEX_URL = new URL('./index.html', self.registration.scope).href;
const SHELL_FILES = ['./manifest.webmanifest', './icon-192.png', './icon-512.png', './icon-maskable-512.png']
  .map((p) => new URL(p, self.registration.scope).href);

// index.html 若更換 CDN 版本號，這裡也要一起改
const ICON_CSS = 'https://cdn-uicons.flaticon.com/2.6.0/uicons-regular-rounded/css/uicons-regular-rounded.css';
const CORE_ASSETS = [
  'https://cdn.tailwindcss.com/3.4.17',
  'https://cdn.jsdelivr.net/npm/chart.js@4.4.3/dist/chart.umd.min.js',
  ICON_CSS,
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Noto+Sans+TC:wght@400;500;600;700;800&display=swap'
];
// 只快取這些靜態資源；Google 試算表與 Gemini 的請求一律不攔截
const ASSET_HOSTS = ['cdn.tailwindcss.com', 'cdn.jsdelivr.net', 'cdn-uicons.flaticon.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const NAVIGATION_TIMEOUT_MS = 3000;

async function fetchAsset(url) {
  let res;
  try {
    res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  } catch (e) {
    return fetch(url, { mode: 'no-cors' }); // 不支援 CORS 的 CDN
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

async function cacheAsset(url) {
  const cache = await caches.open(ASSET_CACHE);
  if (await cache.match(url, { ignoreVary: true })) return;
  const res = await fetchAsset(url);
  await cache.put(url, res);
}

// 圖示字體寫在 CSS 裡，需自行讀出網址預先快取，否則離線時按鈕圖示會消失
async function cacheIconFont() {
  const cache = await caches.open(ASSET_CACHE);
  const css = await cache.match(ICON_CSS, { ignoreVary: true });
  if (!css || css.type === 'opaque') return;
  const m = (await css.text()).match(/url\(\s*['"]?([^'")]+\.woff2[^'")]*)['"]?\s*\)/i);
  if (m) await cacheAsset(new URL(m[1], ICON_CSS).href);
}

async function fetchIndexText() {
  const res = await fetch(INDEX_URL, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  // 擋掉公共 Wi-Fi 登入頁之類的假回應，避免蓋掉快取
  if (!text.includes('id="meals-container"')) throw new Error('unexpected page');
  return text;
}

const htmlResponse = (text) => new Response(text, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });

// 回傳值：快取內容是否有變（代表有新版本）
async function storeIndex(text) {
  const cache = await caches.open(SHELL_CACHE);
  const old = await cache.match(INDEX_URL);
  const oldText = old ? await old.text() : null;
  await cache.put(INDEX_URL, htmlResponse(text));
  return oldText !== null && oldText !== text;
}

async function notifyUpdate() {
  const clients = await self.clients.matchAll({ type: 'window' });
  clients.forEach((c) => c.postMessage({ type: 'UPDATE_AVAILABLE' }));
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    await storeIndex(await fetchIndexText());
    const shell = await caches.open(SHELL_CACHE);
    await Promise.allSettled(SHELL_FILES.map((u) => shell.add(u)));
    await Promise.allSettled(CORE_ASSETS.map(cacheAsset));
    await cacheIconFont().catch(() => {});
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    // 同一個網域可能還有其他專案，只清自己的舊快取
    await Promise.all(names.filter((n) => n.startsWith('dailynote-') && n !== SHELL_CACHE && n !== ASSET_CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

// 首頁：有網路拿最新版；沒網路或超過 3 秒就先用快取
async function handleNavigation(event) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(INDEX_URL);
  let servedCache = false;
  const network = (async () => {
    const text = await fetchIndexText();
    const changed = await storeIndex(text);
    if (servedCache && changed) await notifyUpdate();
    return htmlResponse(text);
  })();
  event.waitUntil(network.catch(() => {}));
  if (!cached) return network.catch(() => fetch(event.request));

  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NAVIGATION_TIMEOUT_MS));
  const fresh = await Promise.race([network.catch(() => null), timeout]);
  if (fresh) return fresh;
  servedCache = true;
  return cached;
}

async function handleAsset(event) {
  const req = event.request;
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(req.url, { ignoreVary: true });
  const fromNetwork = async () => {
    const res = await fetch(req);
    if (res.ok || res.type === 'opaque') await cache.put(req.url, res.clone());
    return res;
  };
  // opaque 回應不能拿給 CORS 請求使用
  if (cached && !(req.mode === 'cors' && cached.type === 'opaque')) {
    // opaque 看不到狀態碼，背景更新一次以免壞掉的內容永久留著
    if (cached.type === 'opaque') event.waitUntil(fromNetwork().catch(() => {}));
    return cached;
  }
  return fromNetwork();
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (req.mode === 'navigate') {
    const scopePath = new URL(self.registration.scope).pathname;
    if (url.origin === self.location.origin && (url.pathname === scopePath || url.pathname === `${scopePath}index.html`)) {
      event.respondWith(handleNavigation(event));
    }
    return;
  }
  if (SHELL_FILES.includes(req.url)) {
    event.respondWith(caches.match(req.url).then((hit) => hit || fetch(req)));
    return;
  }
  if (ASSET_HOSTS.includes(url.host)) event.respondWith(handleAsset(event));
});

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'WARM' && Array.isArray(msg.urls)) {
    // 第一次開啟時 SW 尚未接管，補抓頁面已載入過的圖示與字體
    const urls = msg.urls.filter((u) => { try { return ASSET_HOSTS.includes(new URL(u).host); } catch (e) { return false; } });
    event.waitUntil(Promise.allSettled(urls.map(cacheAsset)));
  }
  if (msg.type === 'CHECK_UPDATE') {
    event.waitUntil(fetchIndexText().then(storeIndex).then((changed) => (changed ? notifyUpdate() : null)).catch(() => {}));
  }
});
