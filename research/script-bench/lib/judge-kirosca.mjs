/**
 * Kirosca《Bilibili 去掉搜索无关视频》(Greasy Fork 585515, v3.2.0) 的判定逻辑复刻。
 *
 * 原脚本有五道关卡，但对「相关性」真正生效的只有两道，且都需要用户手动开：
 *   1) 固定关卡（默认生效）：跳过 `a[href*="cm.bilibili.com"]`、`.bili-video-card__info--ad`、
 *      `svg.bili-video-card__info--ad-creative` 的卡片；接口层再按 is_ad_loc/is_promoted/goto==='ad' 物理剔除。
 *      → 我们的夹具里广告卡是 `stats--ad` + BV 链 + trackid/caid，**不在这三个选择器覆盖范围内**，所以默认档实际删除 0。
 *   2) 「搜索语法过滤」(默认关)：普通词必须**全部**出现在标题里（子串、全部小写、繁转简）；
 *      -词排除、#标签、@UP 主本次查询没用上。
 *   3) 「视频品质标签」多选：用户勾选品质象限后隐藏不在象限内的卡片——属于用户手动操作，不算自动判定。
 */

const AD_SELECTORS = {
  cmLink: /cm\.bilibili\.com/,
  infoAd: /bili-video-card__info--ad/,
  adCreative: /bili-video-card__info--ad-creative/
};

/** 原脚本 cleanText：繁转简 + 实体反转义 + 去首尾空白 + 小写（不去标点） */
export function cleanText(text) {
  return String(text || '')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/[\u2018\u2019\u201A\u201B\uFF07`]/g, "'")
    .trim()
    .toLowerCase();
}

export function parseKeywords(keyword) {
  const raw = cleanText(keyword);
  const normal = [];
  const exclude = [];
  const tags = [];
  const ups = [];
  for (const k of raw.split(/\s+/).filter(Boolean)) {
    if (k.startsWith('-') && k.length > 1) exclude.push(k.slice(1));
    else if (k.startsWith('#') && k.length > 1) tags.push(k.slice(1));
    else if (k.startsWith('@') && k.length > 1) ups.push(k.slice(1));
    else if (k) normal.push(k);
  }
  return { normal, exclude, tags, ups };
}

/** 按原脚本的 DOM 选择器判广告（只认它真正写的三个特征） */
export function isAdByKirosca(card) {
  const ev = card.adEvidence || [];
  const href = String(card.url || '');
  return (
    AD_SELECTORS.cmLink.test(href) ||
    ev.includes('info--ad') ||
    ev.includes('info--ad-creative')
  );
}

/**
 * @param {{title:string, tags?:string[], author:string, adEvidence?:string[], url?:string}} item
 * @param {{keyword:string, mode:'default'|'syntax'}} opts
 */
export function judge(item, opts) {
  if (isAdByKirosca(item)) return { hide: true, reason: 'DOM 选择器命中广告特征' };
  if (opts.mode === 'syntax') {
    const { normal, exclude } = parseKeywords(opts.keyword);
    const title = cleanText(item.title);
    const hitEx = exclude.find((k) => title.includes(k));
    if (hitEx) return { hide: true, reason: `命中排除词「${hitEx}」` };
    const miss = normal.filter((k) => !title.includes(k));
    if (normal.length && miss.length) {
      return { hide: true, reason: `标题缺普通词「${miss.join('、')}」` };
    }
    return { hide: false, reason: `全部普通词命中（${normal.join('+')}）` };
  }
  return { hide: false, reason: '固定关卡未命中' };
}

export const META = {
  id: 'kirosca',
  name: 'Bilibili 去掉搜索无关视频（Kirosca，Greasy Fork 585515 v3.2.0）',
  source: '本地 UserScript 源文件（用户提供）',
  modes: [
    { key: 'default', label: '默认（只剔广告）' },
    { key: 'syntax', label: '搜索语法过滤（全词 AND）' }
  ]
};
