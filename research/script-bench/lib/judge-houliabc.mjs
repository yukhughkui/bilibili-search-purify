/**
 * houliabc《B站搜索结果纯净版》(Greasy Fork 587793) 的判定逻辑复刻。
 *
 * 来源说明（重要）：
 * 本机网络访问 greasyfork.org 持续超时（DNS 被解析到 199.16.158.9，连接不通），
 * 无法下载原脚本源码。下面的判定按其行为描述复刻：
 *   1) 遍历 .bili-video-card 的标题，命中黑名单正则 → 隐藏；
 *   2) STRICT_MATCH_MODE 下把关键词对半切成两段，标题包含任意一段 → 保留，否则隐藏。
 * 黑名单只使用描述里点名的 6 个词（福利/私聊/传奇/创业/贷款/必看），
 * 实际名单更宽 → 真实删除数只会比这里更多，不会更少。
 */

const BLACKLIST = /福利|私聊|传奇|创业|贷款|必看/;

/**
 * 关键词对半切。
 * mode='char'（默认，字面理解）：先去掉空格，再按字符数从中间切开。
 * mode='segments'：若查询本身有空格分段，就按空格分段，否则退回 char。
 */
export function splitHalves(keyword, mode = 'char') {
  const raw = String(keyword || '').normalize('NFKC').trim();
  const segs = raw.split(/\s+/).filter(Boolean);
  if (mode === 'segments' && segs.length >= 2) return segs;
  const chars = Array.from(raw.replace(/\s+/g, ''));
  if (chars.length < 2) return [];
  const mid = Math.ceil(chars.length / 2);
  return [chars.slice(0, mid).join(''), chars.slice(mid).join('')];
}

/**
 * @param {{title: string}} item
 * @param {{keyword: string, strict?: boolean, blacklist?: boolean}} opts
 * @returns {{hide: boolean, reason: string}}
 */
export function judge(item, opts) {
  const title = String(item.title || '');
  if (opts.blacklist !== false && BLACKLIST.test(title)) {
    return { hide: true, reason: `黑名单命中 ${title.match(BLACKLIST)[0]}` };
  }
  if (opts.strict) {
    const halves = splitHalves(opts.keyword, opts.splitMode || 'char');
    if (halves.length) {
      const hit = halves.filter((h) => title.includes(h));
      if (!hit.length) return { hide: true, reason: `对半切 ${halves.join(' | ')} 均未命中` };
      return { hide: false, reason: `命中半段「${hit.join('、')}」` };
    }
  }
  return { hide: false, reason: '未命中任何规则' };
}

export const META = {
  id: 'houliabc',
  name: 'B站搜索结果纯净版（houliabc，Greasy Fork 587793）',
  source: '用户转述行为，未能取得源码（greasyfork 不可达）',
  modes: [
    { key: 'blacklist', label: '黑名单正则（默认开）' },
    { key: 'strict', label: 'STRICT_MATCH_MODE 对半切' }
  ]
};
