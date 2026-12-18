/**
 * 端到端验证跑批脚本（临时，不属于插件工程）
 * 复用 shared/ 的 query/stats/rules/config 真实代码，按设计文档 §11 骨架把管线拼起来，
 * 输入是 2026-12-18 实抓的 B 站搜索结果（DOM 抓取 + API 抓取）。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SHARED = 'd:/微信公众号/哔站搜索/shared';
const DATA = 'C:/Users/28215/AppData/Local/Temp/bili-verify';
const NOW = new Date('2026-12-18T12:00:00+08:00').getTime();

const sandbox = {};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
for (const f of ['config.js', 'dictionary.js', 'query.js', 'stats.js', 'rules.js']) {
  vm.runInContext(fs.readFileSync(path.join(SHARED, f), 'utf8'), sandbox, { filename: f });
}
const B = sandbox.BiliClean;
const cfg = B.config.withPreset('balanced');
const DAY = 86400000;

/* ---------- 文本/数值解析（对应适配层） ---------- */
function parseCount(s) {
  if (s === undefined || s === null || s === '') return undefined;
  const t = String(s).trim().replace(/,/g, '');
  const m = t.match(/^([\d.]+)\s*(万|亿)?$/);
  if (!m) return undefined;
  const n = parseFloat(m[1]);
  if (Number.isNaN(n)) return undefined;
  if (m[2] === '万') return Math.round(n * 1e4);
  if (m[2] === '亿') return Math.round(n * 1e8);
  return Math.round(n);
}

function parseDate(text) {
  if (!text) return undefined;
  const t = String(text).replace(/^[·\s]+/, '').trim();
  let m;
  if ((m = t.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/))) return new Date(+m[1], +m[2] - 1, +m[3], 12).getTime();
  if (/^昨天/.test(t)) return NOW - DAY;
  if (/^前天/.test(t)) return NOW - 2 * DAY;
  if ((m = t.match(/^(\d+)\s*分钟前/))) return NOW - m[1] * 60000;
  if ((m = t.match(/^(\d+)\s*小时前/))) return NOW - m[1] * 3600000;
  if ((m = t.match(/^(\d+)\s*天前/))) return NOW - m[1] * DAY;
  if ((m = t.match(/^(\d{1,2})月(\d{1,2})日/))) {
    let y = new Date(NOW).getFullYear();
    const d = new Date(y, +m[1] - 1, +m[2], 12).getTime();
    if (d > NOW + DAY) y -= 1;
    return new Date(y, +m[1] - 1, +m[2], 12).getTime();
  }
  return undefined;
}

function durToSec(s) {
  if (!s) return undefined;
  const p = String(s).split(':').map(Number);
  return p.some(Number.isNaN) ? undefined : p.reduce((a, b) => a * 60 + b, 0);
}

/* ---------- 数据集构造 ---------- */
function fromDom(name, pageIndex) {
  const dom = JSON.parse(fs.readFileSync(path.join(DATA, 'dom.json'), 'utf8'));
  const cards = dom[name].cards; // 全部 42 槽位：24 可见 + 18 被响应式 class 隐藏，均为真实结果
  return cards.map((c, i) => ({
    id: c.href ? c.href.split('/').filter(Boolean).pop() : `inj-${name}-${c.idx}`,
    url: c.href || '',
    title: c.titleText,
    titleHtml: c.titleHtml,
    author: { name: c.author || '' },
    stats: { play: parseCount((c.stats || [])[0]), danmaku: parseCount((c.stats || [])[1]) },
    durationSec: durToSec(c.duration),
    pubTime: parseDate(c.date),
    badges: c.adBadge ? [c.adBadge] : [],
    ctx: { pageIndex, rankInPage: i, injected: !c.href, hidden: c.hidden }
  }));
}

function fromApi(tag, kw) {
  const s = JSON.parse(fs.readFileSync(path.join(DATA, 'summary.json'), 'utf8'));
  const items = [];
  [1, 2].forEach((p) => {
    s[`${kw}-p${p}`].items.forEach((it, i) => {
      items.push({
        id: it.bvid,
        url: it.arcurl,
        title: it.title,
        titleHtml: it.titleHtml,
        author: { name: it.author || '' },
        stats: { play: it.play, danmaku: it.video_review },
        durationSec: it.durationSec,
        pubTime: it.pubdate ? it.pubdate * 1000 : undefined,
        badges: [],
        ctx: { pageIndex: p - 1, rankInPage: i, injected: false }
      });
    });
  });
  return items;
}

/* ---------- 打分（设计 §4） ---------- */
const F_W = { title: 'title', tags: 'tags', desc: 'desc', author: 'author' };
const B_W = { title: 'bTitle', tags: 'bTags', desc: 'bDesc', author: 'bAuthor' };

