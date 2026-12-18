/**
 * 适配层：B 站页面 → SearchItem（设计文档第 2 节「语义 → 字段 → 来源」对照表）。
 * 排序器只认 SearchItem，不认这里的任何类名；页面改版时只改本文件。
 *
 * 取数优先级（另一路侦察实测：/all 首屏是 SSR，拦不到 XHR，必须读 DOM / Vue 实例）：
 *  1) 卡片对应 Vue 组件上的 props.info（搜索接口的原始条目，字段最全）
 *  2) DOM 兜底（标题、作者、日期、广告角标、统计行文案）
 *  3) 都取不到 → undefined，规则容错
 *
 * 已确认的结构常量：
 *  - 结果列表根 .video-list，卡片 .bili-video-card，BEM 内部类稳定
 *  - 广告三信号：__stats--ad / __info--ad / __info--ad-creative；广告卡无 /video/BV 链接、
 *    无 __info--date、<a> 指向 cm.bilibili.com；广告只对登录态投放，匿名时可能为 0 条
 *  - 翻页是 SPA 路由整块重建（42 个槽位全部换新），所以每次 collect 都重新解析，不做跨页缓存
 *
 * 风控与 fail-open：
 *  - 本文件不发网络请求；若二期接入接口，拿到 v_voucher 或字段整体缺失时必须退回原生结果
 *  - collect() 在「可见卡片过少 / 核心字段整体缺失」时返回 ok:false，content.js 会撤出并恢复官方列表
 */
