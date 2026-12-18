/**
 * 零依赖查询扩展模块（纯前端，无网络请求，不改动插件主逻辑）。
 *
 * 解决的具体缺陷：
 *   中文短查询一旦被切碎、或用户打错一个字，字面匹配就会两头出错 ——
 *   既漏掉正确结果，又把「史家」「双壁」各自沾边的泛内容放进来。
 *
 * 做法（四步，全部本地计算）：
 *   1. 归一化：NFKC + 小写 + 空白压缩，去掉 emoji 与孤立标点；
 *   2. 分词兜底：内置小词表最长匹配 + 未覆盖片段 bigram/单字；
 *   3. 专名保护：词表切不动的 3 字以上连续片段整段成词，禁止拆开后单独命中；
 *   4. 错字归一：整词错写组 + 单字形近/同音组生成变体，供调用方做「按短语连续命中」。
 *
 * 只产出「可匹配的词条」，不打分、不排序、不碰 DOM。
 */
import { SEGMENT_WORDS } from './data/words.js';
import {
  SPELLING_GROUPS,
  CHAR_SHAPE_GROUPS,
  CHAR_HOMOPHONE_GROUPS,
  PROPER_NAME_HINTS
} from './data/variants.js';
import { PINYIN_TABLE } from './data/pinyin.js';

export const VERSION = '0.1.0';

const MAX_WORD_LEN = 8;   // 词表最长匹配长度
const PROTECT_MIN = 3;    // 专名候选的最短长度
const PROTECT_MAX = 12;   // 整段保护的最大长度，更长的串退化为「未覆盖片段局部保护」
const MAX_BASES = 8;      // 参与变体生成的基础串上限

const DEFAULTS = {
  maxTerms: 24,
  maxVariants: 12,
  maxInputLength: 120,
  maxSegments: 16,
  pinyin: true
};

const CJK_CLASS = '\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff';
const CJK_CHAR_RE = new RegExp(`[${CJK_CLASS}]`, 'u');
const CJK_RUN_RE = new RegExp(`[${CJK_CLASS}]+`, 'u');
const MIXED_SPLIT_RE = new RegExp(`[${CJK_CLASS}]+|[^${CJK_CLASS}]+`, 'g');
const TOKEN_RE = new RegExp(`[${CJK_CLASS}]+|(?:\\.[a-z][a-z0-9]*)|[a-z0-9][a-z0-9+#._-]*`, 'gi');
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu;
const TRAILING_LATIN_PUNCT = /[._-]+$/;

const WORD_SET = new Set(SEGMENT_WORDS.map((w) => w.toLowerCase()));
const HINTS = PROPER_NAME_HINTS.slice().sort((a, b) => b.length - a.length);

/** 整词错写组索引：成员 -> { group, siblings } */
const SPELLING_INDEX = new Map();
for (const group of SPELLING_GROUPS) {
  for (const member of group) {
    SPELLING_INDEX.set(member, {
      group,
      siblings: group.filter((g) => g !== member)
    });
  }
}

/** 单字表索引：字 -> { kind, siblings } */
const CHAR_INDEX = new Map();
function indexCharGroups(groups, kind) {
  for (const group of groups) {
    for (const ch of group) {
      const exist = CHAR_INDEX.get(ch);
      const siblings = group.filter((g) => g !== ch);
      if (exist) {
        // 同一个字出现在多组里时合并兄弟，保留先登记的类别（形近优先于同音）
        siblings.forEach((s) => {
          if (exist.siblings.indexOf(s) < 0) exist.siblings.push(s);
        });
      } else {
        CHAR_INDEX.set(ch, { kind, siblings });
      }
    }
  }
}
indexCharGroups(CHAR_SHAPE_GROUPS, 'shape');
indexCharGroups(CHAR_HOMOPHONE_GROUPS, 'homophone');

