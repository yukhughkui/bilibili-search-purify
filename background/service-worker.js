/**
 * Service Worker（MV3）：只做初始化与设置读取，不直连 B 站接口。
 * 注意：扩展后台直连 api.bilibili.com 会触发 412 风控（侦察实测），
 * 网络层如果要做，必须放到页面上下文（MAIN world）随页面自身请求走，二期实现。
 */
const KEY = 'biliClean.settings.v1';
const AREA = 'sync';

const DEFAULTS = {
  enabled: true,
  preset: 'balanced',
  sortPreference: 'relevance',
  theme: 'auto',
  ui: { mode: 'auto', showCapsule: true, showShiftMark: true, bannerShowFiltered: true },
  bm25: { k1: 1.2, bTitle: 0.7, bTags: 0.55, bDesc: 0.9, bAuthor: 0.75, idfFloor: 0.2, idfMode: 'floored', idfMax: 6 },
  field: { title: 3, tags: 1.1, desc: 0.7, author: 0.4 },
  term: { phraseWhole: 1.2, phraseSeg: 1, word: 1, confirmed: 1.15, bigram: 0.6, unigram: 0.25, maxCount: 12 },
  bonus: { em: 0.8, emCap: 2.4, phraseWhole: 2, phraseDesc: 1, coverageWeight: 0.15, typeFit: 0.5 },
  penalty: { junkTitle: 0.8, lowInteraction: 1, keywordStuff: 0.5 },
  recency: {
    enabled: true,
    unknownAsNew: false,
    d: { tutorial: 0.12, news: 0.35, entertainment: 0.25, default: 0.18 },
    halfLifeDays: { tutorial: 720, news: 14, entertainment: 180, default: 365 }
  },
  eng: {
    beta: { tutorial: 0.45, news: 0.5, entertainment: 0.8, default: 0.5 },
    playWeight: 0.6,
    qualityWeight: 0.4,
    qualityTarget: 0.08,
    minPlayForPenalty: 100000
  },
  rules: {
    ad: { enabled: true, mode: 'hide', weakMode: 'down' },
    junk: { enabled: true, mode: 'down' },
    irrelevant: { enabled: true, mode: 'hide', minCoverage: 0 },
    duplicate: { enabled: true, mode: 'fold', jaccard: 0.88, durationTolerance: 0.2 },
    shortClip: { enabled: true, mode: 'down', maxSec: 45, minCoverage: 0.5 },
    diversity: { enabled: true, mode: 'shift', maxPerAuthorInTop10: 2 },
    matrix: { enabled: true, mode: 'hide', maxPlay: 5, minHashtags: 2 }
  },
  flow: { minKeep: 6, bannerShowFiltered: true, topAnchorPenalty: 0, fetch: { defaultPages: 2, maxPages: 4 } },
  synonym: { enabled: true, weight: 0.5, triggerCoverage: 0.5 },
  blacklist: { ids: [] }
};

/**
 * 统一从这里打开设置页。
 * 背景：内容脚本里 chrome.runtime.openOptionsPage 在 Edge 上会静默失败（不弹页也不报错），
 * 所以所有入口都改为向 SW 发消息，由扩展上下文用 chrome.tabs.create 显式开标签页。
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'bc:openOptions') return;
  try {
    chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') }, () => {
      const err = chrome.runtime.lastError;
      sendResponse({ ok: !err, error: err ? err.message : '' });
    });
  } catch (e) {
    sendResponse({ ok: false, error: String(e && e.message) });
  }
  return true;
});

chrome.runtime.onInstalled.addListener(async (details) => {  const got = await chrome.storage[AREA].get([KEY]);
  if (!got[KEY]) {
    await chrome.storage[AREA].set({ [KEY]: DEFAULTS });
    return;
  }
  if (details.reason === 'update') {
    // 补上新增的默认键，不覆盖用户改过的值
    const merged = merge(DEFAULTS, got[KEY]);
    await chrome.storage[AREA].set({ [KEY]: merged });
  }
});

function merge(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch === undefined ? base : patch;
  const out = Array.isArray(base) ? [] : { ...base };
  Object.keys(patch).forEach((k) => {
    out[k] = merge(out[k], patch[k]);
  });
  return out;
}
