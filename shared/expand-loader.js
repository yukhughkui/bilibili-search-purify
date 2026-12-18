/**
 * 可选依赖：query-expand（ESM）。动态 import 后把 expandQuery 注入 shared/query.js。
 * 加载失败不影响主流程（退回内置词典 + n-gram + 最小同音表）。
 */
(function (global) {
  'use strict';
  const B = (global.BiliClean = global.BiliClean || {});
  let promise = null;

  function load() {
    if (promise) return promise;
    promise = (async () => {
      let mod = null;
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
          mod = await import(chrome.runtime.getURL('query-expand/query-expand.js'));
        } else {
          mod = await import(new URL('../query-expand/query-expand.js', global.document.baseURI).href);
        }
      } catch (e) {
        console.warn('[搜索结果净化] query-expand 加载失败，使用内置分词：', e && e.message);
        return null;
      }
      if (mod && typeof mod.expandQuery === 'function' && B.query && B.query.setExpander) {
        B.query.setExpander(mod.expandQuery);
        B.expand = mod;
        return mod;
      }
      return null;
    })();
    return promise;
  }

  B.loadQueryExpand = load;
})(typeof window !== 'undefined' ? window : globalThis);
