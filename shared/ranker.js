/**
 * 排序器主流程（文档第 11 节骨架的实现）。
 * 输入只有适配层给出的 SearchItem[]，输出可见顺序 + 全量 Explain。
 * 契约铁律：这里不读 DOM、不出现任何 B 站字段名。
 */
(function (global) {
  'use strict';
  const B = (global.BiliClean = global.BiliClean || {});
  const FIELD_LABEL = { title: '标题', tags: '标签', desc: '简介', author: 'UP 主' };
  const round2 = (v) => Math.round(v * 100) / 100;

  function dedupeById(items) {
    const seen = new Set();
    const out = [];
    (items || []).forEach((it) => {
      const id = it && (it.id || it.url);
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push(it);
    });
    return out;
  }

  function officialOrder(items) {
    return items
      .slice()
      .sort((a, b) => {
        const pa = (a.ctx && a.ctx.pageIndex) || 0;
        const pb = (b.ctx && b.ctx.pageIndex) || 0;
        if (pa !== pb) return pa - pb;
        return ((a.ctx && a.ctx.rankInPage) || 0) - ((b.ctx && b.ctx.rankInPage) || 0);
      });
  }

  function newExplain(item) {
    return {
      itemId: item.id,
      score: 0,
      dispScore: 0,
      rankBefore: 0,
      rankAfter: 0,
      kept: true,
      mustKeep: false,
      hits: [],
      bonuses: [],
      penalties: [],
      filters: [],
      recon: ''
    };
  }

  function eFresh(item, qm, cfg) {
    const r = cfg.recency;
    if (!r.enabled) return { factor: 1, note: '已关闭时效调整' };
    const pub = item.pubTime;
    if (!pub) {
      return { factor: 1, note: r.unknownAsNew ? '发布时间未知，按新内容处理' : '发布时间未知，未做时效调整' };
    }
    let age = (Date.now() - pub) / 86400000;
    if (!isFinite(age) || age < 0) age = 0;
    const d = B.config.perIntent(r.d, qm.intent);
    const half = B.config.perIntent(r.halfLifeDays, qm.intent);
    const factor = 1 - d * (1 - Math.pow(2, -age / Math.max(1, half)));
    return { factor, ageDays: age, note: '' };
  }

  function eEngagement(item, qm, cfg) {
    const stats = item.stats;
    if (!stats || stats.play === undefined) return { value: 0, note: '缺互动数据，未计入' };
    const beta = B.config.perIntent(cfg.eng.beta, qm.intent);
    const play = Math.max(0, stats.play);
    const ePlay = Math.log10(1 + play) / 7;
    const likes = (stats.like || 0) + 2 * (stats.coin || 0) + 2 * (stats.fav || 0);
    const eQuality = Math.max(0, Math.min(1, likes / (1 + play) / (cfg.eng.qualityTarget || 0.08)));
    const value = beta * (cfg.eng.playWeight * ePlay + cfg.eng.qualityWeight * eQuality);
    return { value, eQuality, note: '' };
  }

  function countEmHits(item, qm) {
    if (!item.titleHtml) return 0;
    const re = /<em[^>]*>([\s\S]*?)<\/em>/gi;
    let m;
    let n = 0;
    while ((m = re.exec(item.titleHtml))) {
      const text = m[1].replace(/<[^>]*>/g, '').replace(/\s+/g, '');
      const cand = B.query.normalize(text);
      if (!cand) continue;
      if (qm.whole.indexOf(cand) >= 0 || cand.indexOf(qm.whole) >= 0) n += 1;
    }
    return n;
  }

  function scoreRecord(rec, qm, terms, stats, cfg) {
    const it = rec.it;
    const texts = rec.texts;
    const hits = [];
    let sRel = 0;
    const bMap = { title: cfg.bm25.bTitle, tags: cfg.bm25.bTags, desc: cfg.bm25.bDesc, author: cfg.bm25.bAuthor };

    terms.forEach((t) => {
      B.stats.FIELDS.forEach((f) => {
        const tf = B.stats.countOccurrences(texts[f], t.text);
        if (!tf) return;
        const len = B.stats.charLen(texts[f]) || 1;
        const b = bMap[f];
        const avg = stats.avgLen[f] || 1;
        const K = cfg.bm25.k1 * (1 - b + b * (len / avg));
        const idf = stats.idf(t.text, cfg);
        const tfNorm = (t.weight * tf * (cfg.bm25.k1 + 1)) / (tf + K);
        const points = idf * tfNorm * (cfg.field[f] || 0);
        sRel += points;
        hits.push({
          term: t.text,
          type: t.type,
          field: f,
          tf,
          idf: round2(idf),
          points: round2(points),
          source: t.source
        });
      });
    });
    rec.hits = hits;

    const covParts = B.rules.coverageParts(rec, qm, terms);
    rec.coverage = covParts.ratio;
    rec.touched = covParts.hit.some((t) => t.type !== 'synonym');
    rec.phraseWholeHit = !!(qm.whole && texts.title.indexOf(qm.whole) >= 0);
    rec.phraseDescHit = !!(qm.whole && (texts.desc.indexOf(qm.whole) >= 0 || texts.tags.indexOf(qm.whole) >= 0));

    const bonuses = [];
    const emCount = countEmHits(it, qm);
    const emBonus = Math.min(cfg.bonus.emCap, emCount * cfg.bonus.em);
    if (emBonus > 0) bonuses.push({ code: 'em', label: `命中 B 站高亮词 ×${emCount}`, points: round2(emBonus) });
    if (rec.phraseWholeHit) {
      bonuses.push({ code: 'phrase', label: '整条查询连续出现在标题', points: cfg.bonus.phraseWhole });
    }
    if (rec.phraseDescHit) {
      bonuses.push({ code: 'phrase_desc', label: '整条查询连续出现在简介/标签', points: cfg.bonus.phraseDesc });
    }
    let typeFit = 0;
    if (qm.intent === 'tutorial' && (it.kind === 'course' || it.kind === 'pgc')) {
      typeFit = cfg.bonus.typeFit;
      bonuses.push({ code: 'type_fit', label: '教程意图下的课程/番剧页面', points: typeFit });
    }

    const eng = eEngagement(it, qm, cfg);
    if (eng.value > 0) bonuses.push({ code: 'eng', label: '播放与互动（弱信号）', points: round2(eng.value) });
    rec.engQuality = eng.eQuality || 0;
    rec.engValue = eng.value;

    const covMod = 0.85 + cfg.bonus.coverageWeight * rec.coverage;
    const pre = sRel * covMod + emBonus + (rec.phraseWholeHit ? cfg.bonus.phraseWhole : 0) +
      (rec.phraseDescHit ? cfg.bonus.phraseDesc : 0) + typeFit + eng.value;
    const fresh = eFresh(it, qm, cfg);
    let score = pre * fresh.factor;

    const penalties = [];
    const stalePoints = pre * (fresh.factor - 1);
    if (stalePoints < -0.05) {
      penalties.push({ code: 'stale', label: `发布 ${Math.round(fresh.ageDays || 0)} 天前，时效衰减`, points: round2(stalePoints) });
    }

    const junkHit = B.dictionary.JUNK_PATTERNS.some((re) => re.test(it.title || ''));
    if (junkHit && cfg.penalty.junkTitle > 0) {
      penalties.push({ code: 'junk_title', label: '标题党模板', points: -cfg.penalty.junkTitle });
      score -= cfg.penalty.junkTitle;
    }
    if (B.rules.lowInteraction(rec, cfg) && cfg.penalty.lowInteraction > 0) {
      penalties.push({ code: 'low_interaction', label: '互动塌陷（弹幕/评论与播放量严重不匹配）', points: -cfg.penalty.lowInteraction });
      score -= cfg.penalty.lowInteraction;
    }
    const titleLen = B.stats.charLen(it.title || '');
    if (titleLen > 30 && qm.chars.length) {
      const titleText = texts.title;
      const hitChars = qm.chars.filter((c) => titleText.indexOf(c) >= 0).length;
      if (hitChars / qm.chars.length > 0.6 && cfg.penalty.keywordStuff > 0) {
        penalties.push({ code: 'keyword_stuff', label: '标题关键词堆砌', points: -cfg.penalty.keywordStuff });
        score -= cfg.penalty.keywordStuff;
      }
    }

    // 覆盖度乘性调制只作用于相关性主干，不放大 bonus/penalty（文档 4.4 公式的线性叠加部分已单独相加）
    rec.ex.hits = hits.slice().sort((a, b) => b.points - a.points);
    rec.ex.bonuses = bonuses;
    rec.ex.penalties = penalties;
    rec.ex.score = score;
    rec.ex._freshNote = fresh.note;
  }

  function dispScore(score) {
    if (!isFinite(score)) return 0;
    const v = 100 * (1 - Math.exp(-score / 8));
    return Math.max(0, Math.min(100, Math.round(v)));
  }

  function buildRecon(ex) {
    if (ex.foldedInto) return ex.filters.find((f) => f.rule === 'R4')?.detail || '与另一条结果相似，已折叠';
    const parts = [];
    const pos = []
      .concat(ex.hits.filter((h) => h.points > 0).map((h) => ({
        p: h.points,
        text: h.type === 'synonym'
          ? `「${h.term}」为「${h.source}」的同义扩展，命中${FIELD_LABEL[h.field]}（+${h.points.toFixed(1)}）`
          : `命中「${h.term}」于${FIELD_LABEL[h.field]}（+${h.points.toFixed(1)}）`
      })))
      .concat(ex.bonuses.map((b) => ({ p: b.points, text: `${b.label}（+${Number(b.points).toFixed(1)}）` })))
      .sort((a, b) => b.p - a.p)
      .slice(0, 2);
    pos.forEach((x) => parts.push(x.text));

    const neg = ex.penalties.slice().sort((a, b) => a.points - b.points)[0];
    if (neg && parts.length < 3) parts.push(`${neg.label}（${neg.points.toFixed(1)}）`);

    const hideFilter = ex.filters.find((f) => f.hide);
    if (!parts.length && hideFilter) parts.push(`${hideFilter.detail}`);
    if (ex.mustKeep) parts.push('规则过滤后结果不足，按分数补回');
    if (!parts.length) parts.push(ex._freshNote || '字面命中很少，排序靠后');
    return parts.slice(0, 3).join('；');
  }

  function filteredCountOf(ex) {
    const out = { ad: 0, junk: 0, irrelevant: 0, duplicate: 0, clip: 0, matrix: 0 };
    if (ex.kept) return out;
    const hide = ex.filters.find((f) => f.hide);
    if (!hide) return out;
    if (hide.rule === 'R1') out.ad += 1;
    else if (hide.rule === 'R2') out.junk += 1;
    else if (hide.rule === 'R3') out.irrelevant += 1;
    else if (hide.rule === 'R4') out.duplicate += 1;
    else if (hide.rule === 'R5') out.clip += 1;
    else if (hide.rule === 'R8') out.matrix += 1;
    else if (hide.rule === 'R0') out.irrelevant += 1;
    return out;
  }

  function applyTopAnchor(order, cfg) {
    const penalty = cfg.flow.topAnchorPenalty || 0;
    if (penalty <= 0 || order.length < 4) return order;
    // 简化实现：官方前三名若被挤出前三且与第三名分差 < 0.6，则按官方位次插回前三
    for (let target = 0; target < 3; target++) {
      const inTop = order.slice(0, 3).some((r) => r.ex.rankBefore === target + 1);
      if (inTop) continue;
      const rec = order.find((r) => r.ex.rankBefore === target + 1 && r.ex.kept);
      if (!rec) continue;
      const third = order[2];
      if (!third) continue;
      if (Math.abs(third.ex.score - rec.ex.score) < 0.6) {
        const from = order.indexOf(rec);
        if (from < 0) continue;
        order.splice(from, 1);
        order.splice(Math.min(2, order.length), 0, rec);
      }
    }
    return order;
  }

  function rank(items, query, cfg) {
    const set = dedupeById(items);
    const qm = B.query.build(query, cfg);
    const stats = B.stats.buildStats(set);
    let terms = B.stats.applyHighlightBootstrap(qm, set, stats, cfg);
    terms = B.stats.maybeExpandSynonyms(qm, terms, stats, cfg);
    // 专名保护：压掉专名内部的 n-gram 与歧义同形子串（双壁/双璧），
    // 但保留「史家」这类仍有检索意义的完整领域词，避免把史家题材整片误杀。
    const protectedNames = qm.protectedNames || [];
    if (protectedNames.length) {
      const ambiguous = B.dictionary.AMBIGUOUS_SUBSTRINGS || [];
      terms = terms.filter((t) => {
        // 歧义同形子串一律不计分（无论是否落在专名内部）
        if (ambiguous.indexOf(t.text) >= 0) return false;
        const insideName = protectedNames.some((n) => n !== t.text && n.indexOf(t.text) >= 0);
        if (!insideName) return true;
        if (t.type === 'bigram' || t.type === 'unigram') return false;
        return true;
      });
    }
    qm.terms = terms;

    const records = set.map((it) => ({
      it,
      texts: stats.texts.get(it.id),
      ex: newExplain(it),
      coverage: 0,
      touched: false,
      phraseWholeHit: false,
      termsCache: null
    }));

    records.forEach((rec) => {
      scoreRecord(rec, qm, terms, stats, cfg);
      const ex = rec.ex;
      const isBlack = (cfg.blacklist.ids || []).indexOf(rec.it.id) >= 0;
      if (isBlack) {
        ex.filters.push({ rule: 'R0', action: 'hide', detail: '你在解释面板里标记了「这条其实不相关」', points: 0, hide: true });
      }
      // R1 广告（角标强信号 / 推广文案弱信号）
      B.rules.runAdRule(rec.it, cfg).forEach((f) => ex.filters.push(f));
      // R3 零覆盖（最主要的一条）
      if (!ex.filters.some((f) => f.hide)) {
        B.rules.runIrrelevantRule(rec, qm, terms, cfg).forEach((f) => ex.filters.push(f));
      }
      // R5 超短切片（可归 R3）
      if (!ex.filters.some((f) => f.hide)) {
        B.rules.runShortClipRule(rec, qm, terms, cfg).forEach((f) => ex.filters.push(f));
      }
      // R8 SEO 矩阵占位（极低播放 + 多段 # / 作者名含查询词）
      if (!ex.filters.some((f) => f.hide)) {
        B.rules.runMatrixRule(rec, qm, cfg).forEach((f) => ex.filters.push(f));
      }
      // R2 无关注水（打分后）
      B.rules.applyJunkRule(rec, qm, terms, cfg);

      const hide = ex.filters.some((f) => f.hide);
      if (hide) ex.kept = false;
      const downPoints = ex.filters.reduce((s, f) => s + (f.points || 0), 0);
      ex.score += downPoints;
      ex.dispScore = dispScore(ex.score);
    });

    // 排序：分数 desc → 官方页序 → 页内序
    const byOfficial = (a, b) => {
      const pa = (a.it.ctx && a.it.ctx.pageIndex) || 0;
      const pb = (b.it.ctx && b.it.ctx.pageIndex) || 0;
      if (pa !== pb) return pa - pb;
      return ((a.it.ctx && a.it.ctx.rankInPage) || 0) - ((b.it.ctx && b.it.ctx.rankInPage) || 0);
    };
    const pref = cfg.sortPreference || 'relevance';
    const comparator = (a, b) => {
      if (pref === 'new') {
        const ta = a.it.pubTime === undefined ? -Infinity : a.it.pubTime;
        const tb = b.it.pubTime === undefined ? -Infinity : b.it.pubTime;
        if (tb !== ta) return tb - ta;
      } else if (pref === 'quality') {
        const qa = (a.engValue || 0) + a.ex.score * 0.001;
        const qb = (b.engValue || 0) + b.ex.score * 0.001;
        if (qb !== qa) return qb - qa;
      }
      if (b.ex.score !== a.ex.score) return b.ex.score - a.ex.score;
      return byOfficial(a, b);
    };

    officialOrder(set).forEach((it, i) => {
      const rec = records.find((r) => r.it.id === it.id);
      if (rec) rec.ex.rankBefore = i + 1;
    });

    let kept = records.filter((r) => r.ex.kept).sort(comparator);

    // R4 折叠（只处理保留条目）
    B.rules.applyDuplicateFold(records, cfg);
    kept = records.filter((r) => r.ex.kept).sort(comparator);

    // R6 作者多样性
    B.rules.applyDiversity(kept, qm, cfg);

    // R7 兜底
    const removed = records.filter((r) => !r.ex.kept);
    B.rules.ensureMinKeep(kept, removed, cfg);

    let final = kept.filter((r) => r.ex.kept);
    if (pref === 'relevance') final = applyTopAnchor(final, cfg);

    final.forEach((rec, i) => {
      rec.ex.rankAfter = i + 1;
      rec.ex.dispScore = dispScore(rec.ex.score);
    });
    records.forEach((rec) => {
      if (!rec.ex.kept) rec.ex.rankAfter = 0;
      rec.ex.recon = buildRecon(rec.ex);
    });

    const filteredCount = { ad: 0, junk: 0, irrelevant: 0, duplicate: 0, clip: 0, matrix: 0 };
    records.forEach((rec) => {
      const c = filteredCountOf(rec.ex);
      Object.keys(c).forEach((k) => {
        filteredCount[k] += c[k];
      });
    });

    const idf = {};
    terms.forEach((t) => {
      idf[t.text] = round2(stats.idf(t.text, cfg));
    });

    // 整页无相关：B 站常在第 2 页起整页给泛化兜底，硬排没有意义，交给 UI 提示
    const pageNoRelevance = records.length > 0 && records.every((r) => r.coverage === 0);

    return {
      order: final.map((r) => r.it),
      items: set,
      pageNoRelevance,
      explains: records.reduce((m, r) => {
        m[r.it.id] = r.ex;
        return m;
      }, {}),
      records,
      failed: false,
      filteredCount,
      visibleCount: final.length,
      totalCount: set.length,
      query: qm,
      stats: { N: stats.N, idf, avgLen: stats.avgLen },
      filteredHidden: records.filter((r) => !r.ex.kept),
      debug: { terms, coverage: records.map((r) => ({ id: r.it.id, cov: Math.round(r.coverage * 100) / 100 })) }
    };
  }

  B.ranker = { rank, dedupeById, officialOrder, dispScore, buildRecon };
})(typeof window !== 'undefined' ? window : globalThis);
