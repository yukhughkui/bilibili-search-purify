/**
 * 硬过滤与降权规则（文档第 7 节）：R1 广告 / R2 无关注水 / R3 零覆盖 /
 * R4 重复搬运 / R5 超短切片 / R6 作者多样性 / R7 兜底。
 * 每条规则产出结构统一 { rule, action, detail, points }，供 Explain 直接使用。
 */
(function (global) {
  'use strict';
  const B = (global.BiliClean = global.BiliClean || {});

  const DAY = 86400000;
  const EPISODE_RE = /(?:第\s*[0-9一二三四五六七八九十百]+\s*(?:集|期|话|章|节|p)|ep\s*[0-9]+|p\s*[0-9]+|#\s*[0-9]+)/gi;
  // 覆盖率只认完整词条（短语 / 词典词 / 高亮确认 / 同义 / 同音变体）；
  // n-gram 只用于召回与解释，不能让「单字沾边」逃过 R3（实测缺陷 F1）。
  const FULL_TERM_TYPES = { phrase: 1, word: 1, confirmed: 1, synonym: 1, variant: 1, name: 1 };

  /* ---------- 文本工具 ---------- */

  /** R4 用：标题规范化——去装饰符、去 UP 主前缀、去通用后缀词、压平空格 */
  function normTitle(item) {
    let s = B.query.matchText(item.title || '');
    s = s.replace(/【[^】]*】|\[[^\]]*\]|（[^）]*）|\([^)]*\)|｜|!|~|\*|\.{2,}/g, ' ');
    const author = B.query.matchText((item.author && item.author.name) || '');
    if (author && s.indexOf(author) >= 0) s = s.split(author).join(' ');
    B.dictionary.GENERIC_SUFFIXES.forEach((re) => {
      s = s.replace(re, ' ');
    });
    return s.replace(/[\s\-_|·:：,，、]+/g, '');
  }

  function bigramSet(text) {
    const chars = Array.from(text || '');
    const set = new Set();
    if (chars.length < 2) {
      if (chars.length === 1) set.add(chars[0]);
      return set;
    }
    for (let i = 0; i + 1 < chars.length; i++) set.add(chars[i] + chars[i + 1]);
    return set;
  }

  function jaccard(a, b) {
    const A = bigramSet(a);
    const Bs = bigramSet(b);
    if (!A.size || !Bs.size) return a === b ? 1 : 0;
    let inter = 0;
    A.forEach((x) => {
      if (Bs.has(x)) inter += 1;
    });
    return inter / (A.size + Bs.size - inter);
  }

  function episodeOf(title) {
    const m = (title || '').match(EPISODE_RE);
    return m ? m[0].replace(/\s+/g, '').toLowerCase() : null;
  }

  function interactionQuality(stats) {
    if (!stats) return 0;
    const play = stats.play || 0;
    const likes = (stats.like || 0) + 2 * (stats.coin || 0) + 2 * (stats.fav || 0);
    return (likes + 0.1 * (stats.reply || 0) + 0.05 * (stats.danmaku || 0)) / (play + 1) * (play > 0 ? 1 : 0);
  }

  function isFresh(stats, pubTime, days) {
    if (!pubTime) return true; // 发布时间未知一律豁免
    return (Date.now() - pubTime) / DAY < (days === undefined ? 3 : days);
  }

  function hasStats(stats) {
    return !!(stats && stats.play !== undefined);
  }

  /* ---------- 覆盖度 ---------- */

  /**
   * 覆盖度 = 命中词条种类 / 查询词条种类（分母排除「整条查询」这个短语词条，
   * 因为它只在 R3/R5 里当作 bonus，不该拉低覆盖度）。
   */
  function coverageParts(record, qm, terms) {
    if (!record.termsCache) {
      // 分母只统计完整词条；整条查询短语不拉低覆盖度
      let list = terms.filter((t) => FULL_TERM_TYPES[t.type] && t.text !== qm.whole);
      if (!list.length) list = terms.filter((t) => t.text !== qm.whole);
      if (!list.length) list = terms;
      const hit = [];
      list.forEach((t) => {
        const inTitle = record.texts.title.indexOf(t.text) >= 0;
        const inTags = record.texts.tags.indexOf(t.text) >= 0;
        const inDesc = record.texts.desc.indexOf(t.text) >= 0;
        if (inTitle || inTags || inDesc) hit.push(t);
      });
      record.termsCache = { list, hit, ratio: list.length ? hit.length / list.length : 0 };
    }
    return record.termsCache;
  }

  /** 全文（title+tags+desc）对查询词条的覆盖率 */
  function coverage(record, qm, terms) {
    return coverageParts(record, qm, terms).ratio;
  }

  /* ---------- R1 广告 ---------- */

  function adBadge(item) {
    const badges = item.badges || [];
    const hit = badges.find((b) => B.dictionary.AD_BADGES.some((w) => String(b).indexOf(w) >= 0));
    return hit || null;
  }

  /**
   * 弱信号：只认高 lift 的促销话术。
   * 依据 research/投流指纹-搜索结果买量与商单识别.md 的 X1：「免费 / 白嫖 / 领取 / 干货 / 一键 / 模板 / 最新 / 教程」
   * 在投流样本里出现率反而更低，单独使用是反向指标，绝不可当广告词。
   */
  function isPromoCta(item) {
    const text = B.query.matchText((item.desc || '') + ' ' + (item.title || ''));
    return /(必修课|上新5折|限时特惠|限时折扣|试听|下架|领取优惠券|点击购买|加微信|私信领取)/.test(text);
  }

  function runAdRule(item, cfg) {
    const out = [];
    const r = cfg.rules.ad;
    if (!r.enabled) return out;

    // 投放参数特征：trackid / caid（实测 11/11 命中、0 误判，仅作可选强信号）
    if (item.ctx && item.ctx.tracked) {
      out.push({ rule: 'R1', action: 'hide', detail: '链接带 trackid/caid 投放参数', points: 0, hide: true });
      return out;
    }

    // C1：付费课程商品卡——无 BV 号、固定落在第 3/9/15/21 位（每 6 位一张），近乎零误杀
    if (item.ctx && item.ctx.goodsCard) {
      out.push({
        rule: 'R1',
        action: 'hide',
        detail: '付费课程商品卡（无 BV 号，固定每 6 位一张）',
        points: 0,
        hide: true
      });
      return out;
    }

    // H2：默认昵称 + 已有一定播放量，几乎只出现在买量号上
    const author = (item.author && item.author.name) || '';
    if (/^bili_\d+$/.test(author) && item.stats && item.stats.play >= 50000) {
      out.push({
        rule: 'R1',
        action: 'hide',
        detail: `默认昵称「${author}」且播放 ${item.stats.play}`,
        points: 0,
        hide: true
      });
      return out;
    }

    const badge = adBadge(item);
    if (badge) {
      const action = r.mode === 'hide' ? 'hide' : r.mode;
      out.push({
        rule: 'R1',
        action,
        detail: `卡片角标「${badge}」`,
        points: r.mode === 'hide' ? 0 : -3.0,
        hide: r.mode === 'hide'
      });
      return out;
    }
    if (isPromoCta(item)) {
      const weakMode = r.weakMode || 'down';
      out.push({
        rule: 'R1',
        action: weakMode,
        detail: '疑似推广文案',
        points: weakMode === 'hide' ? 0 : -3.0,
        hide: weakMode === 'hide'
      });
    }
    return out;
  }

  /* ---------- R3 零覆盖 ---------- */

  function runIrrelevantRule(record, qm, terms, cfg) {
    const out = [];
    const r = cfg.rules.irrelevant;
    if (!r.enabled) return out;
    const cov = coverage(record, qm, terms);
    if (cov > (r.minCoverage || 0)) return out;
    const injected = record.it.ctx && record.it.ctx.injected === true;
    const mode = r.mode === 'hide' ? 'hide' : r.mode;
    const points = mode === 'hide' ? 0 : -4.0;
    out.push({
      rule: 'R3',
      action: mode,
      detail: injected ? '插在结果流里的推荐位，且一个字都没沾上' : '完成同义扩展后仍没有任何字面重合',
      points,
      hide: mode === 'hide'
    });
    return out;
  }

  /* ---------- R5 超短切片 ---------- */

  function runShortClipRule(record, qm, terms, cfg) {
    const out = [];
    const r = cfg.rules.shortClip;
    if (!r.enabled) return out;
    const sec = record.it.durationSec;
    if (sec === undefined || sec === null) return out;
    const cov = coverage(record, qm, terms);
    const titleLen = B.stats.charLen(record.it.title || '');
    const phraseHit = record.phraseWholeHit === true;
    if (phraseHit) return out; // 命中整条查询短语 → 强制豁免
    if (sec < (r.maxSec || 45) && cov <= (r.minCoverage === undefined ? 0.5 : r.minCoverage) && titleLen < 12) {
      if (sec < 20 && cov === 0) {
        // 归 R3，直接隐藏
        out.push({ rule: 'R3', action: 'hide', detail: `超短视频（${sec}s）且零覆盖`, points: 0, hide: true });
        return out;
      }
      const mode = r.mode === 'hide' ? 'hide' : r.mode;
      out.push({
        rule: 'R5',
        action: mode,
        detail: `时长仅 ${sec} 秒且覆盖度低`,
        points: mode === 'hide' ? 0 : -1.5,
        hide: mode === 'hide'
      });
    }
    return out;
  }

  /* ---------- R8 SEO 矩阵占位 ---------- */

  /**
   * R8：极低播放 + 标题多段 # / 作者名含查询词片段。
   * 依据 8 词 × 前 20 的实测：6 删 0 误杀；R2 的 10 万播放门槛对 0–800 播放的矩阵号无效。
   */
  function runMatrixRule(record, qm, cfg) {
    const r = cfg.rules.matrix;
    if (!r || !r.enabled) return [];
    const it = record.it;
    const play = it.stats && it.stats.play;
    const maxPlay = r.maxPlay === undefined ? 5 : r.maxPlay;
    if (play === undefined || play > maxPlay) return [];
    const hashtags = ((it.title || '').match(/#/g) || []).length;
    const author = (it.author && it.author.name) || '';
    const authorHit = qm.segments.some((s) => s.length >= 2 && author.indexOf(s) >= 0);
    if (hashtags < (r.minHashtags === undefined ? 2 : r.minHashtags) && !authorHit) return [];
    const mode = r.mode === 'hide' ? 'hide' : r.mode;
    return [
      {
        rule: 'R8',
        action: mode,
        detail: `低播放 SEO 矩阵（播放 ${play}${hashtags >= 2 ? `，${hashtags} 个 # 分段` : ''}${authorHit ? '，作者名含查询词' : ''}）`,
        points: mode === 'hide' ? 0 : -3.0,
        hide: mode === 'hide'
      }
    ];
  }

  /* ---------- R2 无关注水（需要 hit/stats，打分后判定） ---------- */

  function applyJunkRule(record, qm, terms, cfg) {
    const r = cfg.rules.junk;
    if (!r.enabled || record.ex.filters.length) return; // 已被 hide 的条目不再重复判定
    const title = record.it.title || '';
    const cov = coverage(record, qm, terms);
    const junkHit = B.dictionary.JUNK_PATTERNS.some((re) => re.test(title));
    const lowInter = lowInteraction(record, cfg);
    const tooShortTitle = B.stats.charLen(title) < 6;
    const hit =
      (junkHit && cov === 0) ||
      (lowInter && record.it.durationSec !== undefined && record.it.durationSec < 90) ||
      (tooShortTitle && cov === 0);
    if (!hit) return;
    if (isFresh(record.it.stats, record.it.pubTime, 3)) return; // 发布 < 3 天豁免
    if (!hasStats(record.it.stats)) return; // stats 缺失豁免
    const reasons = [];
    if (junkHit && cov === 0) reasons.push('标题党模板 + 零覆盖');
    if (lowInter && record.it.durationSec !== undefined && record.it.durationSec < 90) reasons.push('高播放低互动且时长很短');
    if (tooShortTitle && cov === 0) reasons.push('标题过短 + 零覆盖');
    const mode = r.mode === 'hide' ? 'hide' : r.mode;
    record.ex.filters.push({
      rule: 'R2',
      action: mode,
      detail: reasons.join('，'),
      points: mode === 'hide' ? 0 : -2.5,
      hide: mode === 'hide'
    });
    if (mode !== 'hide') record.ex.penalties.push({ code: 'junk', label: reasons.join('，'), points: -2.5 });
  }

  /**
   * F5：只用卡片/接口可见的弹幕、评论判断「互动塌陷」，不再用点赞/投币（实测误罚 14/40）。
   * 两个可见信号都取不到时不罚；任一信号正常即不罚。
   */
  function lowInteraction(record, cfg) {
    const stats = record.it.stats;
    if (!stats || stats.play === undefined || stats.play <= 0) return false;
    if (stats.play < cfg.eng.minPlayForPenalty) return false;
    if (isFresh(stats, record.it.pubTime, 3)) return false;
    if (stats.danmaku === undefined && stats.reply === undefined) return false;
    if (stats.danmaku !== undefined && stats.danmaku / stats.play >= 0.00002) return false;
    if (stats.reply !== undefined && stats.reply / stats.play >= 0.000002) return false;
    return true;
  }

  /* ---------- R4 重复搬运 ---------- */

  function duplicateGroups(records, cfg) {
    const r = cfg.rules.duplicate;
    if (!r.enabled) return [];
    const sorted = records.slice().sort((a, b) => b.ex.score - a.ex.score);
    const groups = [];
    const assigned = new Map();

    sorted.forEach((rec) => {
      if (assigned.has(rec.it.id)) return;
      if (!rec.ex.kept) return;
      const key = normTitle(rec.it);
      if (!key) return;
      const group = [rec];
      sorted.forEach((other) => {
        if (other === rec || assigned.has(other.it.id) || !other.ex.kept) return;
        const otherKey = normTitle(other.it);
        const same = otherKey === key;
        const sim = same ? 1 : jaccard(key, otherKey);
        if (sim < (r.jaccard === undefined ? 0.88 : r.jaccard)) return;
        // 守卫 1：时长相对差 < 20%
        if (rec.it.durationSec !== undefined && other.it.durationSec !== undefined) {
          const a = rec.it.durationSec;
          const b = other.it.durationSec;
          const tol = r.durationTolerance === undefined ? 0.2 : r.durationTolerance;
          if (Math.abs(a - b) / Math.max(1, Math.min(a, b)) > tol) return;
        }
        // 守卫 2：两侧都能抽到集数/编号且值不同 → 不算重复
        const epA = episodeOf(rec.it.title);
        const epB = episodeOf(other.it.title);
        if (epA && epB && epA !== epB) return;
        group.push(other);
        other.ex.similarity = sim;
        assigned.set(other.it.id, rec.it.id);
      });
      if (group.length > 1) groups.push(group);
    });

    return groups;
  }

  function applyDuplicateFold(records, cfg) {
    const groups = duplicateGroups(records, cfg);
    const r = cfg.rules.duplicate;
    groups.forEach((group) => {
      const head = group[0];
      head.ex.foldedGroup = group.slice(1).map((g) => ({ id: g.it.id, title: g.it.title, score: g.ex.score }));
      group.slice(1).forEach((g) => {
        const detail = `与《${head.it.title}》标题相似度 ${(g.ex.similarity || 0).toFixed(2)}，已折叠`;
        const mode = r.mode === 'hide' ? 'hide' : r.mode;
        g.ex.filters.push({ rule: 'R4', action: mode, detail, points: 0, hide: true });
        g.ex.foldedInto = head.it.id;
        g.ex.kept = false;
        if (mode !== 'hide') g.ex.penalties.push({ code: 'duplicate', label: detail, points: -2.0 });
      });
    });
    return groups;
  }

  /* ---------- R6 作者多样性 ---------- */

  function applyDiversity(kept, qm, cfg) {
    const r = cfg.rules.diversity;
    if (!r.enabled) return [];
    const intent = qm.intent;
    if (!(intent === 'entertainment' || intent === 'default')) return [];
    if (qm.segments.length > 2) return [];
    const max = (intent === 'tutorial' ? 3 : r.maxPerAuthorInTop10) || 2;
    const seen = new Map();
    const head = [];
    const overflow = [];
    kept.forEach((rec) => {
      const name = (rec.it.author && rec.it.author.name) || '';
      if (!name) {
        head.push(rec);
        return;
      }
      const n = (seen.get(name) || 0) + 1;
      seen.set(name, n);
      if (n > max) overflow.push({ rec, author: name, nth: n, index: head.length });
      else head.push(rec);
    });
    if (!overflow.length) return [];
    // 只看前 10 名内是否超限
    const inTop10 = overflow.filter((o) => o.index < 10);
    const moved = [];
    inTop10.forEach((o) => {
      const from = head.indexOf(o.rec);
      if (from >= 0) head.splice(from, 1);
      o.rec.ex.filters.push({
        rule: 'R6',
        action: r.mode || 'shift',
        detail: `同一 UP 主「${o.author}」第 ${o.nth} 条，已后移`,
        points: 0,
        hide: false
      });
      moved.push(o.rec);
    });
    moved.forEach((rec, i) => {
      const insertAt = Math.min(head.length, 10 + i);
      head.splice(insertAt, 0, rec);
    });
    // 就地写回，保持与文档「kept 数组被重排」的语义一致
    kept.length = 0;
    head.forEach((rec) => kept.push(rec));
    return moved;
  }

  /* ---------- R7 兜底 ---------- */

  function ensureMinKeep(kept, removed, cfg) {
    const min = cfg.flow.minKeep === undefined ? 6 : cfg.flow.minKeep;
    if (kept.length >= min || !removed.length) return [];
    // F4：兜底只补「因零覆盖被隐藏、且不是广告/推广/标题党」的条目；
    // 已判 hide 的重复、切片、黑名单不回流，避免把刚过滤掉的东西又补回来。
    const pool = removed
      .filter((s) => {
        const hide = s.ex.filters.find((f) => f.hide);
        if (!hide || hide.rule !== 'R3') return false;
        if (s.it.badges && s.it.badges.some((b) => /广告|推广|赞助/.test(String(b)))) return false;
        if (B.dictionary.JUNK_PATTERNS.some((re) => re.test(s.it.title || ''))) return false;
        return true;
      })
      .sort((a, b) => b.ex.score - a.ex.score);
    const restored = [];
    for (const rec of pool) {
      if (kept.length >= min) break;
      rec.ex.kept = true;
      rec.ex.mustKeep = true;
      rec.ex.filters.push({
        rule: 'R7',
        action: 'keep',
        detail: '规则过滤后结果不足，已按分数补回',
        points: 0,
        hide: false
      });
      rec.ex.reconFallback = '规则过滤后结果不足，按分数补回';
      kept.push(rec);
      restored.push(rec);
    }
    return restored;
  }

  B.rules = {
    normTitle,
    jaccard,
    episodeOf,
    interactionQuality,
    isFresh,
    hasStats,
    lowInteraction,
    coverage,
    coverageParts,
    adBadge,
    runAdRule,
    runIrrelevantRule,
    runShortClipRule,
    runMatrixRule,
    applyJunkRule,
    applyDuplicateFold,
    applyDiversity,
    ensureMinKeep
  };
})(typeof window !== 'undefined' ? window : globalThis);