/**
 * 归一化：只保证「人能读、机器能比」，不负责语义。
 * 标点转空格但保留 + # . _ -，这样 c++ / c# / .net / node.js 不会被拆坏。
 */
export function normalize(raw) {
  let s = String(raw == null ? '' : raw).normalize('NFKC').toLowerCase();
  s = s.replace(EMOJI, ' ');
  s = s.replace(/[^\p{L}\p{N}\s+#._-]+/gu, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/** 词表最长匹配；返回命中的词与未被覆盖的片段的起止位置 */
export function segmentCjk(run) {
  const covered = new Array(run.length).fill(false);
  const words = [];
  let i = 0;
  while (i < run.length) {
    let hit = '';
    for (let len = Math.min(MAX_WORD_LEN, run.length - i); len >= 2; len--) {
      const sub = run.slice(i, i + len);
      if (WORD_SET.has(sub)) {
        hit = sub;
        break;
      }
    }
    if (hit) {
      words.push({ text: hit, start: i });
      for (let k = 0; k < hit.length; k++) covered[i + k] = true;
      i += hit.length;
    } else {
      i += 1;
    }
  }
  const leftovers = [];
  let cur = null;
  for (let k = 0; k < run.length; k++) {
    if (!covered[k]) {
      if (!cur) cur = { start: k, text: '' };
      cur.text += run[k];
    } else if (cur) {
      leftovers.push(cur);
      cur = null;
    }
  }
  if (cur) leftovers.push(cur);
  return { words, leftovers };
}

/** 强提示专名：在字符串里找最长命中的提示词，返回命中的区间与剩余空隙 */
function findHintSpans(run) {
  const spans = [];
  let i = 0;
  while (i < run.length) {
    let hit = '';
    for (const hint of HINTS) {
      if (run.startsWith(hint, i)) {
        hit = hint;
        break;
      }
    }
    if (hit) {
      spans.push({ start: i, end: i + hit.length, text: hit });
      i += hit.length;
    } else {
      i += 1;
    }
  }
  const gaps = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) gaps.push({ start: cursor, end: span.start, text: run.slice(cursor, span.start) });
    cursor = span.end;
  }
  if (cursor < run.length) gaps.push({ start: cursor, end: run.length, text: run.slice(cursor) });
  return { spans, gaps };
}

function tokenize(norm) {
  const tokens = [];
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(norm))) {
    const text = m[0];
    if (CJK_RUN_RE.test(text)) {
      tokens.push({ kind: 'cjk', text });
    } else {
      const latin = text.replace(TRAILING_LATIN_PUNCT, '');
      if (latin) tokens.push({ kind: 'latin', text: latin });
    }
  }
  return tokens;
}

function buildVariants(bases, maxVariants) {
  const seen = new Set(bases);
  const out = [];
  for (const base of bases) {
    if (out.length >= maxVariants) break;
    const chars = Array.from(base);

    // 1) 单字形近 / 同音替换（逐字位、单次替换，避免组合爆炸）
    for (let i = 0; i < chars.length && out.length < maxVariants; i++) {
      const entry = CHAR_INDEX.get(chars[i]);
      if (!entry) continue;
      for (const sib of entry.siblings) {
        if (out.length >= maxVariants) break;
        const next = chars.slice();
        next[i] = sib;
        const text = next.join('');
        if (seen.has(text)) continue;
        seen.add(text);
        out.push({ text, kind: entry.kind, source: base });
      }
    }

    // 2) 整词错写组替换（组内双向）
    for (const [member, entry] of SPELLING_INDEX) {
      if (out.length >= maxVariants) break;
      if (base.indexOf(member) < 0) continue;
      for (const sib of entry.siblings) {
        if (out.length >= maxVariants) break;
        const text = base.split(member).join(sib);
        if (seen.has(text)) continue;
        seen.add(text);
        out.push({ text, kind: 'alias', source: base });
      }
    }
  }
  return out;
}

