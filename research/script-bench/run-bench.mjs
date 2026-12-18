/**
 * 对照评测：四个脚本（三个油猴 + 本仓库规则）在同一批真实夹具、同一套人工标注上跑。
 *
 * 用法：node run-bench.mjs
 * 输出：
 *   out/results.json   逐条判定 + 汇总（可复算）
 *   out/tables.md      报告用的 Markdown 表格（直接粘进报告）
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { judge as houliabcJudge, splitHalves } from './lib/judge-houliabc.mjs';
import { judge as anongJudge, segmentCount } from './lib/judge-anong0u0.mjs';
import { judge as kiroscaJudge } from './lib/judge-kirosca.mjs';
import { judgeAll as oursJudgeAll } from './lib/judge-ours.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures');
const OUT = path.join(HERE, 'out');
const SHARED = path.resolve(HERE, '../../shared');

/** 记录本次评测用到的 shared/*.js 指纹：别人改了规则，这组数字就不再成立 */
const RULE_FILES = ['dictionary.js', 'config.js', 'query.js', 'stats.js', 'rules.js', 'ranker.js'];
const ruleHashes = {};
for (const f of RULE_FILES) {
  const buf = fs.readFileSync(path.join(SHARED, f));
  ruleHashes[f] = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

const labels = JSON.parse(fs.readFileSync(path.join(HERE, 'labels.json'), 'utf8'));

const fixtures = fs
  .readdirSync(FIXTURES)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8')))
  .sort((a, b) => a.slug.localeCompare(b.slug));

const STRATEGIES = [
  { id: 'houliabc-blacklist', script: 'houliabc', label: 'houliabc · 黑名单', run: (c, q) => houliabcJudge(c, { keyword: q, strict: false }) },
  { id: 'houliabc-strict', script: 'houliabc', label: 'houliabc · 对半切（按字符）', run: (c, q) => houliabcJudge(c, { keyword: q, strict: true, splitMode: 'char' }) },
  { id: 'houliabc-seg', script: 'houliabc', label: 'houliabc · 对半切（按空格段）', run: (c, q) => houliabcJudge(c, { keyword: q, strict: true, splitMode: 'segments' }) },
  { id: 'anong-hide', script: 'anong0u0', label: 'Anong0u0 · 隐藏无高亮', run: (c, q) => anongJudge(c, { keyword: q, mode: 'hide' }) },
  { id: 'anong-strict', script: 'anong0u0', label: 'Anong0u0 · 严格匹配', run: (c, q) => anongJudge(c, { keyword: q, mode: 'strict' }) },
  { id: 'kirosca-default', script: 'kirosca', label: 'Kirosca · 默认', run: (c, q) => kiroscaJudge(c, { keyword: q, mode: 'default' }) },
  { id: 'kirosca-syntax', script: 'kirosca', label: 'Kirosca · 语法过滤', run: (c, q) => kiroscaJudge(c, { keyword: q, mode: 'syntax' }) }
];

/** 我们的规则一次算两种预设，缓存起来按 card 映射 */
function runOurs(cards, query) {
  const out = { balanced: {}, lenient: {} };
  for (const preset of ['balanced', 'lenient']) {
    const { perItem } = oursJudgeAll(cards, query, { preset });
    cards.forEach((c) => {
      const id = c.bvid || `ad-${query}-${c.rank}`;
      const v = perItem[id] || { hide: false, rule: '', detail: '未打分' };
      out[preset][c.rank] = { hide: v.hide, reason: v.rule ? `${v.rule} ${v.detail}` : v.detail };
    });
  }
  return out;
}

function emptyStat() {
  return {
    total: 0,
    deleted: 0,
    kept: 0,
    label2: 0,
    label1: 0,
    label0: 0,
    falseKill: 0,
    partialKill: 0,
    adTotal: 0,
    adHit: 0,
    adLeak: 0,
    seoTotal: 0,
    seoHit: 0,
    seoLeak: 0,
    keptNoise: 0,
    keptRelevant: 0
  };
}

const results = [];
const perQuery = {};

for (const fx of fixtures) {
  const cards = fx.cards.slice(0, 20);
  const lab = labels.queries[fx.slug];
  if (!lab) throw new Error(`缺标注: ${fx.slug}`);
  const byRank = new Map(lab.items.map((i) => [i.rank, i]));
  if (byRank.size !== 20) throw new Error(`${fx.slug} 标注条数 ${byRank.size} != 20`);

  const ours = runOurs(cards, fx.query);
  const runs = STRATEGIES.map((s) => ({ ...s, decide: (c) => s.run(c, fx.query) })).concat([
    {
      id: 'ours-balanced',
      script: 'ours',
      label: '我们 · balanced',
      decide: (c) => ours.balanced[c.rank]
    },
    {
      id: 'ours-lenient',
      script: 'ours',
      label: '我们 · lenient',
      decide: (c) => ours.lenient[c.rank]
    }
  ]);

  const perStrategy = {};
  for (const run of runs) {
    const stat = emptyStat();
    const rows = [];
    for (const card of cards) {
      const l = byRank.get(card.rank);
      const d = run.decide(card);
      const hide = Boolean(d.hide);
      stat.total += 1;
      stat[`label${l.label}`] += 1;
      if (hide) stat.deleted += 1;
      else stat.kept += 1;
      if (l.junk === 'ad') {
        stat.adTotal += 1;
        if (hide) stat.adHit += 1;
        else stat.adLeak += 1;
      }
      if (l.junk === 'seo') {
        stat.seoTotal += 1;
        if (hide) stat.seoHit += 1;
        else stat.seoLeak += 1;
      }
      if (hide && l.label === 2 && l.junk !== 'ad') stat.falseKill += 1;
      if (hide && l.label === 1 && l.junk !== 'ad') stat.partialKill += 1;
      if (!hide && l.label === 0) stat.keptNoise += 1;
      if (!hide && l.label === 2) stat.keptRelevant += 1;
      rows.push({
        rank: card.rank,
        bvid: card.bvid,
        title: card.title,
        author: card.author,
        label: l.label,
        junk: l.junk,
        hide,
        reason: d.reason
      });
    }
    perStrategy[run.id] = { stat, rows };
  }

  perQuery[fx.slug] = {
    query: fx.query,
    intent: lab.intent,
    note: lab.note,
    cards: cards.map((c) => ({
      rank: c.rank,
      bvid: c.bvid,
      title: c.title,
      author: c.author,
      play: c.play,
      pubTime: c.pubTime,
      duration: c.duration,
      isAd: c.isAd,
      adEvidence: c.adEvidence
    })),
    strategies: perStrategy,
    halves: splitHalves(fx.query, 'char'),
    halvesSeg: splitHalves(fx.query, 'segments'),
    segments: segmentCount(fx.query),
    halfStats: (() => {
      const h = splitHalves(fx.query, 'char');
      const s = splitHalves(fx.query, 'segments');
      const count = (list) => {
        const acc = { half: list, count: 0, label0: 0, label1: 0, label2: 0, ad: 0 };
        for (const card of cards) {
          const l = byRank.get(card.rank);
          const hit = list.some((x) => card.title.includes(x));
          if (!hit) continue;
          acc.count += 1;
          acc[`label${l.label}`] += 1;
          if (l.junk === 'ad') acc.ad += 1;
        }
        return acc;
      };
      return { charSplit: count(h), segSplit: count(s) };
    })()
  };
  results.push(fx.slug);
}

/* ---------------- 汇总 ---------------- */
const totals = {};
for (const run of [...STRATEGIES.map((s) => s.id), 'ours-balanced', 'ours-lenient']) {
  const t = emptyStat();
  for (const slug of results) {
    const s = perQuery[slug].strategies[run].stat;
    for (const k of Object.keys(t)) t[k] += s[k];
  }
  totals[run] = t;
}

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(
  path.join(OUT, 'results.json'),
  JSON.stringify({ generatedAt: new Date().toISOString(), ruleHashes, totals, perQuery }, null, 2) + '\n'
);

/* ---------------- Markdown ---------------- */
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');
const ORDER = ['houliabc-blacklist', 'houliabc-strict', 'houliabc-seg', 'anong-hide', 'anong-strict', 'kirosca-default', 'kirosca-syntax', 'ours-balanced', 'ours-lenient'];
const NAME = {};
for (const s of STRATEGIES) NAME[s.id] = s.label;
NAME['ours-balanced'] = '我们 · balanced';
NAME['ours-lenient'] = '我们 · lenient';

const md = [];
md.push('### 表 1 总表（8 词 × 20 条 = 160 条）\n');
md.push('| 策略 | 删除 | 保留 | 误杀(label2) | 删掉部分相关(label1) | 广告命中/总数 | 广告漏检 | SEO 命中/总数 | SEO 漏检 | 保留的无关(label0) | 相关召回 |');
md.push('|---|---|---|---|---|---|---|---|---|---|---|');
for (const id of ORDER) {
  const t = totals[id];
  const rel = t.label2 - t.falseKill;
  md.push(
    `| ${NAME[id]} | ${t.deleted} | ${t.kept} | ${t.falseKill} | ${t.partialKill} | ${t.adHit}/${t.adTotal} | ${t.adLeak} | ${t.seoHit}/${t.seoTotal} | ${t.seoLeak} | ${t.keptNoise} | ${rel}/${t.label2}（${pct(rel, t.label2)}） |`
  );
}

md.push('\n### 表 2 逐词：houliabc 对半切 vs Kirosca 全词 AND vs 我们 balanced\n');
md.push('| 查询 | 对半切的两段（按字符） | 按空格段 | houliabc 删/误杀 | houliabc(空格段) 删/误杀 | Kirosca 删/误杀 | 我们 删/误杀 | 该词 label2 条数 |');
md.push('|---|---|---|---|---|---|---|---|');
for (const slug of results) {
  const q = perQuery[slug];
  const h = q.strategies['houliabc-strict'].stat;
  const hs = q.strategies['houliabc-seg'].stat;
  const k = q.strategies['kirosca-syntax'].stat;
  const o = q.strategies['ours-balanced'].stat;
  md.push(
    `| ${q.query} | ${q.halves.join(' / ') || '—'} | ${q.halvesSeg.join(' / ') || '—'} | ${h.deleted}/${h.falseKill} | ${hs.deleted}/${hs.falseKill} | ${k.deleted}/${k.falseKill} | ${o.deleted}/${o.falseKill} | ${h.label2} |`
  );
}

md.push('\n### 表 2b 对半切的字面覆盖（前 20 条里有几条含某个半段）\n');
md.push('| 查询 | 半段（按字符） | 含任一半段 | label2 | label1 | 广告 | 半段（按空格） | 含任一段 | label2 |');
md.push('|---|---|---|---|---|---|---|---|---|');
for (const slug of results) {
  const q = perQuery[slug];
  const c = q.halfStats.charSplit;
  const s = q.halfStats.segSplit;
  md.push(
    `| ${q.query} | ${c.half.join(' / ')} | ${c.count} | ${c.label2} | ${c.label1} | ${c.ad} | ${s.half.join(' / ')} | ${s.count} | ${s.label2} |`
  );
}

md.push('\n### 表 3 逐词完整（每个词一行一策略）\n');
md.push('| 查询 | 策略 | 删除 | 误杀 | 删部分相关 | 广告漏 | SEO 漏 | 保留无关 |');
md.push('|---|---|---|---|---|---|---|---|');
for (const slug of results) {
  const q = perQuery[slug];
  for (const id of ORDER) {
    const s = q.strategies[id].stat;
    md.push(`| ${q.query} | ${NAME[id]} | ${s.deleted} | ${s.falseKill} | ${s.partialKill} | ${s.adLeak} | ${s.seoLeak} | ${s.keptNoise} |`);
  }
}

md.push('\n### 表 4 被误杀的 label2 条目（逐条可核对）\n');
md.push('| 查询 | 策略 | 位次 | 标题 | UP 主 | 隐藏理由 |');
md.push('|---|---|---|---|---|---|');
for (const slug of results) {
  const q = perQuery[slug];
  for (const id of ORDER) {
    for (const row of q.strategies[id].rows) {
      if (row.hide && row.label === 2 && row.junk !== 'ad') {
        md.push(`| ${q.query} | ${NAME[id]} | ${row.rank} | ${row.title.replace(/\|/g, '｜')} | ${row.author || '（空）'} | ${row.reason.replace(/\|/g, '｜')} |`);
      }
    }
  }
}

md.push('\n### 表 5 被删掉的部分相关（label1，看召回损失）\n');
md.push('| 查询 | 策略 | 位次 | 标题 | 隐藏理由 |');
md.push('|---|---|---|---|---|');
for (const slug of results) {
  const q = perQuery[slug];
  for (const id of ORDER) {
    for (const row of q.strategies[id].rows) {
      if (row.hide && row.label === 1 && row.junk !== 'ad') {
        md.push(`| ${q.query} | ${NAME[id]} | ${row.rank} | ${row.title.replace(/\|/g, '｜')} | ${row.reason.replace(/\|/g, '｜')} |`);
      }
    }
  }
}

md.push('\n### 表 6 广告/SEO 占位漏检明细\n');
md.push('| 查询 | 位次 | 类型 | 标题 | 被谁漏掉 |');
md.push('|---|---|---|---|---|');
for (const slug of results) {
  const q = perQuery[slug];
  const cards = q.cards;
  const lab = labels.queries[slug];
  for (const c of cards) {
    const l = lab.items.find((i) => i.rank === c.rank);
    if (!l.junk) continue;
    const leakers = ORDER.filter((id) => !q.strategies[id].rows.find((r) => r.rank === c.rank).hide);
    if (!leakers.length) continue;
    md.push(`| ${q.query} | ${c.rank} | ${l.junk} | ${c.title.replace(/\|/g, '｜')} | ${leakers.map((id) => NAME[id]).join('；')} |`);
  }
}

fs.writeFileSync(path.join(OUT, 'tables.md'), md.join('\n') + '\n');

console.log(md.slice(0, 40).join('\n'));
console.log('\n--- rule hashes ---');
console.log(JSON.stringify(ruleHashes));
console.log('\n--- totals ---');
console.log(JSON.stringify(totals, null, 1));
