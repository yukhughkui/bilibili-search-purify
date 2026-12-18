/**
 * 语料统计与查询模型的二次加工（文档 3.2 D / 3.3 / 4.1）。
 * 语料 = 本次采集到的结果集（插件唯一能拿到的闭环语料）。
 */
(function (global) {
  'use strict';
  const B = (global.BiliClean = global.BiliClean || {});

  const FIELDS = ['title', 'tags', 'desc', 'author'];

  function stripTags(html) {
    return String(html || '').replace(/<[^>]*>/g, ' ');
  }

  function fieldTexts(item) {
    const q = B.query;
    return {
      title: q.matchText(item.title || stripTags(item.titleHtml || '')),
      tags: q.matchText((item.tags || []).join(' ')),
      desc: q.matchText(item.desc || ''),
      author: q.matchText((item.author && item.author.name) || '')
    };
  }

  function charLen(text) {
    return Array.from(String(text || '').replace(/\s+/g, '')).length;
  }

  function countOccurrences(hay, needle) {
    if (!hay || !needle) return 0;
    let count = 0;
    let from = 0;
    while (true) {
      const idx = hay.indexOf(needle, from);
      if (idx < 0) break;
      count += 1;
      from = idx + 1; // 允许重叠，按文档 4.1
    }
    return count;
  }

  function buildStats(items) {
    const texts = new Map();
    items.forEach((it) => texts.set(it.id, fieldTexts(it)));

    const avgLen = {};
    FIELDS.forEach((f) => {
      let sum = 0;
      let n = 0;
      texts.forEach((t) => {
        const len = charLen(t[f]);
        if (len > 0) {
          sum += len;
          n += 1;
        }
      });
      avgLen[f] = n ? sum / n : 1;
    });

    const dfCache = new Map();
    function df(term) {
      if (dfCache.has(term)) return dfCache.get(term);
      let n = 0;
      texts.forEach((t) => {
        if (t.title.indexOf(term) >= 0 || t.tags.indexOf(term) >= 0 || t.desc.indexOf(term) >= 0) n += 1;
      });
      dfCache.set(term, n);
      return n;
    }

    function idf(term, cfg) {
      const N = Math.max(1, items.length);
      const d = df(term);
      if (cfg.bm25.idfMode === 'flat') return 1;
      let v = Math.log(1 + (N - d + 0.5) / (d + 0.5));
      if (cfg.bm25.idfMode === 'floored') v = Math.max(cfg.bm25.idfFloor, v);
      else v = Math.max(0, v);
      return Math.min(cfg.bm25.idfMax || 6, v);
    }

    return { N: items.length, texts, avgLen, df, idf };
  }

  /** 从 titleHtml 的 <em> 反推 B 站自己的切词结果：升级为 confirmed，并剔除被覆盖的 n-gram */
  function applyHighlightBootstrap(qm, items, stats, cfg) {
    const emRe = /<em[^>]*>([\s\S]*?)<\/em>/gi;
    const freq = new Map();
    items.forEach((it) => {
      if (!it.titleHtml) return;
      let m;
      emRe.lastIndex = 0;
      while ((m = emRe.exec(it.titleHtml))) {
        const cand = B.query.normalize(stripTags(m[1])).replace(/\s+/g, '');
        if (!cand) continue;
        if (Array.from(cand).length < 2 && !/^[a-z0-9]{2,}$/.test(cand)) continue;
        if (qm.whole.indexOf(cand) < 0 && cand.indexOf(qm.whole) < 0) continue;
        freq.set(cand, (freq.get(cand) || 0) + 1);
      }
    });
    if (!freq.size) return qm.terms;

    const confirmed = [];
    freq.forEach((count, cand) => {
      // 顺手做一次「跨条目出现 ≥2 次 → 推测合理切分」的消歧，但不覆盖已有的更高权重词条
      confirmed.push({ text: cand, count });
    });

    const terms = qm.terms.slice();
    confirmed.forEach(({ text }) => {
      // 剔除被 confirmed 覆盖的 n-gram，避免重复计分
      for (let i = terms.length - 1; i >= 0; i--) {
        const t = terms[i];
        if ((t.type === 'bigram' || t.type === 'unigram') && text.indexOf(t.text) >= 0) terms.splice(i, 1);
      }
      const exist = terms.find((t) => t.text === text);
      if (exist) {
        if (exist.weight < cfg.term.confirmed) {
          exist.weight = cfg.term.confirmed;
          exist.type = 'confirmed';
        }
      } else {
        terms.push({ text, type: 'confirmed', weight: cfg.term.confirmed, fromQuery: true });
      }
    });

    qm.confirmed = confirmed.map((c) => c.text);
    return terms
      .sort((a, b) => b.weight - a.weight)
      .slice(0, Math.max(4, cfg.term.maxCount || 12));
  }

  /** 按需、限权的同义扩展（文档 3.3） */
  function maybeExpandSynonyms(qm, terms, stats, cfg) {
    if (!cfg.synonym.enabled) return terms;
    const main = terms.filter((t) => t.type === 'phrase' || t.type === 'word' || t.type === 'confirmed');
    if (!main.length) return terms;
    const N = Math.max(1, stats.N);
    const ratio = main.reduce((sum, t) => sum + stats.df(t.text), 0) / (N * main.length);
    if (ratio >= cfg.synonym.triggerCoverage) return terms;

    const out = terms.slice();
    const added = [];
    const groups = B.dictionary.SYNONYMS;
    main.forEach((m) => {
      groups.forEach((group) => {
        if (group.indexOf(m.text) < 0) return;
        group.forEach((word) => {
          if (word === m.text) return;
          if (Array.from(word).length < 2) return;
          if (out.some((t) => t.text === word)) return;
          if (stats.df(word) === 0) return; // 语料里根本不出现，加了也没用
          out.push({ text: word, type: 'synonym', weight: cfg.synonym.weight, fromQuery: true, source: m.text });
          added.push({ text: word, source: m.text });
        });
      });
    });
    qm.synonyms = added;
    return out
      .sort((a, b) => b.weight - a.weight)
      .slice(0, Math.max(6, cfg.term.maxCount || 12));
  }

  B.stats = {
    FIELDS,
    fieldTexts,
    charLen,
    countOccurrences,
    buildStats,
    applyHighlightBootstrap,
    maybeExpandSynonyms
  };
})(typeof window !== 'undefined' ? window : globalThis);
