(function initChatUIAppMediaWorkflow(root) {
  // Intentionally not strict: migrated browser media/cache persistence helpers from legacy app.js.

  function createMediaWorkflow(deps = {}) {
    {
      const {
        IMAGE_DB,
        IMAGE_STORE,
        TRANSPARENT_PIXEL,
        URL,
        document = root?.document,
        fetch: rawFetch = root?.fetch?.bind(root),
        localStorage,
        normalizeError,
        parseResponseJson,
        pendingSubmitKey,
        sessionAgentJobKey,
        sessionChatJobKey,
        sessionImageJobKey,
        state,
      } = deps;
      const setTimeout = deps.setTimeout || root?.setTimeout?.bind(root);
      const clearTimeout = deps.clearTimeout || root?.clearTimeout?.bind(root);
      const AbortControllerRef = deps.AbortController || root?.AbortController;
      const imageFetchTimeoutMs = Math.max(0, Number(deps.imageFetchTimeoutMs ?? 15000) || 0);
      const imageProxyFetchTimeoutMs = Math.max(0, Number(deps.imageProxyFetchTimeoutMs ?? 60000) || 0);
      const fetch = (resource, options) => {
        const target = String(resource?.url || resource || '');
        if (/^\/api(?:\/|$)/.test(target) || !options?.headers) return rawFetch(resource, options);
        const headers = {};
        let removedAuthorization = false;
        const entries = typeof options.headers.forEach === 'function'
          ? (() => { const values = []; options.headers.forEach((value, name) => values.push([name, value])); return values; })()
          : Object.entries(options.headers);
        for (const [name, value] of entries) {
          if (String(name).toLowerCase() === 'authorization') removedAuthorization = true;
          else headers[name] = value;
        }
        return rawFetch(resource, removedAuthorization ? { ...options, headers } : options);
      };
      const imageStoreHelpers = deps.imageStoreHelpers || root.ChatUIApp?.imageStore || {};
      const imageStore = imageStoreHelpers.createImageStore
        ? imageStoreHelpers.createImageStore({ dbName: IMAGE_DB, storeName: IMAGE_STORE })
        : null;
      const batchHelpers = deps.batchHelpers || root?.ChatUISubmitWorkflowHelpers || {};
      const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
      const objectUrlByPersistedSrc = new Map();
      const ORPHAN_IMAGE_BLOB_GRACE_MS = Number(imageStoreHelpers.ORPHAN_IMAGE_BLOB_GRACE_MS) > 0
        ? Number(imageStoreHelpers.ORPHAN_IMAGE_BLOB_GRACE_MS)
        : 24 * 60 * 60 * 1000;

      function requestPersistentImageStorage() {
        try {
          if (typeof imageStoreHelpers.requestPersistentStorage === 'function') {
            Promise.resolve(imageStoreHelpers.requestPersistentStorage()).catch(() => {});
          }
        } catch {}
      }

      const openImageDb = (...args) => imageStore.openImageDb(...args);
      const putImageBlob = (...args) => {
        requestPersistentImageStorage();
        return imageStore.putImageBlob(...args);
      };
      const getImageBlob = (...args) => imageStore.getImageBlob(...args);
      const getImageDbKeys = (...args) => imageStore.getImageDbKeys(...args);

      function createImageBlobKey(filename = 'image') {
        if (typeof imageStoreHelpers.createImageBlobKey === 'function') {
          return imageStoreHelpers.createImageBlobKey(filename);
        }
        const extension = /\.([a-z0-9]{1,10})$/i.exec(String(filename || ''))?.[1]?.toLowerCase();
        const randomPart = Math.random().toString(36).slice(2, 10) || 'image';
        return `img-${Date.now()}-${randomPart}${extension ? `.${extension}` : ''}`;
      }

      function rememberObjectUrl(persistedSrc, objectUrl) {
        const persisted = String(persistedSrc || '');
        const displayUrl = String(objectUrl || '');
        if (persisted.startsWith('indexeddb://') && displayUrl.startsWith('blob:')) {
          objectUrlByPersistedSrc.set(persisted, displayUrl);
        }
        return displayUrl;
      }

      function releaseObjectUrls(keys = []) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const key of list) {
          const normalized = String(key || '').replace(/^indexeddb:\/\//, '');
          const persisted = `indexeddb://${normalized}`;
          const objectUrl = objectUrlByPersistedSrc.get(persisted);
          if (objectUrl?.startsWith('blob:')) URL.revokeObjectURL?.(objectUrl);
          objectUrlByPersistedSrc.delete(persisted);
        }
      }

      async function clearImageDb(...args) {
        releaseObjectUrls([...objectUrlByPersistedSrc.keys()]);
        return imageStore.clearImageDb(...args);
      }

      async function deleteImageDbKeys(keys, ...args) {
        releaseObjectUrls(keys || []);
        return imageStore.deleteImageDbKeys(keys, ...args);
      }

      function collectIndexedDbKeys(value, target = new Set()) {
        return imageStoreHelpers.collectIndexedDbKeys
          ? imageStoreHelpers.collectIndexedDbKeys(value, target)
          : target;
      }

      function collectStoredImageKeys(storageKey, target) {
        if (!storageKey) return;
        try { collectIndexedDbKeys(localStorage?.getItem?.(storageKey), target); } catch {}
      }

      function collectSessionImageKeys(session) {
        const keys = new Set();
        const sessionId = session?.id;
        collectIndexedDbKeys(session?.display, keys);
        collectIndexedDbKeys(session?.messages, keys);
        collectIndexedDbKeys(session?.lastGeneratedImage, keys);
        collectStoredImageKeys(sessionImageJobKey?.(sessionId), keys);
        collectStoredImageKeys(sessionChatJobKey?.(sessionId), keys);
        collectStoredImageKeys(sessionAgentJobKey?.(sessionId), keys);
        collectStoredImageKeys(
          pendingSubmitKey ? pendingSubmitKey(sessionId) : `openapi-chat-image-pending-submit-v1:${sessionId || 'default'}`,
          keys,
        );
        collectStoredImageKeys(batchHelpers.imageBatchIndexKey?.(sessionId), keys);
        const childPrefix = batchHelpers.imageBatchChildKey?.(sessionId, '');
        if (childPrefix && typeof localStorage?.key === 'function') {
          try {
            for (let index = 0; index < (Number(localStorage.length) || 0); index += 1) {
              const key = localStorage.key(index);
              if (key?.startsWith(childPrefix)) collectStoredImageKeys(key, keys);
            }
          } catch {}
        }
        try {
          collectIndexedDbKeys(state.activeRuns?.get?.(sessionId), keys);
          collectIndexedDbKeys(state.liveRuns?.get?.(sessionId), keys);
        } catch {}
        try {
          const draft = state.attachmentDrafts?.get?.(sessionId);
          if (draft) collectIndexedDbKeys(draft, keys);
          if (sessionId === state.activeSessionId) collectIndexedDbKeys(state.attachments, keys);
        } catch {}
        return [...keys];
      }

      function collectAllSessionImageKeys(sessions = state.sessions) {
        const keys = new Set();
        (sessions || []).forEach(session => {
          collectSessionImageKeys(session).forEach(key => keys.add(key));
        });
        collectIndexedDbKeys(state.attachments, keys);
        return keys;
      }

      function isSweepableOrphanImageKey(key) {
        if (typeof imageStoreHelpers.isOrphanImageBlobSweepCandidate !== 'function') return false;
        const current = Number(now());
        const safeNow = Number.isFinite(current) && current > 0 ? current : Date.now();
        return imageStoreHelpers.isOrphanImageBlobSweepCandidate(key, {
          now: safeNow,
          graceMs: ORPHAN_IMAGE_BLOB_GRACE_MS,
        }) === true;
      }

      async function deleteOrphanImageBlobs(sessions = state.sessions) {
        const retained = collectAllSessionImageKeys(sessions);
        const candidates = (await getImageDbKeys()).filter(key => !retained.has(key) && isSweepableOrphanImageKey(key));
        if (candidates.length) await deleteImageDbKeys(candidates);
      }

      async function deleteSessionImageBlobs(session, remainingSessions = null) {
        const ownKeys = new Set(collectSessionImageKeys(session));
        const retained = remainingSessions ? collectAllSessionImageKeys(remainingSessions) : new Set();
        const candidates = [...ownKeys].filter(key => !retained.has(key));
        if (candidates.length) await deleteImageDbKeys(candidates);
        if (remainingSessions) await deleteOrphanImageBlobs(remainingSessions);
      }

      const dataUrlToBlob = imageStoreHelpers.dataUrlToBlob || ((url) => fetch(url).then(res => res.blob()));

      function settleWithin(value, timeoutMs, fallback = null) {
        let timer;
        return Promise.race([
          Promise.resolve(value).catch(() => fallback),
          new Promise(resolve => { timer = setTimeout(() => resolve(fallback), timeoutMs); }),
        ]).finally(() => clearTimeout(timer));
      }

function createImageFetchSignal(timeoutMs) {
  if (typeof AbortControllerRef !== 'function' || !(timeoutMs > 0)) return { controller: null, clear: () => {} };
  const controller = new AbortControllerRef();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { controller, clear: () => clearTimeout(timer) };
}

async function fetchImageResponse(resource, options = {}, timeoutMs = 0, requireImageContentType = true) {
  const { controller, clear } = createImageFetchSignal(timeoutMs);
  try {
    const response = await fetch(resource, controller ? { ...options, signal: controller.signal } : options);
    const contentType = String(response?.headers?.get?.('content-type') || '').toLowerCase();
    if (!response?.ok || requireImageContentType && !contentType.startsWith('image/')) return { response, blob: null };
    return { response, blob: await response.blob() };
  } finally {
    clear();
  }
}const imageBlobSize=imageStoreHelpers.imageBlobSize;async function imageSrcSize(e,t={}){try{if(e?.startsWith("indexeddb://")){const s=await getImageBlob(e.replace("indexeddb://",""));return await imageBlobSize(s)}const s=e?.startsWith("data:")?await dataUrlToBlob(e):/^https?:\/\//i.test(e)?await fetchImageBlob(e,t):null;return await imageBlobSize(s)}catch{return null}}const fitImageThumb=imageStoreHelpers.fitImageThumb;async function persistImageSrc(e,t,s={}){if(!e)return s.returnDisplayUrl?{persistedSrc:e,displaySrc:e}:e;let n=null;if(e.startsWith("data:"))n=await dataUrlToBlob(e);else{if(!/^https?:\/\//i.test(e))return s.returnDisplayUrl?{persistedSrc:e,displaySrc:e}:e;n=await fetchImageBlob(e,s)}const a=createImageBlobKey(t||"image.png");await putImageBlob(a,n);const i=`indexeddb://${a}`;if(!s.returnDisplayUrl)return i;const o=rememberObjectUrl(i,URL.createObjectURL(n));const m=String(n?.type||"").trim().toLowerCase();return{persistedSrc:i,displaySrc:o,mime:m}}async function persistImageBlob(e,t,s={}){if(!e||typeof e!=="object")return s.returnDisplayUrl?{persistedSrc:"",displaySrc:"",mime:""}:"";const r=Number(e.size);if(!Number.isFinite(r)||r<=0)throw new Error("图片数据为空，请重试。");const a=createImageBlobKey(t||"image.png");await putImageBlob(a,e);const i=`indexeddb://${a}`;if(!s.returnDisplayUrl)return i;const o=rememberObjectUrl(i,URL.createObjectURL(e));const m=String(e.type||"").split(";")[0].trim().toLowerCase();return{persistedSrc:i,displaySrc:o,mime:m}}async function fetchImageBlob(e, { baseUrl: t = "", apiKey: s = "" } = {}) {
  const headers = { ...s ? { Authorization: `Bearer ${s}` } : {} };
  try {
    const direct = await fetchImageResponse(e, { headers }, imageFetchTimeoutMs);
    if (direct.blob) return direct.blob;
  } catch {}
  let proxy;
  try {
    proxy = await fetchImageResponse('/api/image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: t, apiKey: s, url: e }),
    }, imageProxyFetchTimeoutMs, false);
  } catch (error) {
    const message = error?.name === 'AbortError'
      ? '图片已返回，但下载图片超时，请检查网络后重试'
      : '图片已返回，但下载图片失败，请检查网络后重试';
    throw new Error(message);
  }
  if (!proxy.response?.ok) {
    const payload = await parseResponseJson(proxy.response);
    throw new Error(normalizeError(null, payload));
  }
  if (!proxy.blob) throw new Error('图片地址无法直接加载，请检查 Endpoint 配置，或使用返回 base64 图片的接口');
  return proxy.blob;
}function setStableImageBox(e,t={},s="generic"){if(!e)return;const n=Number(t.width||e.dataset.thumbWidth||e.dataset.markdownWidth||e.getAttribute("width")),a=Number(t.height||e.dataset.thumbHeight||e.dataset.markdownHeight||e.getAttribute("height"));if("generated"===s){const w=n>0?n:180,h=a>0?a:120,boxHeight=120,boxWidth=Math.max(1,Math.min(360,Math.round(boxHeight*w/h)));e.width=boxWidth;e.height=boxHeight;e.dataset.thumbWidth=String(boxWidth);e.dataset.thumbHeight=String(boxHeight);e.style.setProperty("--thumb-w",boxWidth+"px");e.style.setProperty("--thumb-h",boxHeight+"px");e.style.width="auto";e.style.height=boxHeight+"px";e.style.aspectRatio="auto";e.style.objectFit="contain";return}let i=n>0?n:"generated"===s?180:"markdown"===s?320:160,o=a>0?a:"generated"===s?120:"markdown"===s?180:120;const r="generated"===s?180:"markdown"===s?520:160,l="generated"===s?120:"markdown"===s?360:130,d=Math.min(r/i,l/o,1);i=Math.round(i*d),o=Math.round(o*d),i>0&&o>0&&(e.width=i,e.height=o,e.dataset.thumbWidth=String(i),e.dataset.thumbHeight=String(o),"markdown"===s&&(e.dataset.markdownWidth=String(i),e.dataset.markdownHeight=String(o),e.dataset.markdownMediaPending=e.complete?"0":"1"),e.style.setProperty("--thumb-w",i+"px"),e.style.setProperty("--thumb-h",o+"px"),e.style.setProperty("--markdown-media-w",i+"px"),e.style.setProperty("--markdown-media-h",o+"px"),e.style.width=i+"px",e.style.height=o+"px",e.style.aspectRatio=`${i}/${o}`,e.style.objectFit="contain")}function stabilizeMarkdownMediaBoxes(e=document){e.querySelectorAll?.(".markdown-body img:not(.generated-thumb):not(.user-attachment-image)").forEach(e=>{setStableImageBox(e,{},"markdown");if(e.dataset.markdownMediaBound==="1")return;e.dataset.markdownMediaBound="1";const done=()=>{e.dataset.markdownMediaPending="0";if(e.naturalWidth>0&&e.naturalHeight>0)setStableImageBox(e,{width:e.naturalWidth,height:e.naturalHeight},"markdown");root.ChatUIScrollCoordinator?.notifyLayoutChange?.("markdown-image")};try{e.complete?done():(e.addEventListener("load",done,{once:!0}),e.addEventListener("error",done,{once:!0}))}catch{}})}function stabilizeImageBoxes(e=document){e.querySelectorAll("img.generated-thumb").forEach(e=>setStableImageBox(e,{},"generated")),e.querySelectorAll("img.user-attachment-image").forEach(e=>setStableImageBox(e,{},"user")),stabilizeMarkdownMediaBoxes(e)}async function resolvePersistedImages(e=document){const t=[...e.querySelectorAll('img[data-persisted-src], img[src^="indexeddb://"], a[data-persisted-href], a[href^="indexeddb://"], button[data-persisted-href]')];await Promise.all(t.map(async e=>{const t="IMG"===e.tagName,s=t?e.dataset.persistedSrc||e.getAttribute("src")||"":e.dataset.persistedHref||e.getAttribute("href")||"";if(!s.startsWith("indexeddb://"))return;const n=s.replace("indexeddb://",""),a=t?String(e.getAttribute("src")||""):"",i=a.startsWith("blob:")?rememberObjectUrl(s,a):objectUrlByPersistedSrc.get(s)||"";if(t&&(setStableImageBox(e,{},e.classList.contains("generated-thumb")?"generated":"user"),e.dataset.persistedSrc=s,e.classList.remove("image-missing")),i){if(t){e.dataset.objectUrl=i,e.dataset.persistedUrl=s,e.setAttribute("src",i),e.classList.remove("image-restoring","image-missing")}else"A"===e.tagName?e.setAttribute("href",s):e.dataset.persistedHref=s;return}t&&(e.classList.add("image-restoring"),e.alt=e.alt||"\u56fe\u7247\u52a0\u8f7d\u4e2d",a.startsWith("indexeddb://")&&e.setAttribute("src",TRANSPARENT_PIXEL));try{const a=await getImageBlob(n);if(!a){t&&(e.classList.remove("image-restoring"),e.classList.add("image-missing"),e.alt="\u56fe\u7247\u7f13\u5b58\u4e0d\u5b58\u5728\uff0c\u8bf7\u91cd\u65b0\u751f\u6210");return}const i=rememberObjectUrl(s,URL.createObjectURL(a));e.dataset.persistedUrl=s,t?e.dataset.objectUrl=i:"A"===e.tagName?e.dataset.persistedHref=s:e.dataset.persistedHref=s,t?(e.onload=()=>{setStableImageBox(e,{width:e.dataset.thumbWidth,height:e.dataset.thumbHeight},e.classList.contains("generated-thumb")?"generated":"user"),e.classList.remove("image-restoring","image-missing")},e.onerror=()=>{e.classList.remove("image-restoring"),e.classList.add("image-missing")},e.setAttribute("src",i),e.complete&&e.naturalWidth>0&&(setStableImageBox(e,{width:e.dataset.thumbWidth,height:e.dataset.thumbHeight},e.classList.contains("generated-thumb")?"generated":"user"),e.classList.remove("image-restoring","image-missing"))):"A"===e.tagName?e.setAttribute("href",s):null}catch(s){t&&e.classList.remove("image-restoring"),console.warn("restore image failed",s)}}))}
      return Object.freeze({ openImageDb, putImageBlob, getImageBlob, clearImageDb, deleteImageDbKeys, getImageDbKeys, collectIndexedDbKeys, collectSessionImageKeys, collectAllSessionImageKeys, deleteOrphanImageBlobs, deleteSessionImageBlobs, dataUrlToBlob, settleWithin, imageBlobSize, imageSrcSize, fitImageThumb, persistImageSrc, persistImageBlob, fetchImageBlob, setStableImageBox, stabilizeImageBoxes, resolvePersistedImages });
    }
  }

  const api = Object.freeze({ createMediaWorkflow });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppMediaWorkflow = api;
  if (root?.window) root.window.ChatUIAppMediaWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
