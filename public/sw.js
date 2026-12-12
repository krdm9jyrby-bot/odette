// 最小化的 Service Worker：让页面可安装，并在断网时还能打开界面外壳。
// 策略是网络优先、失败才用缓存，所以更新代码后无需手动清缓存。接口和头像不缓存。
const CACHE = 'shell-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/avatar/') || url.pathname === '/login') return;
  e.respondWith(
    fetch(e.request).then((res) => {
      // 只缓存正常页面；被重定向到登录页的响应不能当作首页存下来。
      if (res.ok && !res.redirected) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return res;
    }).catch(() => caches.match(e.request).then((hit) => hit || Response.error()))
  );
});
