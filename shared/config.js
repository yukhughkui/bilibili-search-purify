/**
 * 默认参数与三档预设。
 * 数值来源：research/相关性排序与过滤规则设计.md 第 9 节。
 * 所有规则读取此配置；排序器不读 DOM、不认 B 站字段名。
 */
(function (global) {
  'use strict';
  const B = (global.BiliClean = global.BiliClean || {});

  const DEFAULTS = {
    enabled: true,
    preset: 'balanced',
    sortPreference: 'relevance', // relevance | new | quality
    theme: 'auto',
    ui: { mode: 'auto', showCapsule: true, showShiftMark: true, bannerShowFiltered: true },

    // 4.1 BM25 变体
    bm25: {
      k1: 1.2,
      bTitle: 0.70,
      bTags: 0.55,
      bDesc: 0.90,
      bAuthor: 0.75,
      idfFloor: 0.20,
      idfMode: 'floored', // local | floored | flat
      idfMax: 6
    },
    // 字段权重
    field: { title: 3.0, tags: 1.1, desc: 0.7, author: 0.4 },
    // 3.2 分词词条权重
    term: {
      phraseWhole: 1.20,
      phraseSeg: 1.00,
      word: 1.00,
      confirmed: 1.15,
      bigram: 0.60,
      unigram: 0.25,
      maxCount: 12
    },
    // 4.2 加分项
    bonus: {
      em: 0.8,
      emCap: 2.4,
      phraseWhole: 2.0,
      phraseDesc: 1.0,
      coverageWeight: 0.15,
      typeFit: 0.5
    },
    // 4.3 负向项（正数表示扣分额度）
    penalty: { junkTitle: 0.8, lowInteraction: 1.0, keywordStuff: 0.5 },

    // 5 时效
    recency: {
      enabled: true,
      unknownAsNew: false,
      d: { tutorial: 0.12, news: 0.35, entertainment: 0.25, default: 0.18 },
      halfLifeDays: { tutorial: 720, news: 14, entertainment: 180, default: 365 }
    },
    // 4.4 互动弱信号
    eng: {
      beta: { tutorial: 0.45, news: 0.50, entertainment: 0.80, default: 0.50 },
      playWeight: 0.6,
      qualityWeight: 0.4,
      qualityTarget: 0.08,
      minPlayForPenalty: 100000
    },
    // 7 规则
    rules: {
      ad: { enabled: true, mode: 'hide', weakMode: 'down' },
      junk: { enabled: true, mode: 'down' },
      irrelevant: { enabled: true, mode: 'hide', minCoverage: 0 },
      duplicate: { enabled: true, mode: 'fold', jaccard: 0.88, durationTolerance: 0.20 },
      shortClip: { enabled: true, mode: 'down', maxSec: 45, minCoverage: 0.5 },
      diversity: { enabled: true, mode: 'shift', maxPerAuthorInTop10: 2 },
      matrix: { enabled: true, mode: 'hide', maxPlay: 5, minHashtags: 2 }
    },
    // 6 / 7.7 流程
    flow: {
      minKeep: 6,
      bannerShowFiltered: true,
      topAnchorPenalty: 0,
      fetch: { defaultPages: 2, maxPages: 4 }
    },
    synonym: { enabled: true, weight: 0.50, triggerCoverage: 0.5 },
    // 用户在解释面板点「这条其实不相关」写入的本地黑名单
    blacklist: { ids: [] }
  };

  // 9.4 三档预设：只覆盖差异项，其余沿用默认
  const PRESETS = {
    strict: {
      rules: { irrelevant: { mode: 'hide' }, ad: { mode: 'hide' } },
      bm25: { idfFloor: 0.20 },
      eng: { beta: { tutorial: 0.45, news: 0.45, entertainment: 0.45, default: 0.45 } },
      term: { bigram: 0.50 }
    },
    balanced: {
      rules: { irrelevant: { mode: 'hide' }, ad: { mode: 'hide' } },
      bm25: { idfFloor: 0.20 },
      eng: { beta: { tutorial: 0.50, news: 0.50, entertainment: 0.50, default: 0.50 } },
      term: { bigram: 0.60 }
    },
    lenient: {
      rules: { irrelevant: { mode: 'down' }, ad: { mode: 'down' } },
      bm25: { idfFloor: 0.10 },
      eng: { beta: { tutorial: 0.80, news: 0.80, entertainment: 0.80, default: 0.80 } },
      term: { bigram: 0.75 },
      flow: { minKeep: 10 }
    }
  };

  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  function isPlain(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  /** 深合并：patch 覆盖 base，未知键忽略（防止旧版本残留键污染） */
  function merge(base, patch) {
    if (Array.isArray(patch)) return clone(patch);
    if (!isPlain(patch)) return patch === undefined ? clone(base) : patch;
    const out = isPlain(base) ? clone(base) : {};
    Object.keys(patch).forEach((k) => {
      out[k] = isPlain(patch[k]) ? merge(out[k] || {}, patch[k]) : clone(patch[k]);
    });
    return out;
  }

  /** 只保留 DEFAULTS 里存在的键，避免脏数据 */
  function sanitize(input) {
    const base = clone(DEFAULTS);
    const patch = {};
    (function walk(def, src, dst) {
      if (!isPlain(src)) return;
      Object.keys(def).forEach((k) => {
        if (!(k in src)) return;
        if (isPlain(def[k]) && Object.keys(def[k]).length) {
          dst[k] = isPlain(dst[k]) ? dst[k] : {};
          walk(def[k], src[k], dst[k]);
          // 用户可能把 beta 存成标量（预设写入），允许原样保留
          if (isPlain(src[k]) && !Object.keys(dst[k]).length) dst[k] = clone(src[k]);
        } else if (Array.isArray(def[k])) {
          dst[k] = clone(src[k]);
        } else {
          dst[k] = src[k];
        }
      });
    })(DEFAULTS, input, patch);
    return merge(base, patch);
  }

  function withPreset(name) {
    if (!PRESETS[name]) return clone(DEFAULTS);
    return merge(merge(clone(DEFAULTS), PRESETS[name]), { preset: name });
  }

  function applyPreset(cfg, name) {
    if (!PRESETS[name]) return cfg;
    return merge(cfg, merge(PRESETS[name], { preset: name }));
  }

  /** 读取路径 a.b.c */
  function getPath(obj, path, fallback) {
    let cur = obj;
    const parts = String(path).split('.');
    for (const p of parts) {
      if (cur === undefined || cur === null) return fallback;
      cur = cur[p];
    }
    return cur === undefined ? fallback : cur;
  }

  function setPath(obj, path, value) {
    const parts = String(path).split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!isPlain(cur[parts[i]])) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
    return obj;
  }

  /** 意图相关的参数取档：允许配置整体被预设写成标量 */
  function perIntent(value, intent) {
    if (isPlain(value)) return value[intent] === undefined ? value.default : value[intent];
    return value;
  }

  B.config = {
    DEFAULTS,
    PRESETS,
    clone,
    merge,
    sanitize,
    withPreset,
    applyPreset,
    getPath,
    setPath,
    perIntent
  };
})(typeof window !== 'undefined' ? window : globalThis);
