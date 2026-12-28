// 版本单一来源：发布时只改这里，CACHE_NAME / RUNTIME_CACHE 随之派生
//（此前 RUNTIME_CACHE 版本手工维护、跨版本永不重建，曾出过「钉死旧版」事故）
const VERSION = 'v8.62';
const CACHE_NAME = 'md-preview-' + VERSION;
// 运行时缓存版本必须随发布递增：旧版曾长期停留在 v8.19，导致
// index.html / JS / CSS 这类静态资源被「缓存优先」永久钉在旧版本
// （用户看到的是上一版脚本，后台更新完也不会生效）。
const RUNTIME_CACHE = 'md-preview-runtime-' + VERSION;
const PRECACHE_MANIFEST_URL = './iris/data/precache-manifest.json';

// 最小化兜底清单：当 manifest 拉取失败时使用，仅保证核心骨架可离线
const PRECACHE_FALLBACK_URLS = [
  './',
  './index.html',
  './manifest.json',
  './iris/styles.css',
  './iris/css/base.css',
  './iris/css/layout.css',
  './iris/css/markdown.css',
  './iris/css/components.css',
  './iris/css/editor.css',
  './iris/css/themes/themes.css',
  './iris/app.js',
  './iris/js/config.js',
  './iris/js/dom.js',
  './iris/js/markdown.js',
  './iris/js/md-render.js',
  './iris/js/cjk.js',
  './iris/js/prefetch.js',
  './iris/js/git-history.js',
  './iris/js/backlinks.js',
  './iris/js/figures.js',
  './iris/js/renderers/graph.js',
  './iris/js/renderers/sql-erd.js',
  './iris/js/renderers/http-request.js',
  './iris/js/renderers/glossary.js',
  './iris/js/renderers/openapi.js',
  './iris/js/editor.js',
  './iris/js/storage.js',
  './iris/vendor/marked.js',
  './iris/vendor/codemirror/codemirror.min.js',
  './iris/vendor/highlight.js/highlight.min.js'
];

// 拉取构建期生成的 precache-manifest.json，失败时回退到最小预缓存清单
async function loadPrecacheUrls() {
  try {
    const resp = await fetch(PRECACHE_MANIFEST_URL, { cache: 'no-store' });
    if (!resp.ok) throw new Error('manifest HTTP ' + resp.status);
    const data = await resp.json();
    if (!data || !Array.isArray(data.urls) || data.urls.length === 0) {
      throw new Error('manifest empty or invalid');
    }
    // manifest 自身也加入缓存，便于后续 activate 时校验
    const urls = data.urls.slice();
    if (!urls.includes(PRECACHE_MANIFEST_URL)) urls.push(PRECACHE_MANIFEST_URL);
    console.log('[SW] Loaded precache manifest:', data.count, 'urls (v' + (data.version || '?') + ')');
    return urls;
  } catch (err) {
    console.warn('[SW] Manifest fetch failed, using fallback:', err.message);
    const urls = PRECACHE_FALLBACK_URLS.slice();
    if (!urls.includes(PRECACHE_MANIFEST_URL)) urls.push(PRECACHE_MANIFEST_URL);
    return urls;
  }
}

async function precache() {
  const urls = await loadPrecacheUrls();
  const cache = await caches.open(CACHE_NAME);
  let successCount = 0;
  let failCount = 0;

  await Promise.all(
    urls.map(async (url) => {
      // 网络优先：install 时总是重新拉取（cache: 'reload' 绕过 HTTP 缓存），
      // 确保发布新版本后预缓存立即刷新，而不是命中旧缓存直接跳过；
      // 仅当网络失败时才回退旧缓存
      const cached = await cache.match(url);
      try {
        // cache: 'reload' 绕过 HTTP 缓存，避免把旧资源写进新版本缓存
        const response = await fetch(url, { cache: 'reload' });
        if (response.ok) {
          await cache.put(url, response);
          successCount++;
        } else {
          if (cached) successCount++; else failCount++;
        }
      } catch (err) {
        if (cached) successCount++; else failCount++;
      }
    })
  );

  console.log('[SW] Precache done:', successCount, 'success,', failCount, 'failed');
  // 弱网下全部/大多数下载失败时抛错：install 保持 pending，留在旧版本，
  // 避免激活一个近乎空缓存的新 SW 导致离线用户直接不可用
  if (successCount === 0 || failCount > successCount) {
    throw new Error(`Precache majority failed (${failCount}/${successCount + failCount})`);
  }
}

