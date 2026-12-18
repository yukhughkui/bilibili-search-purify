/**
 * 极简 HTML 取值工具：只服务于「从搜索页 SSR 里把卡片字段抠出来」，不追求通用性。
 * 无第三方依赖，改版时只需要改这里的分片正则。
 */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (m, name) => (ENTITIES[name.toLowerCase()] !== undefined ? ENTITIES[name.toLowerCase()] : m));
}

export function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ''));
}

/** 把 "83.1万" / "1.2亿" / "732" 换算成整数；失败返回 undefined */
export function parseCount(text) {
  const s = String(text || '').trim();
  const m = s.match(/([\d.]+)\s*(万|亿)?/);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  if (m[2] === '万') return Math.round(n * 10000);
  if (m[2] === '亿') return Math.round(n * 100000000);
  return Math.round(n);
}

/** "5:42" / "1:02:03" → 秒 */
export function parseDuration(text) {
  const m = String(text || '').trim().match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/);
  if (!m) return undefined;
  return m[3] === undefined ? Number(m[1]) * 60 + Number(m[2]) : Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/**
 * 卡片上的相对/绝对时间文案 → epoch ms（近似：只到「日」）。
 * 支持：刚刚 / N分钟前 / N小时前 / 昨天 / 前天 / N天前 / 昨天 12:00 / 11月13日 / 2023-05-01 / 2025年1月2日
 */
export function parseCardDate(text, now = Date.now()) {
  const s = String(text || '').replace(/^[·\s]+/, '').trim();
  if (!s) return undefined;
  const nowD = new Date(now);
  const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (/刚刚/.test(s)) return now;
  let m = s.match(/(\d+)\s*分钟前/);
  if (m) return now - Number(m[1]) * 60000;
  m = s.match(/(\d+)\s*小时前/);
  if (m) return now - Number(m[1]) * 3600000;
  if (/昨天/.test(s)) return dayStart(nowD) - 86400000;
  if (/前天/.test(s)) return dayStart(nowD) - 2 * 86400000;
  m = s.match(/(\d+)\s*天前/);
  if (m) return dayStart(nowD) - Number(m[1]) * 86400000;
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  m = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  m = s.match(/^(\d{1,2})月(\d{1,2})日/);
  if (m) {
    const month = Number(m[1]) - 1;
    const day = Number(m[2]);
    let year = nowD.getFullYear();
    // 没写年份：若该日期比今天还晚，说明是去年的
    if (new Date(year, month, day).getTime() > dayStart(nowD) + 86400000) year -= 1;
    return new Date(year, month, day).getTime();
  }
  return undefined;
}

function firstMatch(re, text) {
  const m = re.exec(text);
  return m ? m[1] : '';
}

/**
 * 从搜索页 SSR HTML 里切出视频卡片。返回按渲染顺序排列的数组。
 * 选择器口径与三个油猴脚本一致：`.bili-video-card__wrap`（内层）→ 卡片详情。
 */
export function parseCards(html) {
  const chunks = String(html || '').split('bili-video-card__wrap').slice(1);
  const cards = [];
  for (const chunk of chunks) {
    // 只取到本卡片结束：遇到下一个卡片容器的列 div 就截断
    const block = chunk.split('</div></div></div></div>')[0];
    const hrefRaw = firstMatch(/href="([^"]*)"/, block);
    const href = decodeEntities(hrefRaw);
    const titleHtmlRaw = firstMatch(/<h3 class="bili-video-card__info--tit"[^>]*>(.*?)<\/h3>/s, block);
    const titleAttr = firstMatch(/<h3 class="bili-video-card__info--tit"\s+title="([^"]*)"/, block);
    const titleHtml = decodeEntities(titleHtmlRaw).trim();
    const title = stripTags(titleHtml || titleAttr).trim();
    const authorRaw = firstMatch(/class="bili-video-card__info--author"[^>]*>([^<]*)</, block);
    const dateRaw = firstMatch(/class="bili-video-card__info--date"[^>]*>([^<]*)</, block);
    const durationRaw = firstMatch(/class="bili-video-card__stats__duration"[^>]*>([^<]*)</, block);
    const stats = [...block.matchAll(/class="bili-video-card__stats--item"[^>]*>[\s\S]*?<span[^>]*>([^<]*)<\/span>/g)].map((m) =>
      decodeEntities(m[1]).trim()
    );
    const bvid = (href.match(/\/video\/(BV[0-9A-Za-z]+)/) || [])[1] || '';
    const adEvidence = [];
    if (/bili-video-card__info--ad/.test(block)) adEvidence.push('info--ad');
    if (/bili-video-card__stats--ad/.test(block)) adEvidence.push('stats--ad');
    if (/cm\.bilibili\.com/.test(block)) adEvidence.push('cm.bilibili.com');
    if (/gaoneng\.bilibili\.com/.test(block)) adEvidence.push('gaoneng');
    cards.push({
      href,
      bvid,
      titleHtml,
      title,
      author: decodeEntities(authorRaw).trim(),
      dateText: decodeEntities(dateRaw).replace(/^\s*·\s*/, '').trim(),
      duration: decodeEntities(durationRaw).trim(),
      playText: stats[0] || '',
      danmakuText: stats[1] || '',
      adEvidence
    });
  }
  return cards;
}
