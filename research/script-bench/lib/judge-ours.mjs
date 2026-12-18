/**
 * 「我们的规则」适配层：把夹具卡片转成 shared/ 里排序器要求的 SearchItem，
 * 直接调用仓库里现有的 ranker + rules（balanced 预设），不另写一套近似实现。
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHARED = path.resolve(HERE, '../../../shared');
const require = createRequire(import.meta.url);

// 加载顺序即依赖顺序：dictionary → config → query → stats → rules → ranker
['dictionary.js', 'config.js', 'query.js', 'stats.js', 'rules.js', 'ranker.js'].forEach((f) => {
  require(path.join(SHARED, f));
});

const B = globalThis.BiliClean;

/** 夹具卡片 → SearchItem（契约见 research/相关性排序与过滤规则设计.md 第 2 节） */
export function toSearchItem(card, query) {
  const badges = [];
  if (card.isAd) badges.push('广告');
  return {
    id: card.bvid || `ad-${query}-${card.rank}`,
    url: card.url,
    title: card.title,
    titleHtml: card.titleHtml,
    desc: card.desc || '',
    tags: card.tags || [],
    author: { name: card.author || '' },
    stats:
      card.play === undefined
        ? undefined
        : {
            play: card.play,
            like: card.like,
            fav: card.fav,
            reply: card.reply,
            danmaku: card.danmaku
          },
    pubTime: card.pubTime,
    durationSec: card.durationSec,
    badges,
    kind: 'video',
    ctx: { pageIndex: 0, rankInPage: card.rank - 1, injected: false }
  };
}

/**
 * 跑一遍我们的排序器，返回 { [id]: {hide, rule, detail} }。
 * @param {Array} cards 夹具里的卡片（前 20 条）
 * @param {string} query
 * @param {{preset?: string, minKeep?: number}} [opts]
 */
export function judgeAll(cards, query, opts = {}) {
  const cfg = B.config.withPreset(opts.preset || 'balanced');
  if (opts.minKeep !== undefined) cfg.flow.minKeep = opts.minKeep;
  const items = cards.map((c) => toSearchItem(c, query));
  const res = B.ranker.rank(items, query, cfg);
  const out = {};
  for (const it of items) {
    const ex = res.explains[it.id];
    const hide = !ex.kept;
    const filter = (ex.filters || []).find((f) => f.hide);
    out[it.id] = {
      hide,
      rule: filter ? filter.rule : '',
      detail: filter ? filter.detail : ex.recon || '',
      score: ex.score,
      cov: undefined
    };
  }
  return { result: res, perItem: out, cfg, queryModel: res.query };
}

export const META = {
  id: 'ours',
  name: '本仓库现有规则（shared/ranker.js + rules.js，balanced 预设）',
  source: '工作区源码，未改动',
  modes: [
    { key: 'balanced', label: 'balanced（R1 广告 + R3 零覆盖 hide + R7 兜底）' },
    { key: 'lenient', label: 'lenient（R3/R1 只降权不隐藏）' }
  ]
};
