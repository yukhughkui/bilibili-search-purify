/**
 * Anong0u0《B站搜索：屏蔽无关推荐 + 恢复分区筛选》(Greasy Fork 605788, v1.1.0) 的判定逻辑复刻。
 *
 * 原脚本不读标题文本做模糊匹配，而是直接吃 B 站自己渲染的高亮：
 *   HIGHLIGHT = '.bili-video-card__info--tit em.keyword'
 *   - 「隐藏无高亮」默认开：卡片标题里一个 <em class="keyword"> 都没有 → 隐藏；
 *   - 「严格匹配」：need = 关键词的「分段数」(汉字连续段 + 非汉字字母数字连续段)，
 *     标题里高亮词的**去重个数** < need → 判为 partial → 隐藏。
 * 注意 need > 1 才生效：单个汉字段（如「史家双壁」「门阀政治」）在严格模式下等于没开。
 *
 * 另外它默认还会给 URL 加「发布时间：全部」筛选（pubtime_begin_s/end_s），
 * 那是请求层行为，不在本判定函数里；报告里单独用第二份夹具验证。
 */

/** 原脚本的 segmentCount：NFKC 后按「汉字连续段 | 非汉字字母数字连续段」计数 */
export function segmentCount(keyword) {
  const norm = String(keyword || '').normalize('NFKC');
  const m = norm.match(/\p{sc=Han}+|[[\p{L}\p{N}]--\p{sc=Han}]+/gv);
  return m ? m.length : 0;
}

/** 从标题富文本里取高亮词 */
export function highlightTerms(titleHtml) {
  const out = [];
  const re = /<em[^>]*>([\s\S]*?)<\/em>/gi;
  let m;
  while ((m = re.exec(String(titleHtml || '')))) {
    const text = m[1].replace(/<[^>]*>/g, '').trim();
    if (text) out.push(text);
  }
  return out;
}

/** 原脚本 isPartial：只比数量、不比文字（繁简由 B 站高亮决定） */
export function isPartial(terms, need) {
  if (!(need > 1) || !terms.length) return false;
  return new Set(terms.map((t) => t.normalize('NFKC').toLowerCase())).size < need;
}

/**
 * @param {{title:string, titleHtml:string}} item
 * @param {{keyword:string, mode:'hide'|'strict'}} opts
 */
export function judge(item, opts) {
  const need = segmentCount(opts.keyword);
  const terms = highlightTerms(item.titleHtml || item.title);
  if (!terms.length) {
    return { hide: true, reason: `标题无高亮（need=${need}）` };
  }
  if (opts.mode === 'strict' && isPartial(terms, need)) {
    return { hide: true, reason: `高亮去重 ${new Set(terms).size} < 分段 ${need}（${terms.join('/')}）` };
  }
  return { hide: false, reason: `高亮 ${terms.join('/')}` };
}

export const META = {
  id: 'anong0u0',
  name: 'B站搜索：屏蔽无关推荐 + 恢复分区筛选（Anong0u0，Greasy Fork 605788 v1.1.0）',
  source: '本地 UserScript 源文件（用户提供，与第 3 份文件 SHA256 完全一致）',
  modes: [
    { key: 'hide', label: '隐藏无高亮（默认开）' },
    { key: 'strict', label: '严格匹配（高亮数 < 分段数）' }
  ]
};