function coverageOf(rec, qm, terms) {
  const denom = terms.filter((t) => t.text !== qm.whole);
  const list = denom.length ? denom : terms;
  const hit = list.filter(
    (t) => rec.texts.title.includes(t.text) || rec.texts.tags.includes(t.text) || rec.texts.desc.includes(t.text)
  );
  return { ratio: list.length ? hit.length / list.length : 0, hit, list };
}

function scoreOne(rec, qm, terms, stats, opts) {
  const c = cfg;
  const cov = coverageOf(rec, qm, terms);
  let rel = 0;
  const hits = [];
  ['title', 'tags', 'desc', 'author'].forEach((f) => {
    const text = rec.texts[f];
    if (!text) return;
    const L = B.stats.charLen(text);
    const avgL = stats.avgLen[f] || 1;
    const k1 = c.bm25.k1;
    const K = k1 * (1 - c.bm25[B_W[f]] + (c.bm25[B_W[f]] * L) / avgL);
    let fieldScore = 0;
    terms.forEach((t) => {
      const tf = B.stats.countOccurrences(text, t.text);
      if (!tf) return;
      const idf = stats.idf(t.text, c);
      const pts = idf * ((t.weight * tf * (k1 + 1)) / (tf + K));
      fieldScore += pts;
      if (f === 'title') hits.push({ term: t.text, type: t.type, field: f, tf, idf, points: pts * c.field[f] });
    });
    rel += c.field[f] * fieldScore;
  });

  const ex = { hits, bonuses: [], penalties: [], filters: [], kept: true };
  rel *= 0.85 + 0.15 * cov.ratio;

  // em 高亮
  let emPts = 0;
  const emRe = /<em[^>]*>([\s\S]*?)<\/em>/gi;
  let m;
  let emCount = 0;
  while ((m = emRe.exec(rec.it.titleHtml || ''))) {
    const frag = B.query.matchText(m[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, '');
    if (frag && qm.whole.includes(frag)) {
      emCount += 1;
      emPts += c.bonus.em;
    }
  }
  emPts = Math.min(emPts, c.bonus.emCap);
  if (emPts) ex.bonuses.push({ code: 'em', label: `搜索高亮 ${emCount} 处`, points: emPts });

  // 整串短语
  const phraseWholeHit = !!qm.whole && rec.texts.title.includes(qm.whole);
  if (phraseWholeHit) ex.bonuses.push({ code: 'phrase', label: '标题含完整检索词', points: c.bonus.phraseWhole });

  // 互动弱信号
  const beta = B.config.perIntent(c.eng.beta, qm.intent);
  const play = rec.it.stats && rec.it.stats.play;
  let eng = 0;
  if (play !== undefined) {
    const Eplay = Math.log10(1 + play) / 7;
    const likes = (rec.it.stats.like || 0) + 2 * (rec.it.stats.coin || 0) + 2 * (rec.it.stats.fav || 0);
    const Eq = Math.max(0, Math.min(1, likes / (1 + play) / c.eng.qualityTarget));
    eng = beta * (c.eng.playWeight * Eplay + c.eng.qualityWeight * Eq);
  }

  // 时效
  let fresh = 1;
  if (c.recency.enabled && rec.it.pubTime) {
    const age = Math.max(0, (NOW - rec.it.pubTime) / DAY);
    const d = B.config.perIntent(c.recency.d, qm.intent);
    const hl = B.config.perIntent(c.recency.halfLifeDays, qm.intent);
    fresh = 1 - d * (1 - Math.pow(2, -age / hl));
  }

  // 负向
  let pen = 0;
  const junkHit = B.dictionary.JUNK_PATTERNS.some((re) => re.test(rec.it.title || ''));
  if (junkHit) {
    pen -= c.penalty.junkTitle;
    ex.penalties.push({ code: 'junk_title', label: '标题党模板', points: -c.penalty.junkTitle });
  }
  if (opts.lowInteraction) {
    if (B.rules.lowInteraction(rec, c)) {
      pen -= c.penalty.lowInteraction;
      ex.penalties.push({ code: 'low_interaction', label: '高播放低互动', points: -c.penalty.lowInteraction });
    }
  }

  const S = (rel + emPts + (phraseWholeHit ? c.bonus.phraseWhole : 0) + eng) * fresh + pen;
  rec.ex = ex;
  rec.cov = cov;
  rec.phraseWholeHit = phraseWholeHit;
  rec.ex.rawRel = rel;
  rec.ex.emPts = emPts;
  rec.ex.eng = eng;
  rec.ex.fresh = fresh;
  rec.ex.score = S;
  rec.ex.dispScore = Math.round(100 * (1 - Math.exp(-Math.max(0, S) / 8)));
  return rec;
}

/* ---------- 管线（设计 §11） ---------- */
function run(items, query, opts = {}) {
  const qm = B.query.build(query, cfg);
  const stats = B.stats.buildStats(items);
  let terms = B.stats.applyHighlightBootstrap(qm, items, stats, cfg);
  terms = B.stats.maybeExpandSynonyms(qm, terms, stats, cfg);
  if (opts.patch) terms = opts.patch(terms, qm, stats, cfg);

  const records = items.map((it) => {
    const rec = { it, texts: B.stats.fieldTexts(it) };
    scoreOne(rec, qm, terms, stats, opts);
    // R1 / R3 / R5
    rec.ex.filters.push(...B.rules.runAdRule(it, cfg));
    if (opts.coreCov) {
      // 补丁 P1：R3 只看核心词条（phrase/word/confirmed），n-gram 不参与零覆盖判定
      const core = terms.filter((t) => t.type === 'phrase' || t.type === 'word' || t.type === 'confirmed');
      const coreHit = core.filter((t) => t.text !== qm.whole && (rec.texts.title.includes(t.text) || rec.texts.tags.includes(t.text) || rec.texts.desc.includes(t.text)));
      if (core.length && !coreHit.length) {
        rec.ex.filters.push({ rule: 'R3', action: 'hide', detail: `核心词条零命中（仅 n-gram 沾边）`, points: 0, hide: true });
      }
    } else {
      rec.ex.filters.push(...B.rules.runIrrelevantRule(rec, qm, terms, cfg));
    }
    rec.ex.filters.push(...B.rules.runShortClipRule(rec, qm, terms, cfg));
    if (rec.ex.filters.some((f) => f.hide)) rec.ex.kept = false;
    return rec;
  });

  records.forEach((rec) => B.rules.applyJunkRule(rec, qm, terms, cfg));
  B.rules.applyDuplicateFold(records, cfg);

  const kept = records.filter((r) => r.ex.kept).sort((a, b) => {
    if (b.ex.score !== a.ex.score) return b.ex.score - a.ex.score;
    if (a.it.ctx.pageIndex !== b.it.ctx.pageIndex) return a.it.ctx.pageIndex - b.it.ctx.pageIndex;
    return a.it.ctx.rankInPage - b.it.ctx.rankInPage;
  });
  B.rules.applyDiversity(kept, qm, cfg);
  B.rules.ensureMinKeep(kept, records, cfg);
  kept.sort((a, b) => b.ex.score - a.ex.score);

  records.forEach((r) => {
    r.ex.rankBefore = r.it.ctx.pageIndex * 100 + r.it.ctx.rankInPage + 1;
  });
  kept.forEach((r, i) => {
    r.ex.rankAfter = i + 1;
  });

  return { qm, terms, stats, records, kept };
}

/* ---------- 补丁：同音/形近扩展 + 专名保护 + 域词共现 ---------- */
const HOMOPHONE = [['壁', '璧']];
const DOMAIN_WORDS = ['史家', '史学', '史官', '史记', '史书', '司马迁', '班固', '太史', '通鉴', '史圣', '史同'];
const AMBIGUOUS = { 双壁: ['管道', '建材', '游戏', '人物并称', '影视'], 双璧: ['人物并称'] };

function patchABC(terms, qm, stats, cfg2) {
  const out = terms.slice();
  const push = (text, type, weight) => {
    const e = out.find((t) => t.text === text);
    if (e) {
      if (weight > e.weight) {
        e.weight = weight;
        e.type = type;
      }
      return;
    }
    out.push({ text, type, weight, fromQuery: true, patch: true });
  };
  // (A) 同音/形近字变体整串，权重 0.90
  let variant = qm.whole;
  HOMOPHONE.forEach(([a, b]) => {
    if (variant.includes(a)) variant = variant.split(a).join(b);
  });
  if (variant !== qm.whole) push(variant, 'phrase', 0.9);
  // (B) 专名保护：域词升为词典词（1.0），并把查询里的 2 字前缀当专名
  DOMAIN_WORDS.forEach((w) => {
    if (stats.df(w) > 0) push(w, 'word', 1.0);
  });
  Array.from(qm.whole).forEach((ch, i) => {
    if (i + 2 <= qm.whole.length) {
      const bg = qm.whole.slice(i, i + 2);
      if (bg !== variant.slice(0, 2)) return;
    }
  });
  // (C) 歧义词的域词门：只标记，不改分（由 report 侧统计）
  return out.sort((a, b) => b.weight - a.weight).slice(0, Math.max(6, cfg.term.maxCount || 12));
}

const DS = {
  'D1-视频P1(页面DOM)': { items: fromDom('A-video-p1', 0), query: '史家双壁' },
  'D2-视频P2(页面DOM)': { items: fromDom('A-video-p2', 1), query: '史家双壁' },
  'D3-API两页(史家双壁)': { items: fromApi('A', '史家双壁'), query: '史家双壁' },
  'D4-API两页(史家双璧)': { items: fromApi('B', '史家双璧'), query: '史家双璧' },
  'D5-视频P1(史家双璧,页面DOM)': { items: fromDom('B-video-p1', 0), query: '史家双璧' }
};

const report = {};
for (const [name, ds] of Object.entries(DS)) {
  const base = run(ds.items, ds.query, {});
  const patched = run(ds.items, ds.query, { patch: patchABC });
  const core = run(ds.items, ds.query, { coreCov: true });
  const corePatch = run(ds.items, ds.query, { coreCov: true, patch: patchABC });
  // 低互动惩罚开启的对照（暴露字段缺失导致的误伤）
  const withLow = run(ds.items, ds.query, { lowInteraction: true });
  report[name] = {
    query: ds.query,
    N: ds.items.length,
    terms: base.terms.map((t) => `${t.text}:${t.type}:${t.weight}`),
    intent: base.qm.intent,
    keptBase: base.kept.length,
    hiddenBase: base.records.filter((r) => !r.ex.kept).length,
    keptCore: core.kept.length,
    hiddenCore: core.records.filter((r) => !r.ex.kept).length,
    keptCorePatch: corePatch.kept.length,
    lowInteractionPenalized: withLow.records.filter((r) => r.ex.penalties.some((p) => p.code === 'low_interaction')).length,
    injected: ds.items.filter((i) => i.ctx.injected).length,
    变体: {
      base: base.kept.map((r) => `${r.ex.rankAfter}. ${r.it.title.slice(0, 40)}(${r.ex.score.toFixed(1)})`),
      core: core.kept.map((r) => `${r.ex.rankAfter}. ${r.it.title.slice(0, 40)}(${r.ex.score.toFixed(1)})`),
      corePatch: corePatch.kept.map((r) => `${r.ex.rankAfter}. ${r.it.title.slice(0, 40)}(${r.ex.score.toFixed(1)})`)
    },
    变体序: {
      base: base.kept.map((r) => r.ex.rankBefore),
      core: core.kept.map((r) => r.ex.rankBefore),
      corePatch: corePatch.kept.map((r) => r.ex.rankBefore)
    },
    base: base.records
      .slice()
      .sort((a, b) => a.ex.rankBefore - b.ex.rankBefore)
      .map((r) => ({
        原序: r.ex.rankBefore,
        新序: r.ex.kept ? r.ex.rankAfter : '隐藏',
        分: +r.ex.score.toFixed(2),
        展示分: r.ex.dispScore,
        覆盖: +r.cov.ratio.toFixed(2),
        命中: r.ex.hits.map((h) => h.term).join(','),
        命中类型: r.cov.hit.map((h) => `${h.text}/${h.type}`).join(','),
        过滤: r.ex.filters.map((f) => `${f.rule}:${f.action}${f.detail ? '(' + f.detail + ')' : ''}`).join(' | '),
        标题: r.it.title,
        UP: r.it.author.name,
        播放: r.it.stats.play,
        时长: r.it.durationSec,
        注入: r.it.ctx.injected || false
      })),
    patched: patched.records
      .slice()
      .sort((a, b) => a.ex.rankBefore - b.ex.rankBefore)
      .map((r) => ({ 原序: r.ex.rankBefore, 新序: r.ex.kept ? r.ex.rankAfter : '隐藏', 分: +r.ex.score.toFixed(2), 覆盖: +r.cov.ratio.toFixed(2), 标题: r.it.title })),
    新序前8: base.kept.slice(0, 8).map((r) => `${r.ex.rankAfter}. ${r.it.title}(${r.ex.score.toFixed(1)})`)
  };
}

fs.writeFileSync(path.join(DATA, 'rank-report.json'), JSON.stringify(report, null, 2), 'utf8');
for (const [k, v] of Object.entries(report)) {
  console.log(`\n### ${k}  query=${v.query} N=${v.N} intent=${v.intent} 注入卡=${v.injected}`);
  console.log(`   保留: 基础=${v.keptBase}/${v.N}  核心覆盖=${v.keptCore}/${v.N}  核心+补丁=${v.keptCorePatch}/${v.N}`);
  console.log('terms:', v.terms.join(' '));
  console.log('  基础:', v.变体.base.slice(0, 10).join(' ｜ '));
  console.log('  核心覆盖:', v.变体.core.slice(0, 10).join(' ｜ '));
  console.log('  核心+补丁:', v.变体.corePatch.slice(0, 10).join(' ｜ '));
}