/**
 * 查询扩展。
 * @param {string} keyword 用户输入的检索词
 * @param {{maxTerms?:number, maxVariants?:number, maxInputLength?:number, maxSegments?:number, pinyin?:boolean}} [options]
 * @returns {{
 *   raw: string, norm: string, segments: string[],
 *   terms: Array<{text:string, type:string, weight:number}>,
 *   phrases: string[], protectedNames: string[], variants: Array<{text:string, kind:string, source:string}>,
 *   truncated: boolean,
 *   meta: {dictionaryWords:string[], unknownSpans:string[], pinyinCoverage:number, phoneticKey:string}
 * }}
 */
export function expandQuery(keyword, options = {}) {
  const opts = Object.assign({}, DEFAULTS, options);
  const raw = keyword == null ? '' : String(keyword);
  let norm = normalize(raw);
  let truncated = false;

  if (norm.length > opts.maxInputLength) {
    norm = norm.slice(0, opts.maxInputLength).trim();
    truncated = true;
  }

  const terms = [];
  const termIndex = new Map();
  const dictionaryWords = [];
  const unknownSpans = [];

  function addTerm(text, type, weight) {
    if (!text) return;
    const exist = termIndex.get(text);
    if (exist) {
      if (weight > exist.weight) {
        exist.type = type;
        exist.weight = weight;
      }
      return;
    }
    const term = { text, type, weight };
    termIndex.set(text, term);
    terms.push(term);
  }

  // 专名：整段成词，并且不产出内部任何子词条
  const protectedNames = [];
  function protectName(text, weight) {
    addTerm(text, 'name', weight);
    if (protectedNames.indexOf(text) < 0) protectedNames.push(text);
  }

  // 未覆盖的短片段只给 bigram / 单字，避免噪声
  function addFallback(text, weight) {
    const chars = Array.from(text);
    if (chars.length === 1) {
      addTerm(text, 'char', weight * 0.6);
      return;
    }
    for (let i = 0; i + 1 < chars.length; i++) {
      addTerm(chars[i] + chars[i + 1], 'bigram', weight);
    }
  }

  // 一段连续中文：先认强提示专名，再对空隙做词典切分
  function analyzeCjk(run) {
    if (run.length === 1) {
      addTerm(run, 'char', 0.25);
      return;
    }
    const { spans, gaps } = findHintSpans(run);
    spans.forEach((span) => protectName(span.text, 0.98));
    gaps.forEach((gap) => analyzeGap(gap.text));
  }

  function analyzeGap(gap) {
    if (!gap) return;
    const { words, leftovers } = segmentCjk(gap);

    // 一到两字：能整段命中词表就是词条，否则退回 bigram / 单字
    if (gap.length < PROTECT_MIN) {
      if (words.length && !leftovers.length) {
        words.forEach((w) => {
          addTerm(w.text, 'word', 0.8);
          dictionaryWords.push(w.text);
        });
        return;
      }
      unknownSpans.push(gap);
      addFallback(gap, 0.4);
      return;
    }

    // 词表一点都切不动：整段按专名候选保护（「史家双壁」走这里）
    if (!words.length) {
      if (gap.length <= PROTECT_MAX) {
        protectName(gap, 0.95);
      } else {
        unknownSpans.push(gap);
        addFallback(gap, 0.4);
      }
      return;
    }

    words.forEach((w) => {
      addTerm(w.text, 'word', 0.8);
      dictionaryWords.push(w.text);
    });

    leftovers.forEach((l) => {
      if (l.text.length >= PROTECT_MIN && l.text.length <= PROTECT_MAX) {
        // 切不动的连续片段：单独成专名（如「史家双壁下载」里的「史家双壁」）
        protectName(l.text, 0.95);
      } else {
        unknownSpans.push(l.text);
        addFallback(l.text, 0.4);
      }
    });
  }

  const segments = norm.split(' ').filter(Boolean);
  let segmentList = segments;
  if (segments.length > opts.maxSegments) {
    segmentList = segments.slice(0, opts.maxSegments);
    truncated = true;
  }

  segmentList.forEach((segment) => {
    tokenize(segment).forEach((token) => {
      if (token.kind === 'cjk') {
        analyzeCjk(token.text);
      } else if (token.text.length >= 2) {
        addTerm(token.text, 'word', 0.8);
      } else {
        addTerm(token.text, 'char', 0.2);
      }
    });
  });

  // 中文里三字以上的整体单元同样视为「不可再切」；拉丁词本来就是整词，不重复登记
  terms.forEach((term) => {
    if (term.type !== 'word') return;
    if (Array.from(term.text).length < PROTECT_MIN) return;
    if (!CJK_RUN_RE.test(term.text)) return;
    if (protectedNames.indexOf(term.text) < 0) protectedNames.push(term.text);
  });

  // 短语：整条查询 + 各分段 + 专名；变体随后追加
  const phrases = [];
  const phraseSeen = new Set();
  function addPhrase(text) {
    if (!text || phraseSeen.has(text)) return;
    phraseSeen.add(text);
    phrases.push(text);
  }
  if (norm) addPhrase(norm);
  segmentList.forEach((segment) => {
    if (segment !== norm) addPhrase(segment);
  });
  protectedNames.forEach(addPhrase);

  // 变体：优先保护专名，其次长短语，最后词
  const bases = [];
  const baseSeen = new Set();
  function addBase(text) {
    if (!text || bases.length >= MAX_BASES || baseSeen.has(text)) return;
    if (Array.from(text).length < 2) return;
    baseSeen.add(text);
    bases.push(text);
  }
  protectedNames.forEach(addBase);
  segments.forEach((s) => addBase(s));
  terms.filter((t) => t.type === 'word').forEach((t) => addBase(t.text));

  const variants = buildVariants(bases, opts.maxVariants);
  variants.forEach((v) => {
    addPhrase(v.text);
    addTerm(v.text, 'variant', 0.7);
  });

  const ordered = terms
    .slice()
    .sort((a, b) => b.weight - a.weight || b.text.length - a.text.length)
    .slice(0, opts.maxTerms);

  const phonetic = opts.pinyin ? phoneticKey(norm) : { key: norm, coverage: 0 };

  return {
    raw,
    norm,
    segments: segmentList,
    terms: ordered,
    phrases,
    protectedNames,
    variants,
    truncated,
    meta: {
      dictionaryWords: Array.from(new Set(dictionaryWords)),
      unknownSpans: Array.from(new Set(unknownSpans)),
      pinyinCoverage: phonetic.coverage,
      phoneticKey: phonetic.key
    }
  };
}