self.addEventListener('install', event => {
  console.log('[SW] Installing', CACHE_NAME, '...');
  event.waitUntil(
    precache().catch(err => {
      // 预缓存失败：让 install 真正失败（重新抛出），旧 SW 继续服务。
      // 只「不调用 skipWaiting」不够：旧页面全部关闭后浏览器仍会激活新 SW，
      // 并执行 activate 的旧缓存清理，用户可能失去原有离线内容。
      console.error('[SW] Precache failed, install aborted, staying on old version:', err);
      throw err;
    })
    // 不再自动 skipWaiting：安装完保持在 waiting 态，由页面「刷新」按钮
    // 发送的 SKIP_WAITING 消息触发激活（pwa-boot.js 用户确认流程）——
    // 编辑器写到一半不再被新版本强制切换
  );
});

self.addEventListener('activate', event => {
  console.log('[SW] Activating', CACHE_NAME, '...');
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(
        keys.filter(key => /^md-preview-(runtime-)?v\d/.test(key) && key !== CACHE_NAME && key !== RUNTIME_CACHE)
          .map(key => {
            console.log('[SW] Deleting old cache:', key);
            return caches.delete(key);
          })
      );
    }).then(() => self.clients.claim())
  );
});


// 运行时缓存容量上限：图片/字体无限累积会撑爆用户磁盘配额。
// 超过 RUNTIME_CACHE_MAX_ENTRIES 时按插入序淘汰一半（Cache keys 顺序
// 近似插入序，够用；精确 LRU 需要访问时间戳，此处从简）
const RUNTIME_CACHE_MAX_ENTRIES = 300;
async function trimRuntimeCache() {
  try {
    const cache = await caches.open(RUNTIME_CACHE);
    const keys = (await cache.keys()).filter(req => isMediaAsset(new URL(req.url)));
    if (keys.length <= RUNTIME_CACHE_MAX_ENTRIES) return;
    const excess = keys.length - Math.floor(RUNTIME_CACHE_MAX_ENTRIES / 2);
    for (let i = 0; i < excess; i++) await cache.delete(keys[i]);
  } catch (e) { /* 清理失败不阻塞写入 */ }
}

// 资源类型分流策略
// 代码与入口类资源：必须「网络优先」，否则会把用户钉在旧版本上。
// 覆盖首页、JS、CSS、JSON 数据（file-tree / search-index / links 等）。
function isCodeAsset(url) {
  return /\.(js|css|json)(\?|$)/.test(url.pathname) ||
         url.pathname.endsWith('/') ||
         url.pathname.endsWith('index.html');
}

// 变化不频繁的媒体资源（图片 / 字体 / 图标）：沿用缓存优先，换一点速度
function isMediaAsset(url) {
  return /\.(png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot)(\?|$)/.test(url.pathname);
}

function isMarkdownDoc(url) {
  return /\.(md|markdown|txt)$/i.test(url.pathname);
}

