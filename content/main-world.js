/**
 * MAIN world 桥：读取卡片对应的 Vue 实例 props.info（隔离世界看不到页面的 JS 属性，
 * 所以必须在页面上下文里跑，再把结果用 JSON 字符串通过 DOM 事件传回隔离世界）。
 *
 * 只在收到 bc:request-vue 时同步采集一次，不做任何网络请求、不修改页面。
 * 翻页整块重建后由隔离世界重新请求，因此永远不会持有失效的组件引用。
 */
(function () {
  'use strict';
  const REQ = 'bc:request-vue';
  const RESP = 'bc:vue-info';
  const VUE_KEYS = ['__vueParentComponent', '__vue__', '__VUE__', '__vueInstance', '_vue'];

  function visible(el) {
    if (!el) return false;
    if (el.getClientRects && el.getClientRects().length === 0) return false;
    if (el.className && /(^|\s)(to_hide|to-hide)/.test(String(el.className))) return false;
    return true;
  }

  function looksLikeInfo(o) {
    if (!o || typeof o !== 'object') return false;
    return o.title !== undefined && (o.bvid !== undefined || o.play !== undefined || o.author !== undefined || o.duration !== undefined);
  }

  function unwrap(v) {
    if (v && typeof v === 'object' && v.value !== undefined && looksLikeInfo(v.value)) return v.value;
    return v;
  }

  function findInfoOn(comp) {
    const pools = [comp.props, comp.setupState, comp.data, comp.ctx, comp, comp._props, comp.$props, comp.$data];
    for (let i = 0; i < pools.length; i++) {
      const pool = pools[i];
      if (!pool || typeof pool !== 'object') continue;
      const keys = ['info', 'video', 'videoInfo', 'data', 'item'];
      for (let j = 0; j < keys.length; j++) {
        const cand = unwrap(pool[keys[j]]);
        if (looksLikeInfo(cand)) return cand;
        if (cand && typeof cand === 'object') {
          const inner = unwrap(cand.info);
          if (looksLikeInfo(inner)) return inner;
        }
      }
    }
    return null;
  }

  /** 从卡片向上找组件，并沿 parent 链再找几层（info 常挂在卡片组件的父级） */
  function readInfo(card) {
    let el = card;
    let depth = 0;
    while (el && el !== document.body && depth < 8) {
      for (let i = 0; i < VUE_KEYS.length; i++) {
        const raw = el[VUE_KEYS[i]];
        if (!raw) continue;
        const list = Array.isArray(raw) ? raw : [raw];
        for (let j = 0; j < list.length; j++) {
          let comp = list[j];
          if (!comp || typeof comp !== 'object') continue;
          if (comp.instance && typeof comp.instance === 'object') comp = comp.instance;
          for (let up = 0; comp && up < 5; up++) {
            const info = findInfoOn(comp);
            if (info) return info;
            comp = comp.parent || comp.$parent || null;
          }
        }
      }
      el = el.parentElement;
      depth += 1;
    }
    return null;
  }

  function num(v) {
    if (v === undefined || v === null || v === '') return undefined;
    return v;
  }

  /**
   * 登录态页面的 HTML 里会内联 window.__pinia（SSR 序列化的搜索数据），
   * 里面有 play / like / review / video_review / favorites / description / tag / pubdate。
   * 这里在页面上下文里遍历一次，按 bvid 建索引；组件 props 缺字段时用它补。
   */
  function collectPinia() {
    const map = new Map();
    const seen = new Set();
    let nodes = 0;
    const roots = [];
    ['__pinia', '__INITIAL_STATE__', '__piniaState'].forEach(function (k) {
      try {
        if (window[k]) roots.push(window[k]);
      } catch (e) {}
    });
    function walk(v, depth) {
      if (!v || typeof v !== 'object' || depth > 8 || nodes > 20000) return;
      if (seen.has(v)) return;
      seen.add(v);
      nodes += 1;
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) walk(v[i], depth + 1);
        return;
      }
      if (typeof v.bvid === 'string' && /^BV/.test(v.bvid) && (v.play !== undefined || v.duration !== undefined || v.title !== undefined)) {
        map.set(v.bvid, v);
      }
      let keys;
      try {
        keys = Object.keys(v);
      } catch (e) {
        return;
      }
      for (let i = 0; i < keys.length && i < 60; i++) {
        const k = keys[i];
        if (k === '__v_skip' || k.charAt(0) === '_') continue;
        let child;
        try {
          child = v[k];
        } catch (e) {
          continue;
        }
        if (child && typeof child === 'object') walk(child, depth + 1);
      }
    }
    roots.forEach(function (r) {
      walk(r, 0);
    });
    return map;
  }

  function extract(card, idx, piniaMap) {
    const compInfo = readInfo(card);
    const link = card.querySelector('a[href*="/video/BV"]');
    const bv = (link && (link.href.match(/\/video\/(BV[0-9A-Za-z]+)/) || [])[1]) || (compInfo && compInfo.bvid) || null;
    const piniaInfo = bv && piniaMap ? piniaMap.get(bv) : null;
    const info = compInfo || piniaInfo;
    if (!info) return { idx, bv, info: null, from: '' };
    const merged = function (k, alt) {
      let v = info[k];
      if ((v === undefined || v === null || v === '') && piniaInfo && piniaInfo !== info) v = piniaInfo[k];
      if ((v === undefined || v === null || v === '') && alt) v = alt;
      return num(v);
    };
    return {
      idx,
      bv,
      from: compInfo ? 'props' : 'pinia',
      info: {
        title: merged('title'),
        description: merged('description', info.desc),
        author: merged('author', info.owner && info.owner.name),
        mid: merged('mid', info.owner && info.owner.mid),
        play: merged('play', info.stat && info.stat.view),
        like: merged('like', info.stat && info.stat.like),
        coin: merged('coin'),
        favorites: merged('favorites', info.fav),
        review: merged('review', info.comment),
        video_review: merged('video_review', info.danmaku),
        pubdate: merged('pubdate', info.pub_time || info.ctime),
        duration: merged('duration'),
        pic: (function () {
          const raw = info.pic || info.cover || (piniaInfo && (piniaInfo.pic || piniaInfo.cover)) || '';
          return raw ? String(raw) : undefined;
        })(),
        tag: merged('tag', info.tags),
        bvid: merged('bvid')
      }
    };
  }

  function collectAll() {
    const root = document.querySelector('.video-list');
    if (!root) return [];
    const cards = Array.prototype.slice.call(root.querySelectorAll('.bili-video-card')).filter(visible);
    const piniaMap = collectPinia();
    const out = [];
    cards.forEach(function (card, i) {
      try {
        out.push(extract(card, i, piniaMap));
      } catch (e) {
        out.push({ idx: i, bv: null, info: null, from: '' });
      }
    });
    return out;
  }

  document.addEventListener(REQ, function () {
    let payload;
    try {
      payload = JSON.stringify({ ts: Date.now(), items: collectAll() });
    } catch (e) {
      payload = JSON.stringify({ ts: Date.now(), items: [], error: String(e && e.message) });
    }
    document.dispatchEvent(new CustomEvent(RESP, { detail: payload }));
  });
})();