/**
 * 无声调拼音键（可选能力）：用于「同音不同字」的粗归一。
 * 覆盖率低（表里查不到的字多）时请调用方退回字面匹配。
 * @returns {{key:string, coverage:number}}
 */
export function phoneticKey(text, options = {}) {
  const opts = Object.assign({ pinyin: true }, options);
  const norm = normalize(text);
  if (!opts.pinyin) return { key: norm, coverage: 0 };
  const parts = [];
  let total = 0;
  let known = 0;
  for (const chunk of norm.split(' ').filter(Boolean)) {
    // 中英混排的片段按「中文段 / 非中文段」再拆一层，拉丁词整体当一个音节单位
    const pieces = chunk.match(MIXED_SPLIT_RE) || [];
    for (const piece of pieces) {
      if (!CJK_CHAR_RE.test(piece)) {
        total += 1;
        known += 1;
        parts.push(piece);
        continue;
      }
      for (const ch of Array.from(piece)) {
        total += 1;
        const py = PINYIN_TABLE[ch];
        if (py) {
          known += 1;
          parts.push(py);
        } else {
          parts.push(ch);
        }
      }
    }
  }
  return { key: parts.join(' '), coverage: total ? known / total : 0 };
}

export default { expandQuery, phoneticKey, normalize, segmentCjk, VERSION };
