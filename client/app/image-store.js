(function(){
  const TRANSPARENT_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  const ORPHAN_IMAGE_BLOB_GRACE_MS = 24 * 60 * 60 * 1000;
  let persistentStorageRequested = false;

  function createImageBlobKey(filename = 'image') {
    const extension = /\.([a-z0-9]{1,10})$/i.exec(String(filename || ''))?.[1]?.toLowerCase();
    const randomPart = Math.random().toString(36).slice(2, 10) || 'image';
    return `img-${Date.now()}-${randomPart}${extension ? `.${extension}` : ''}`;
  }

  function imageBlobKeyCreatedAt(key = '') {
    const match = /^img-(\d{10,})-[a-z0-9]/i.exec(String(key || ''));
    const timestamp = match ? Number(match[1]) : 0;
    return Number.isFinite(timestamp) && timestamp >= 946684800000 ? timestamp : 0;
  }

  function isOrphanImageBlobSweepCandidate(
    key = '',
    { now = Date.now(), graceMs = ORPHAN_IMAGE_BLOB_GRACE_MS } = {},
  ) {
    const createdAt = imageBlobKeyCreatedAt(key);
    if (!createdAt) return false;
    const current = Number(now);
    const grace = Number(graceMs);
    if (!Number.isFinite(current) || !Number.isFinite(grace) || grace < 0) return false;
    return createdAt <= current - grace;
  }

  async function requestPersistentStorage(
    navigatorRef = typeof navigator !== 'undefined' ? navigator : null,
  ) {
    if (persistentStorageRequested) return false;
    persistentStorageRequested = true;
    const storage = navigatorRef?.storage;
    if (!storage || typeof storage.persist !== 'function') return false;
    try {
      if (typeof storage.persisted === 'function' && await storage.persisted()) return true;
      return await storage.persist() === true;
    } catch {
      return false;
    }
  }

  function closeImageDb(db) {
    try {
      db?.close?.();
    } catch {}
  }

  function createImageStore({
    dbName = 'openapi-chat-image-db-v1',
    storeName = 'images',
    indexedDBImpl = typeof indexedDB !== 'undefined' ? indexedDB : null,
  } = {}) {
    function openImageDb() {
      if (!indexedDBImpl || typeof indexedDBImpl.open !== 'function') {
        return Promise.reject(new Error('IndexedDB is unavailable.'));
      }
      return new Promise((resolve, reject) => {
        const req = indexedDBImpl.open(dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames?.contains?.(storeName)) db.createObjectStore(storeName);
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => closeImageDb(db);
          resolve(db);
        };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('IndexedDB is blocked.'));
      });
    }

    async function putImageBlob(key, blob) {
      const db = await openImageDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(blob, key);
        tx.oncomplete = () => { closeImageDb(db); resolve(); };
        tx.onerror = () => { closeImageDb(db); reject(tx.error); };
        tx.onabort = () => { closeImageDb(db); reject(tx.error || new Error('Image IndexedDB write aborted.')); };
      });
    }

    async function getImageBlob(key) {
      const db = await openImageDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => closeImageDb(db);
        tx.onerror = () => { closeImageDb(db); reject(tx.error); };
        tx.onabort = () => { closeImageDb(db); reject(tx.error || new Error('Image IndexedDB read aborted.')); };
      });
    }

    async function clearImageDb() {
      try {
        const db = await openImageDb();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).clear();
          tx.oncomplete = () => { closeImageDb(db); resolve(); };
          tx.onerror = () => { closeImageDb(db); reject(tx.error); };
          tx.onabort = () => { closeImageDb(db); reject(tx.error || new Error('Image IndexedDB clear aborted.')); };
        });
      } catch (err) {
        console.warn('clear image db failed', err);
      }
    }

    async function deleteImageDbKeys(keys = []) {
      const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
      if (!uniqueKeys.length) return;
      try {
        const db = await openImageDb();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          const store = tx.objectStore(storeName);
          uniqueKeys.forEach(key => store.delete(key));
          tx.oncomplete = () => { closeImageDb(db); resolve(); };
          tx.onerror = () => { closeImageDb(db); reject(tx.error); };
          tx.onabort = () => { closeImageDb(db); reject(tx.error || new Error('Image IndexedDB delete aborted.')); };
        });
      } catch (err) {
        console.warn('delete image db keys failed', err);
      }
    }

    async function getImageDbKeys() {
      try {
        const db = await openImageDb();
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const req = tx.objectStore(storeName).getAllKeys();
          req.onsuccess = () => resolve([...req.result]);
          req.onerror = () => reject(req.error);
          tx.oncomplete = () => closeImageDb(db);
          tx.onerror = () => { closeImageDb(db); reject(tx.error); };
          tx.onabort = () => { closeImageDb(db); reject(tx.error || new Error('Image IndexedDB key scan aborted.')); };
        });
      } catch (err) {
        console.warn('list image db keys failed', err);
        return [];
      }
    }

    return Object.freeze({ openImageDb, putImageBlob, getImageBlob, clearImageDb, deleteImageDbKeys, getImageDbKeys });
  }

  function collectIndexedDbKeys(value, keys = new Set(), seen = new WeakSet()) {
    if (!value) return keys;
    if (typeof value === 'string') {
      const marker = 'indexeddb://';
      let offset = 0;
      while ((offset = value.indexOf(marker, offset)) >= 0) {
        const start = offset + marker.length;
        let end = start;
        while (end < value.length) {
          const character = value[end];
          if (character === '"' || character === "'" || character === '<' || character === '>'
            || character === '`' || character === '\\' || character === '\r' || character === '\n') break;
          if (/\s/.test(character)) {
            let next = end;
            while (next < value.length && /\s/.test(value[next])) next += 1;
            if (value.startsWith(marker, next)) break;
            end = next;
            continue;
          }
          end += 1;
        }
        const key = value.slice(start, end).trim();
        if (key) keys.add(key);
        offset = end > start ? end : start + 1;
      }
      return keys;
    }
    if (typeof value !== 'object') return keys;
    if (seen.has(value)) return keys;
    seen.add(value);
    if (Array.isArray(value)) value.forEach(item => collectIndexedDbKeys(item, keys, seen));
    else Object.values(value).forEach(item => collectIndexedDbKeys(item, keys, seen));
    return keys;
  }

  function dataUrlToBlob(dataUrl) {
    return fetch(dataUrl).then(res => res.blob());
  }

  async function imageBlobSize(blob) {
    if (!blob) return null;
    try {
      if (typeof createImageBitmap === 'function') {
        const bmp = await createImageBitmap(blob);
        return { width: bmp.width, height: bmp.height };
      }
    } catch {}
    return new Promise(resolve => {
      const img = new Image();
      const url = URL.createObjectURL(blob);
      img.onload = () => {
        const size = { width: img.naturalWidth, height: img.naturalHeight };
        URL.revokeObjectURL(url);
        resolve(size);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  }

  function fitImageThumb(width, height, maxWidth = 360, maxHeight = 240) {
    let w = Number(width) || maxWidth;
    let h = Number(height) || maxHeight;
    if (!(w > 0 && h > 0)) return { width: maxWidth, height: maxHeight };
    const scale = Math.min(maxWidth / w, maxHeight / h, 1);
    return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
  }

  window.ChatUIApp = Object.freeze({
    ...(window.ChatUIApp || {}),
    imageStore: Object.freeze({
      TRANSPARENT_PIXEL,
      ORPHAN_IMAGE_BLOB_GRACE_MS,
      createImageStore,
      createImageBlobKey,
      imageBlobKeyCreatedAt,
      isOrphanImageBlobSweepCandidate,
      requestPersistentStorage,
      collectIndexedDbKeys,
      dataUrlToBlob,
      imageBlobSize,
      fitImageThumb,
    }),
  });
})();
