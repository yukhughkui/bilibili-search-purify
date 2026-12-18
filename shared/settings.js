/**
 * 设置持久化。
 * - 扩展环境：chrome.storage.sync（跨设备同步，popup / 设置页 / content script 共用）
 * - 夹具页（file:// 或普通 http）：localStorage 降级，保证静态测试页能验证「设置生效」
 * 对外：load / save / patch / set / reset / subscribe / addToBlacklist
 */
(function (global) {
  'use strict';
  const B = (global.BiliClean = global.BiliClean || {});
  const KEY = 'biliClean.settings.v1';
  const AREA = 'sync';

  let cached = null;
  let loading = null;
  const listeners = new Set();

  function hasChromeStorage() {
    return typeof chrome !== 'undefined' && chrome.storage && chrome.storage[AREA];
  }

  function chromeGet() {
    return new Promise((resolve) => {
      try {
        chrome.storage[AREA].get([KEY], (res) => resolve((res && res[KEY]) || null));
      } catch (e) {
        resolve(null);
      }
    });
  }

  function chromeSet(value) {
    return new Promise((resolve) => {
      try {
        chrome.storage[AREA].set({ [KEY]: value }, () => resolve());
      } catch (e) {
        resolve();
      }
    });
  }

  function localGet() {
    try {
      const raw = global.localStorage && global.localStorage.getItem(KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function localSet(value) {
    try {
      global.localStorage && global.localStorage.setItem(KEY, JSON.stringify(value));
    } catch (e) {
      /* 隐私模式等场景忽略 */
    }
  }

  function emit(next, meta) {
    cached = next;
    listeners.forEach((fn) => {
      try {
        fn(next, meta || {});
      } catch (e) {
        console.error('[搜索结果净化] 设置监听器异常', e);
      }
    });
  }

  async function load(force) {
    if (cached && !force) return cached;
    if (loading && !force) return loading;
    loading = (async () => {
      const raw = hasChromeStorage() ? await chromeGet() : localGet();
      const cfg = B.config.sanitize(raw || {});
      cached = cfg;
      loading = null;
      return cfg;
    })();
    return loading;
  }

  async function save(next) {
    const cfg = B.config.sanitize(next);
    if (hasChromeStorage()) await chromeSet(cfg);
    else localSet(cfg);
    emit(cfg, { source: 'save' });
    return cfg;
  }

  async function patch(partial) {
    const cur = await load();
    return save(B.config.merge(cur, partial));
  }

  async function set(path, value) {
    const cur = await load();
    const next = B.config.clone(cur);
    B.config.setPath(next, path, value);
    // 手改任意参数后，preset 标记为自定义（保留档位名会误导用户）
    next.preset = 'custom';
    return save(next);
  }

  async function applyPresetToSaved(name) {
    const cur = await load();
    return save(B.config.applyPreset(cur, name));
  }

  async function reset() {
    const cfg = B.config.clone(B.config.DEFAULTS);
    return save(cfg);
  }

  async function addToBlacklist(id) {
    const cur = await load();
    if (!id) return cur;
    const ids = Array.from(new Set([...(cur.blacklist.ids || []), id]));
    const next = B.config.clone(cur);
    next.blacklist.ids = ids;
    return save(next);
  }

  async function removeFromBlacklist(id) {
    const cur = await load();
    const next = B.config.clone(cur);
    next.blacklist.ids = (next.blacklist.ids || []).filter((x) => x !== id);
    return save(next);
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // 跨上下文（popup / 设置页 / 另一个标签页）同步
  if (hasChromeStorage() && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== AREA || !changes[KEY]) return;
      const cfg = B.config.sanitize(changes[KEY].newValue || {});
      emit(cfg, { source: 'external' });
    });
  } else if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('storage', (ev) => {
      if (ev.key !== KEY || !ev.newValue) return;
      try {
        emit(B.config.sanitize(JSON.parse(ev.newValue)), { source: 'external' });
      } catch (e) {
        /* ignore */
      }
    });
  }

  B.settings = {
    KEY,
    load,
    save,
    patch,
    set,
    reset,
    applyPreset: applyPresetToSaved,
    addToBlacklist,
    removeFromBlacklist,
    subscribe,
    hasChromeStorage
  };
})(typeof window !== 'undefined' ? window : globalThis);