// 样式化离线兜底页：导航/文档请求失败时不再给一行纯文本
function offlineFallbackResponse(kind) {
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>离线 · Markdown Preview</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f5fb;color:#3a3a3a}
.card{text-align:center;padding:44px 36px;border-radius:16px;background:#fff;box-shadow:0 10px 36px rgba(0,0,0,.08);max-width:420px;margin:16px}
h1{font-size:20px;margin:0 0 10px}
p{font-size:14px;color:#8a8a8a;margin:0 0 18px;line-height:1.6}
button{padding:8px 22px;border:1px solid #d4a5c9;background:#fff;border-radius:8px;cursor:pointer;color:#8B5CF6;font-size:14px}
</style></head><body><div class="card"><h1>当前处于离线状态</h1>
<p>${kind}尚未缓存。重新联网后点击下方按钮即可恢复。</p>
<button onclick="location.reload()">重新加载</button></div></body></html>`;
  return new Response(html, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // 跨源字体（Google Fonts 的 CSS 与 woff2）：缓存优先——此前跨源请求
  // 直接放行，离线后远程字体全丢（正文/标题回退系统字体）。opaque 响应
  // status 为 0 但可缓存；字体内容几乎不变，缓存优先足够。
  // 写缓存挂在 event.waitUntil（延长事件生命周期），且失败只吞掉缓存错误、
  // 不影响已成功获取的响应返回（respondWith 的链路不经过 put）
  if (url.origin !== location.origin &&
      /^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) {
    const responsePromise = caches.match(request).then(cached => {
      if (cached) return cached;
      return fetch(request).then(response => {
        if (response && (response.ok || response.type === 'opaque')) {
          const clone = response.clone();
          const putPromise = caches.open(RUNTIME_CACHE)
            .then(cache => cache.put(request, clone))
            .catch(err => console.warn('[SW] 字体缓存写入失败（响应不受影响）:', err));
          event.waitUntil(putPromise);
        }
        return response;
      });
    });
    event.respondWith(responsePromise);
    return;
  }

  if (url.origin !== location.origin) return;

  // 全量下载只在实际写入后确认，旧 SW 返回普通文档时页面不会误报成功。
  if (request.headers.get('X-MDP-Cache') === 'document' && isMarkdownDoc(url)) {
    event.respondWith((async () => {
      const response = await fetch(request.url, { cache: 'no-cache' });
      if (!response.ok) return response;
      const cache = await caches.open(RUNTIME_CACHE);
      await cache.put(request.url, response);
      return new Response(null, { status: 204, headers: { 'X-MDP-Cached': '1' } });
    })().catch(() => new Response(null, { status: 503 })));
    return;
  }

  // 代码 / 入口 / 数据：网络优先（强制绕过 HTTP 缓存校验），失败回退缓存。
  // 这是防止「用户长期停留在旧版脚本」的关键：stale-while-revalidate 会让
  // 每次访问都先执行上一版 JS，而后台更新要到下一次访问才生效。
  if (isCodeAsset(url)) {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then(response => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(RUNTIME_CACHE).then(cache => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.match(request).then(cached => {
          if (cached) return cached;
          // 导航请求（首屏）给样式化离线页，其余资源维持纯文本提示
          if (request.mode === 'navigate') return offlineFallbackResponse('站点');
          return new Response(
            '离线模式下无法加载该资源', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' }
            });
        }))
    );
    return;
  }

  // 媒体资源：缓存优先 + 后台更新 + 容量上限（LRU 简化：超限删最旧一半）
  if (isMediaAsset(url)) {
    event.respondWith(
      caches.match(request).then(cached => {
        const fetchPromise = fetch(request).then(response => {
          if (response.ok) {
            const clone = response.clone();
            trimRuntimeCache()
              .then(() => caches.open(RUNTIME_CACHE))
              .then(cache => cache.put(request, clone));
          }
          return response;
        }).catch(() => cached);
        return cached || fetchPromise;
      })
    );
    return;
  }

  // Markdown 文档：网络优先，失败回退缓存。
  // 不用 stale-while-revalidate：SWR 会先返回缓存副本，导致「文档已更新但
  // 页面仍显示上一版」（作者改完文档刷新看不到改动，是真实踩过的坑）。
  // 预取仍保留价值——离线可用与弱网回退都依赖这份运行时缓存。
  if (isMarkdownDoc(url)) {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then(response => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(RUNTIME_CACHE).then(cache => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.match(request).then(cached => cached || offlineFallbackResponse('这份文档')))
    );
    return;
  }

  // 其他请求：缓存优先
  event.respondWith(
    caches.match(request).then(cached => {
      return cached || fetch(request).then(response => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(RUNTIME_CACHE).then(cache => cache.put(request, clone));
        }
        return response;
      });
    })
  );
});

self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  // 清空文档缓存（设置面板「清除文档缓存」）：仅删 .md 条目，保留静态资源
  if (event.data?.type === 'CLEAR_DOC_CACHE') {
    event.waitUntil(
      caches.open(RUNTIME_CACHE).then(cache =>
        cache.keys().then(keys =>
          Promise.all(keys.filter(req => isMarkdownDoc(new URL(req.url)))
            .map(req => cache.delete(req)))
        )
      )
    );
  }
});
