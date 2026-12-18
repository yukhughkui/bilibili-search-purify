/**
 * 真实抓取：search.bilibili.com 的 SSR 首屏 + /all/v2 接口补字段，落成夹具。
 *
 * 为什么两份数据都要：
 * - SSR 卡片是用户真正看到的顺序，且**广告位只在这里**（`stats--ad` + trackid/caid 链接），接口里没有；
 * - 接口给 `description / tag / pubdate / play / like / favorites` 这些卡片上没有的字段，我们的规则要用。
 *
 * 用法：node fetch-fixtures.mjs [--force]
 * 输出：fixtures/<slug>.json、fixtures/raw/<slug>.html.gz
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { parseCards, parseCount, parseDuration, parseCardDate, stripTags } from './lib/html.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(HERE, 'fixtures');
const RAW_DIR = path.join(FIXTURE_DIR, 'raw');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 查询集：5 条指定 + 3 条补充（商业词/垂直词/四字词各一） */
export const QUERIES = [
  { slug: 'shijia-shuangbi', q: '史家双壁', why: '四字词，用户指定；整词只有 4 字，用来验「对半切」' },
  { slug: 'menfa-zhengzhi', q: '门阀政治', why: '四字词，用户指定；同义表述多（士族/世家），检召回' },
  { slug: 'mingdai-yitiaobianfa', q: '明代 一条鞭法', why: '双段查询，用户指定；分段与汉字长度不一致' },
  { slug: 'fourier-zhiguan', q: '傅里叶变换 直观理解', why: '双段 + 长词，用户指定；高播放科普词' },
  { slug: 'na-lizi-dianchi', q: '钠离子电池 量产', why: '五字专业词 + 双段，用户指定；验 5 字词对半切' },
  { slug: 'xidiji-tuijian', q: '洗地机推荐', why: '用户指定；已知 SEO/投流矩阵重灾区' },
  { slug: 'kaoyan-fudao', q: '考研辅导', why: '商业教育词，已知零播放机构号占前排' },
  { slug: 'guangkejiao', q: '光刻胶', why: '垂直硬科技词，SEO 占位与真实科普混排' }
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, referer) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Referer: referer || 'https://search.bilibili.com/',
      'Accept-Language': 'zh-CN,zh;q=0.9'
    }
  });
  return { status: res.status, text: await res.text() };
}

function apiVideoMap(data) {
  const map = new Map();
  const groups = {};
  for (const group of data?.result || []) {
    groups[group.result_type] = (group.data || []).length;
    if (group.result_type !== 'video') continue;
    for (const v of group.data || []) {
      map.set(v.bvid, {
        bvid: v.bvid,
        aid: v.aid,
        titleHtml: v.title,
        title: stripTags(v.title),
        description: v.description || '',
        tag: v.tag || '',
        typename: v.typename || '',
        typeid: v.typeid || '',
        play: v.play,
        danmaku: v.video_review,
        like: v.like,
        favorites: v.favorites,
        review: v.review,
        duration: v.duration,
        pubdate: v.pubdate,
        isUnionVideo: v.is_union_video,
        hitColumns: v.hit_columns,
        rankIndex: v.rank_index
      });
    }
  }
  return { map, groups };
}

async function fetchOne({ slug, q, why }, force) {
  const outFile = path.join(FIXTURE_DIR, `${slug}.json`);
  if (!force && fs.existsSync(outFile)) {
    console.log(`skip ${slug}（已存在，--force 可重抓）`);
    return;
  }
  const now = Date.now();
  const ssrUrl = `https://search.bilibili.com/all?keyword=${encodeURIComponent(q)}`;
  const { status, text } = await fetchText(ssrUrl);
  if (status !== 200 || !text.includes('bili-video-card')) {
    throw new Error(`${q}: SSR 异常 http=${status} bytes=${text.length}`);
  }

  const parsed = parseCards(text);
  await sleep(1200);

  const apiUrl =
    'https://api.bilibili.com/x/web-interface/wbi/search/all/v2?keyword=' +
    encodeURIComponent(q) +
    '&page=1&page_size=20&web_location=1430654';
  const apiRes = await fetchText(apiUrl, ssrUrl);
  let apiJson = {};
  try {
    apiJson = JSON.parse(apiRes.text);
  } catch {
    throw new Error(`${q}: 接口非 JSON（可能触发风控）: ${apiRes.text.slice(0, 80)}`);
  }
  if (apiJson.code !== 0 || !apiJson.data?.result) {
    throw new Error(`${q}: 接口 code=${apiJson.code} / 无 result（v_voucher?）`);
  }
  const { map, groups } = apiVideoMap(apiJson.data);

  const cards = parsed.map((c, i) => {
    const api = c.bvid ? map.get(c.bvid) : undefined;
    const isAd = c.adEvidence.length > 0;
    return {
      rank: i + 1,
      bvid: c.bvid || null,
      url: c.href.startsWith('//') ? `https:${c.href}` : c.href,
      title: c.title,
      titleHtml: c.titleHtml,
      author: c.author,
      dateText: c.dateText,
      pubTime: api?.pubdate ? api.pubdate * 1000 : parseCardDate(c.dateText, now),
      duration: c.duration,
      durationSec: parseDuration(c.duration),
      play: api?.play !== undefined ? api.play : parseCount(c.playText),
      danmaku: api?.danmaku !== undefined ? api.danmaku : parseCount(c.danmakuText),
      like: api?.like,
      fav: api?.favorites,
      reply: api?.review,
      desc: api?.description || '',
      tags: api?.tag ? api.tag.split(',') : [],
      typename: api?.typename || '',
      isUnionVideo: api?.isUnionVideo,
      hitColumns: api?.hitColumns,
      isAd,
      adEvidence: c.adEvidence,
      inApi: Boolean(api)
    };
  });

  const fixture = {
    query: q,
    slug,
    why,
    fetchedAt: new Date(now).toISOString(),
    sources: { ssr: ssrUrl, api: apiUrl, apiGroups: groups },
    ssrBytes: text.length,
    cardCount: cards.length,
    cards
  };

  fs.mkdirSync(RAW_DIR, { recursive: true });
  fs.writeFileSync(path.join(RAW_DIR, `${slug}.html.gz`), zlib.gzipSync(Buffer.from(text, 'utf8')));
  fs.writeFileSync(outFile, JSON.stringify(fixture, null, 2) + '\n');
  const top = cards.slice(0, 20);
  console.log(
    `ok ${slug} 卡片=${cards.length} 前20广告=${top.filter((c) => c.isAd).length} 接口缺失=${top.filter((c) => !c.inApi).length}`
  );
  await sleep(1500);
}

const force = process.argv.includes('--force');
fs.mkdirSync(FIXTURE_DIR, { recursive: true });
for (const item of QUERIES) {
  await fetchOne(item, force);
}
console.log('done');
