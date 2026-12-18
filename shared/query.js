/**
 * 查询理解（文档第 3 节）：
 * 归一化 → 三段分词腿（分段短语 / 词典词 / 字符 n-gram）→ 意图分类。
 * 高亮反推（em）与同义扩展需要语料统计，分别在 stats.js 里完成。
 */
(function (global) {
  'use strict';
  const B = (global.BiliClean = global.BiliClean || {});
  const D = B.dictionary;

  const DICT_SET = new Set(D.DICT);
  const EDGE_PUNCT = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
  const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu;
  const MAX_DICT_LEN = 8;

  // query-expand 模块（可选）：专名保护 / 错字变体 / 领域词
  let expander = null;
  function setExpander(fn) {
    expander = typeof fn === 'function' ? fn : null;
  }

  function normalize(raw) {
    let s = String(raw == null ? '' : raw).normalize('NFKC');
    s = s.replace(EMOJI, ' ');
    s = s.toLowerCase();
    s = s.replace(/\s+/g, ' ').trim();
    s = s.replace(EDGE_PUNCT, '');
    return s;
  }

  function isStopword(seg) {
    return D.STOPWORDS.indexOf(seg) >= 0;
  }

  /** 词典最长匹配；返回命中的词与未被覆盖的片段 */
  function dictSegment(seg) {
    const words = [];
    const covered = new Array(seg.length).fill(false);
    let i = 0;
    while (i < seg.length) {
      let hit = null;
      for (let len = Math.min(MAX_DICT_LEN, seg.length - i); len >= 2; len--) {
        const sub = seg.slice(i, i + len);
        if (DICT_SET.has(sub)) {
          hit = sub;
          break;
        }
      }
      // 单字符词典词（如「的」）不进词典，避免噪声
      if (hit) {
        words.push(hit);
        for (let k = 0; k < hit.length; k++) covered[i + k] = true;
        i += hit.length;
      } else {
        i += 1;
      }
    }
    const runs = [];
    let cur = '';
    for (let k = 0; k < seg.length; k++) {
      if (!covered[k]) {
        cur += seg[k];
      } else if (cur) {
        runs.push(cur);
        cur = '';
      }
    }
    if (cur) runs.push(cur);
    return { words, runs };
  }

  function detectIntent(norm, segments) {
    const has = (list) => list.some((w) => norm.indexOf(w) >= 0);
    if (has(D.INTENT_WORDS.tutorial)) return 'tutorial';
    if (has(D.INTENT_WORDS.news) || /(^|\s)20\d{2}(\s|$)/.test(norm) || /v\d+(\.\d+)+/.test(norm)) return 'news';
    if (
      has(D.INTENT_WORDS.entertainment) ||
      (segments.length === 1 && Array.from(segments[0]).length <= 2 && D.WORK_NAMES.indexOf(segments[0]) >= 0)
    ) {
      return 'entertainment';
    }
    return 'default';
  }

  /** 查询字符集（用于 keyword_stuff 判定） */
  function queryChars(segments) {
    const out = new Set();
    segments.forEach((seg) => {
      Array.from(seg).forEach((ch) => {
        if (/[\u4e00-\u9fff]/.test(ch)) out.add(ch);
      });
      seg.split(/[^a-z0-9+#.]+/).forEach((w) => {
        if (w && w.length >= 2) out.add(w);
      });
    });
    return Array.from(out);
  }

  function build(query, cfg) {
    const t = cfg.term;
    const norm = normalize(query);
    const segments = norm.split(' ').filter((s) => s && !isStopword(s));
    const whole = segments.join('');
    const terms = [];
    const index = new Map();

    function add(text, type, weight) {
      if (!text) return;
      const key = text;
      const exist = index.get(key);
      if (exist) {
        if (weight > exist.weight) {
          exist.type = type;
          exist.weight = weight;
        }
        return;
      }
      const term = { text, type, weight, fromQuery: true };
      index.set(key, term);
      terms.push(term);
    }

    // A. 分段整体 + 整条查询
    if (whole) add(whole, 'phrase', t.phraseWhole);
    segments.forEach((seg) => {
      if (seg !== whole) add(seg, 'phrase', t.phraseSeg);
    });

    // B. 词典切分；C. 未覆盖片段产 n-gram
    let bigramBudget = 8;
    let unigramBudget = 8;
    segments.forEach((seg) => {
      const { words, runs } = dictSegment(seg);
      words.forEach((w) => add(w, 'word', t.word));
      const ngramSource = words.length ? runs : [seg];
      ngramSource.forEach((run) => {
        const chars = Array.from(run);
        for (let i = 0; i + 1 < chars.length && bigramBudget > 0; i++) {
          const bg = chars[i] + chars[i + 1];
          if (bg.trim().length < 2) continue;
          add(bg, 'bigram', t.bigram);
          bigramBudget -= 1;
        }
        chars.forEach((ch) => {
          if (unigramBudget <= 0) return;
          if (!/[\u4e00-\u9fff]/.test(ch)) return;
          add(ch, 'unigram', t.unigram);
          unigramBudget -= 1;
        });
      });
    });

    // 同音 / 形近变体（壁/璧）：只对完整词条替换一个字，权重略低，用于召回与覆盖
    const HOMO = D.HOMOPHONES || {};
    let variantCount = 0;
    terms.slice().forEach((term) => {
      if (variantCount >= 4) return;
      if (['phrase', 'word', 'confirmed'].indexOf(term.type) < 0) return;
      const chars = Array.from(term.text);
      for (let i = 0; i < chars.length; i++) {
        const alts = HOMO[chars[i]];
        if (!alts || !alts.length) continue;
        const altText = chars.slice(0, i).join('') + alts[0] + chars.slice(i + 1).join('');
        if (altText === term.text) continue;
        add(altText, 'variant', term.weight * 0.85);
        variantCount += 1;
        break;
      }
    });

    // query-expand：专名保护 + 错字变体 + 领域词（取不到就跳过，内置逻辑仍可用）
    let protectedNames = [];
    if (expander) {
      let ex = null;
      try {
        ex = expander(norm);
      } catch (e) {
        ex = null;
      }
      if (ex) {
        protectedNames = (ex.protectedNames || []).filter((n) => n && norm.indexOf(n) >= 0);
        protectedNames.forEach((name) => {
          add(name, 'name', Math.max(t.confirmed, t.phraseWhole));
        });
        (ex.variants || []).slice(0, 4).forEach((v) => {
          if (!v || !v.text) return;
          if (!index.has(v.text)) add(v.text, 'variant', t.word * 0.7);
        });
        (ex.terms || []).forEach((item) => {
          if (!item || !item.text || index.has(item.text)) return;
          if (item.type === 'word') add(item.text, 'word', t.word);
          else if (item.type === 'name') add(item.text, 'name', t.confirmed);
        });
      }
    }

    const intent = detectIntent(norm, segments);
    const maxCount = Math.max(4, t.maxCount || 12);
    const ordered = terms
      .slice()
      .sort((a, b2) => b2.weight - a.weight)
      .slice(0, maxCount);

    return {
      raw: String(query == null ? '' : query),
      norm,
      whole,
      segments,
      terms: ordered,
      intent,
      chars: queryChars(segments),
      // 核心词条（用于 coverage 分母）：短语 / 词典词 / 高亮确认词；没有时退回 n-gram
      coreTypes: ['phrase', 'word', 'confirmed', 'variant', 'name'],
      dictionaryWords: ordered.filter((x) => x.type === 'word').map((x) => x.text),
      protectedNames,
      confirmed: [],
      synonyms: []
    };
  }

  /** 归一化后的匹配文本（打分只认小写 + 空格压缩） */
  function matchText(text) {
    if (!text) return '';
    return String(text).normalize('NFKC').toLowerCase();
  }

  B.query = { build, normalize, matchText, dictSegment, detectIntent, setExpander };
})(typeof window !== 'undefined' ? window : globalThis);