(function (global) {
  'use strict';
  const B = (global.BiliClean = global.BiliClean || {});
  const doc = global.document;

  const SELECTORS = {
    listRoot: '.video-list',
    card: '.bili-video-card',
    title: '.bili-video-card__info--tit',
    author: '.bili-video-card__info--author',
    date: '.bili-video-card__info--date',
    adBadge: '.bili-video-card__stats--ad',
    adLabel: '.bili-video-card__info--ad',
    adCreative: '.bili-video-card__info--ad-creative',
    // 以下为兜底候选（Vue props 取不到时才用），优先用 title/aria 文案定位
    statsItem: '.bili-video-card__stats--item',
    statsRow: '.bili-video-card__stats',
    duration: '.bili-video-card__stats__duration, .bili-video-card__cover__duration, [class*="duration"]',
    desc: '[class*="--desc"], .bili-video-card__info--desc',
    tags: '[class*="--tag"]'
  };

  const VIDEO_LINK = 'a[href*="/video/BV"]';
  const AD_HOST = 'cm.bilibili.com';
  const DAY = 86400000;
  const MIN_CARDS = 5; // 少于此数视为页面还没渲染好或结构变了
  const MIN_CORE_RATIO = 0.5; // 同时具备 title 与 url 的条目占比低于此值 → fail-open

  /* ---------- 字段解析工具（单位换算集中在这里） ---------- */

  /** 「1.2万」「3.4亿」「1,234」→ number；解析失败 undefined */
  function parseCount(text) {
    if (text === undefined || text === null) return undefined;
    if (typeof text === 'number') return isFinite(text) ? Math.round(text) : undefined;
    const s = String(text).replace(/,/g, '').trim();
    const m = s.match(/([\d.]+)\s*(万|亿|w|W|k|K)?/);
    if (!m) return undefined;
    const n = parseFloat(m[1]);
    if (!isFinite(n)) return undefined;
    const unit = m[2];
    if (unit === '万' || unit === 'w' || unit === 'W') return Math.round(n * 1e4);
    if (unit === '亿') return Math.round(n * 1e8);
    if (unit === 'k' || unit === 'K') return Math.round(n * 1e3);
    return Math.round(n);
  }

  /** 「3天前」「2小时前」「昨天」「2023-05-01」「05-01」→ epoch ms；失败 undefined */
  function parseTimeText(text, now) {
    if (!text) return undefined;
    const base = now || Date.now();
    const s = String(text).replace(/\s+/g, '');
    let m = s.match(/(\d+)\s*(秒|分钟|分|小时|天|周|个月|月|年)前/);
    if (m) {
      const n = parseInt(m[1], 10);
      const unit = m[2];
      const unitMs = { 秒: 1000, 分钟: 60000, 分: 60000, 小时: 3600000, 天: DAY, 周: 7 * DAY, 个月: 30 * DAY, 月: 30 * DAY, 年: 365 * DAY }[unit] || DAY;
      return base - n * unitMs;
    }
    if (s.indexOf('昨天') >= 0) return base - DAY;
    if (s.indexOf('前天') >= 0) return base - 2 * DAY;
    if (s.indexOf('今天') >= 0) return base;
    m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3]).getTime();
    // B 站卡片日期常见「· 11月13日」（当年）
    m = s.match(/(\d{1,2})月(\d{1,2})日/);
    if (m) {
      const nowYear = new Date(base).getFullYear();
      const d = new Date(nowYear, +m[1] - 1, +m[2]);
      // 未来日期视为去年
      if (d.getTime() > base + DAY) d.setFullYear(nowYear - 1);
      return d.getTime();
    }
    m = s.match(/^(\d{1,2})-(\d{1,2})$/);
    if (m) {
      const d = new Date(new Date(base).getFullYear(), +m[1] - 1, +m[2]);
      return d.getTime();
    }
    return undefined;
  }

  /** 「12:34」「1:02:03」→ 秒 */
  function parseDuration(text) {
    if (text === undefined || text === null) return undefined;
    if (typeof text === 'number') return isFinite(text) ? Math.round(text) : undefined;
    const s = String(text).trim();
    const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) {
      const n = parseInt(s, 10);
      return isFinite(n) ? n : undefined;
    }
    if (m[3] !== undefined) return +m[1] * 3600 + +m[2] * 60 + +m[3];
    return +m[1] * 60 + +m[2];
  }

  function detectKind(url) {
    const u = String(url || '');
    if (/\/bangumi\//.test(u)) return 'pgc';
    if (/\/cheese\//.test(u)) return 'course';
    if (/\/live\//.test(u)) return 'live';
    if (/\/space\//.test(u) || /\/up\//.test(u)) return 'user';
    if (/\/video\/BV/i.test(u)) return 'video';
    return 'other';
  }

  function pickBv(url) {
    const m = String(url || '').match(/\/video\/(BV[0-9A-Za-z]+)/);
    return m ? m[1] : null;
  }

  function isVisible(node) {
    if (!node) return false;
    if (node.getClientRects && node.getClientRects().length === 0) return false;
    if (node.className && /(^|\s)(to_hide|to-hide)/.test(String(node.className))) return false;
    return true;
  }

  function firstNum() {
    for (let i = 0; i < arguments.length; i++) {
      const v = arguments[i];
      if (v === undefined || v === null || v === '') continue;
      const n = parseCount(v);
      if (n !== undefined) return n;
    }
    return undefined;
  }

  function pick(obj, keys) {
    if (!obj || typeof obj !== 'object') return undefined;
    for (let i = 0; i < keys.length; i++) {
      const v = obj[keys[i]];
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
  }

  /* ---------- Vue 实例取数 ---------- */

  const VUE_KEYS = ['__vueParentComponent', '__vue__', '__VUE__', '__vueInstance', '_vue'];

  /** 从卡片节点向上找 Vue 组件实例（兼容 Vue 2/3、数组挂载、Ref 包装） */
  function findVueComponent(node) {
    let el = node;
    let depth = 0;
    while (el && el !== doc.body && depth < 8) {
      for (let i = 0; i < VUE_KEYS.length; i++) {
        const raw = el[VUE_KEYS[i]];
        if (!raw) continue;
        const list = Array.isArray(raw) ? raw : [raw];
        for (let j = 0; j < list.length; j++) {
          const c = list[j];
          if (!c || typeof c !== 'object') continue;
          if (c.instance && typeof c.instance === 'object') return c.instance;
          if (c.props || c.setupState || c.ctx || c.data) return c;
        }
      }
      el = el.parentElement;
      depth += 1;
    }
    return null;
  }

  function looksLikeInfo(o) {
    if (!o || typeof o !== 'object') return false;
    return o.title !== undefined && (o.bvid !== undefined || o.play !== undefined || o.author !== undefined || o.duration !== undefined);
  }

  function unwrap(v) {
    if (v && typeof v === 'object' && v.value !== undefined && looksLikeInfo(v.value)) return v.value;
    return v;
  }

  /** 在组件 props / setupState / data / ctx 里找 search 接口的 info 对象 */
  function findInfo(comp) {
    if (!comp) return null;
    const pools = [comp.props, comp.setupState, comp.data, comp.ctx, comp];
    for (let i = 0; i < pools.length; i++) {
      const pool = pools[i];
      if (!pool || typeof pool !== 'object') continue;
      const keys = ['info', 'video', 'videoInfo', 'data', 'item'];
      for (let j = 0; j < keys.length; j++) {
        const cand = unwrap(pool[keys[j]]);
        if (looksLikeInfo(cand)) return cand;
        // 有些组件把条目挂成 props.info 再包一层 { info: ... }
        if (cand && typeof cand === 'object') {
          const inner = unwrap(cand.info);
          if (looksLikeInfo(inner)) return inner;
        }
      }
    }
    return null;
  }

  function readVueInfo(card) {
    try {
      return findInfo(findVueComponent(card));
    } catch (e) {
      return null;
    }
  }

  /* ---------- DOM 兜底 ---------- */

  function domStats(card) {
    const stats = {};
    const row = card.querySelector(SELECTORS.statsRow);
    if (!row) return stats;
    // 优先用带 title / aria-label 的节点，避免把「播放」和「弹幕」的顺序猜错
    const labelled = row.querySelectorAll('[title], [aria-label]');
    for (let i = 0; i < labelled.length; i++) {
      const n = labelled[i];
      const label = String(n.getAttribute('title') || n.getAttribute('aria-label') || '');
      const value = parseCount(n.textContent);
      if (value === undefined) continue;
      if (/播放|观看/.test(label)) stats.play = value;
      else if (/弹幕/.test(label)) stats.danmaku = value;
      else if (/评论/.test(label)) stats.reply = value;
      else if (/点赞/.test(label)) stats.like = value;
    }
    // 兜底：B 站统计行的视觉顺序是「播放 · 弹幕」，仅在无 label 时使用
    if (stats.play === undefined) {
      const items = row.querySelectorAll(SELECTORS.statsItem);
      if (items.length) {
        const play = parseCount(items[0].textContent);
        if (play !== undefined) stats.play = play;
        if (items.length > 1) {
          const dan = parseCount(items[1].textContent);
          if (dan !== undefined) stats.danmaku = dan;
        }
      }
    }
    return stats;
  }

  function domDuration(card) {
    const node = card.querySelector(SELECTORS.duration);
    if (!node) return undefined;
    return parseDuration(node.textContent.trim());
  }

  function domTags(card) {
    const nodes = card.querySelectorAll(SELECTORS.tags);
    const out = [];
    for (let i = 0; i < nodes.length; i++) {
      const t = nodes[i].textContent.replace(/\s+/g, ' ').trim();
      if (t && out.indexOf(t) < 0) out.push(t);
      if (out.length >= 6) break;
    }
    return out.length ? out : undefined;
  }

  function domCover(card) {
    const img = card.querySelector('img');
    if (!img) return undefined;
    const raw = img.getAttribute('data-src') || img.currentSrc || img.src || img.getAttribute('src');
    if (!raw) return undefined;
    return String(raw).indexOf('//') === 0 ? 'https:' + raw : String(raw);
  }

  function domDesc(card) {
    const node = card.querySelector(SELECTORS.desc);
    if (!node) return undefined;
    const t = node.textContent.replace(/\s+/g, ' ').trim();
    return t || undefined;
  }

  /* ---------- 单卡解析 ---------- */

  function cardHasAdSignal(card) {
    return !!(card.querySelector(SELECTORS.adBadge) || card.querySelector(SELECTORS.adLabel) || card.querySelector(SELECTORS.adCreative));
  }

  function cardLinksToAd(card) {
    const links = Array.from(card.querySelectorAll('a[href]'));
    return links.some((a) => String(a.href).indexOf(AD_HOST) >= 0);
  }

  function normalizePubTime(v) {
    if (v === undefined || v === null || v === '') return undefined;
    const n = typeof v === 'number' ? v : parseInt(String(v), 10);
    if (!isFinite(n) || n <= 0) return undefined;
    return n < 1e12 ? n * 1000 : n; // 接口给秒，统一成毫秒
  }

  function normalizeTags(v) {
    if (!v) return undefined;
    if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
    return String(v).split(/[,，、]/).map((x) => x.trim()).filter(Boolean);
  }

  /**
   * 解析一张卡片：Vue info 优先，DOM 兜底。缺字段一律 undefined（规则容错）。
   */
  function parseCard(card, ctx) {
    const info = readVueInfo(card) || {};    const videoLink = card.querySelector(VIDEO_LINK);
    const href = videoLink ? videoLink.href : (info.arcurl || (card.querySelector('a[href]') || {}).href);
    const titleNode = card.querySelector(SELECTORS.title);
    const titleText = (titleNode && titleNode.textContent.replace(/\s+/g, ' ').trim()) || info.title || '';
    const titleHtml = (titleNode && titleNode.innerHTML.trim()) || undefined;
    const authorNode = card.querySelector(SELECTORS.author);
    const dateNode = card.querySelector(SELECTORS.date);

    let url = href || '';
    const bv = pickBv(url) || info.bvid || null;
    if (bv && !/\/video\//.test(url)) url = `https://www.bilibili.com/video/${bv}`;
    const adBadge = cardHasAdSignal(card);
    const badges = adBadge ? ['广告'] : [];
    const stats = {
      play: firstNum(info.play, info.view, info.play_count),
      like: firstNum(info.like, info.like_count),
      coin: firstNum(info.coin, info.coins),
      fav: firstNum(info.favorites, info.fav, info.favorite),
      reply: firstNum(info.review, info.reply, info.comment),
      danmaku: firstNum(info.video_review, info.danmaku)
    };
    const ds = domStats(card);
    Object.keys(stats).forEach((k) => {
      if (stats[k] === undefined && ds[k] !== undefined) stats[k] = ds[k];
    });
    const hasStats = Object.keys(stats).some((k) => stats[k] !== undefined);

    const authorName = (authorNode && authorNode.textContent.trim()) || info.author || (info.owner && info.owner.name) || '';
    const durationSec =
      parseDuration(info.duration) !== undefined ? parseDuration(info.duration) : domDuration(card);

    // C1：付费课程 / 商品卡——/cheese/play/，或无 BV 且互动全 0。
    // 注意：登录态快照里广告卡出现在 3/13/23 位且带日期、带 BV 链接，所以「无日期」「固定第 3 格」都不能当广告判据，只认角标。
    const zeroStats = hasStats && ['play', 'like', 'reply', 'danmaku'].every((k) => !stats[k]);
    const goodsCard = /\/cheese\/play\//.test(url) || (!bv && zeroStats);

    return {
      id: bv || url || `card-${ctx.pageIndex}-${ctx.rankInPage}`,
      el: card,
      url: url || '',
      title: titleText,
      titleHtml,
      cover: domCover(card) || info.pic || info.cover || info.pic_url,
      desc: info.description || info.desc || domDesc(card),
      tags: normalizeTags(info.tag) || normalizeTags(info.tags) || domTags(card),
      author: authorName ? { name: authorName, id: info.mid ? String(info.mid) : undefined } : undefined,
      stats: hasStats ? stats : undefined,
      pubTime: normalizePubTime(info.pubdate || info.pub_time || info.ctime) || parseTimeText(dateNode && dateNode.textContent),
      durationSec,
      badges,
      kind: detectKind(url),
      ctx: {
        pageIndex: ctx.pageIndex,
        rankInPage: ctx.rankInPage,
        // F6：真实广告卡 = 角标节点 + 没有时长节点（登录态快照 3/13/23 位实测）；
        // 不再用「无日期 / 无 BV」这类在真实广告上并不成立的判据
        injected: adBadge && durationSec === undefined,
        adLink: cardLinksToAd(card),
        tracked: /[?&](trackid|caid)=/.test(url),
        hiddenBySite: !!ctx.siteHidden,
        goodsCard,
        source: 'dom'
      }
    };
  }

  /* ---------- 适配器 ---------- */

  function pageIndexFromUrl() {
    try {
      const p = new URL(global.location.href).searchParams.get('page');
      return Math.max(0, (parseInt(p, 10) || 1) - 1);
    } catch (e) {
      return 0;
    }
  }

  function queryFromUrl() {
    try {
      return new URL(global.location.href).searchParams.get('keyword') || '';
    } catch (e) {
      return '';
    }
  }

  /**
   * 采集当前页所有可见卡片。
   * fail-open 条件（任一命中即返回 ok:false，content.js 会撤出插件、恢复官方列表）：
   *  - 找不到 .video-list
   *  - 可见卡片 < 5（页面未渲染完 / 结构变化）
   *  - 同时具备 title 与 url 的条目占比 < 50%（字段整体缺失）
   */
  function collect() {
    const root = doc.querySelector(SELECTORS.listRoot);
    if (!root) return { ok: false, reason: '未找到结果列表容器 .video-list', items: [] };
    const cards = Array.from(root.querySelectorAll(SELECTORS.card));
    const pageIndex = pageIndexFromUrl();
    // 槽位里有一部分 to_hide_* 是宽屏预留（display:none）但仍是真实结果，一起参与排序
    const items = cards
      .map((card, i) => parseCard(card, { pageIndex, rankInPage: i, siteHidden: !isVisible(card) }))
      .filter((it) => it.title);
    if (items.length < MIN_CARDS) {
      return { ok: false, reason: `可用卡片仅 ${items.length} 张（< ${MIN_CARDS}），疑似页面未渲染完或结构变化`, items: [], root };
    }
    const core = items.filter((it) => it.title && it.url).length;
    const ratio = items.length ? core / items.length : 0;
    if (!items.length || ratio < MIN_CORE_RATIO) {
      return {
        ok: false,
        reason: `核心字段缺失：${core}/${items.length} 条同时具备标题与链接（阈值 ${MIN_CORE_RATIO * 100}%）`,
        items,
        root
      };
    }
    return { ok: true, reason: '', items, root, pageIndex };
  }

  /* ---------- MAIN world 桥：Vue props 补全字段 ---------- */

  const REQ_EVENT = 'bc:request-vue';
  const RESP_EVENT = 'bc:vue-info';

  /** 向 MAIN world 要一次当前卡片的 Vue info（JSON 字符串过世界边界，超时即视为没有） */
  function requestVueInfo(timeout) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (items) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        doc.removeEventListener(RESP_EVENT, onData);
        resolve(items || []);
      };
      const onData = (ev) => {
        try {
          const payload = JSON.parse(ev.detail);
          if (payload && Array.isArray(payload.items)) finish(payload.items);
        } catch (e) {
          /* 忽略坏消息 */
        }
      };
      const timer = setTimeout(() => finish([]), timeout || 450);
      doc.addEventListener(RESP_EVENT, onData);
      doc.dispatchEvent(new Event(REQ_EVENT));
    });
  }

  /** 把 Vue info 合并进 DOM 解析出的条目：只补空，不覆盖已经拿到的字段 */
  function mergeVue(items, vueItems) {
    if (!vueItems || !vueItems.length) return items;
    const byBv = new Map();
    vueItems.forEach((v) => {
      if (v && v.bv) byBv.set(v.bv, v);
    });
    items.forEach((it, i) => {
      const v = byBv.get(it.id) || vueItems[i];
      const info = v && v.info;
      if (!info) return;
      it.ctx = it.ctx || {};
      it.ctx.source = 'vue';
      if (!it.desc && info.description) it.desc = String(info.description);
      if (!it.cover) {
        const pic = info.pic || info.cover || info.pic_url;
        if (pic) it.cover = String(pic).indexOf('//') === 0 ? 'https:' + pic : String(pic);
      }
      if ((!it.tags || !it.tags.length) && info.tag) it.tags = normalizeTags(info.tag);
      if ((!it.author || !it.author.name) && info.author) {
        it.author = { name: String(info.author), id: info.mid ? String(info.mid) : undefined };
      }
      if (!it.pubTime) it.pubTime = normalizePubTime(info.pubdate);
      if (it.durationSec === undefined) it.durationSec = parseDuration(info.duration);
      const st = it.stats || {};
      const map = {
        play: info.play,
        like: info.like,
        coin: info.coin,
        fav: info.favorites,
        reply: info.review,
        danmaku: info.video_review
      };
      Object.keys(map).forEach((k) => {
        const n = firstNum(map[k]);
        if (n !== undefined && st[k] === undefined) st[k] = n;
      });
      it.stats = Object.keys(st).length ? st : undefined;
    });
    return items;
  }

  /** 异步采集：先 DOM 解析，再向 MAIN world 要 Vue props 补字段 */
  async function collectAsync() {
    const base = collect();
    if (!base.ok) return base;
    const vueItems = await requestVueInfo(450);
    mergeVue(base.items, vueItems);
    const core = base.items.filter((it) => it.title && it.url).length;
    const ratio = base.items.length ? core / base.items.length : 0;
    if (!base.items.length || ratio < MIN_CORE_RATIO) {
      return { ok: false, reason: `核心字段缺失：${core}/${base.items.length}`, items: base.items, root: base.root, vue: vueItems.length };
    }
    return Object.assign({}, base, { vue: vueItems.length });
  }

  /** 真页自检：返回每类字段的非空计数，供端到端验证脚本核对 */
  function countFields(items) {
    const list = items || [];
    return {
      total: list.length,
      title: list.filter((x) => !!x.title).length,
      url: list.filter((x) => !!x.url).length,
      desc: list.filter((x) => !!x.desc).length,
      cover: list.filter((x) => !!x.cover).length,
      tags: list.filter((x) => x.tags && x.tags.length).length,
      author: list.filter((x) => x.author && x.author.name).length,
      pubTime: list.filter((x) => !!x.pubTime).length,
      duration: list.filter((x) => x.durationSec !== undefined).length,
      stats: list.filter((x) => !!x.stats && x.stats.play !== undefined).length,
      like: list.filter((x) => x.stats && x.stats.like !== undefined).length,
      reply: list.filter((x) => x.stats && x.stats.reply !== undefined).length,
      danmaku: list.filter((x) => x.stats && x.stats.danmaku !== undefined).length,
      fromVue: list.filter((x) => x.ctx && x.ctx.source === 'vue').length,
      ads: list.filter((x) => x.badges && x.badges.indexOf('广告') >= 0).length,
      goodsCard: list.filter((x) => x.ctx && x.ctx.goodsCard).length
    };
  }

  function inspect(items) {
    const res = items ? { ok: true, reason: '', items } : collect();
    const list = res.items || [];
    return { ok: res.ok, reason: res.reason, counts: countFields(list), sample: list.slice(0, 3) };
  }

  function createAdapter() {
    return {
      name: 'bilibili-search-dom+vue',
      isWired: true,
      networkWired: false,
      selectors: SELECTORS,
      query: queryFromUrl,
      pageIndex: pageIndexFromUrl,
      collect,
      collectAsync,
      inspect,
      mergeVue,
      parseCard,
      parseCount,
      parseTimeText,
      parseDuration,
      detectKind
    };
  }

  B.adapter = {
    createAdapter,
    parseCount,
    parseTimeText,
    parseDuration,
    detectKind,
    pickBv,
    isVisible,
    readVueInfo,
    inspect,
    countFields,
    collectAsync,
    mergeVue,
    SELECTORS
  };
})(typeof window !== 'undefined' ? window : globalThis);
