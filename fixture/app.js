/**
 * 夹具验证页的宿主逻辑：与 content script 的职责一致（选数据 → 排序 → 渲染 → 持久化设置）。
 * 唯一区别是数据来自 fixture-data.js，而不是 B 站 DOM。
 */
(function () {
  'use strict';
  const B = window.BiliClean;
  const D = B.dictionary;
  const $ = (s) => document.querySelector(s);
  let cfg = null;
  let query = '';
  let view = null;
  let nativeView = null;

  function fmtCount(n) {
    if (n === undefined || n === null || !isFinite(n)) return '';
    if (n >= 1e8) return (n / 1e8).toFixed(1).replace(/\.0$/, '') + '亿';
    if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
    return String(n);
  }

  function fmtDuration(sec) {
    if (!sec || !isFinite(sec)) return '';
    const s = Math.round(sec);
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
  }

  /** 夹具没有真实封面，用首字 + 渐变的 SVG 占位，验证自建列表的封面位与 16:9 规格 */
  function svgCover(title) {
    const colors = [
      ['#7ec8e3', '#3d7ea6'],
      ['#f5a3ba', '#c9557a'],
      ['#a8d8a0', '#4f8a58'],
      ['#f0c987', '#b6803c'],
      ['#b3a6e0', '#6b5aa6']
    ];
    let hash = 0;
    for (let i = 0; i < title.length; i++) hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
    const c = colors[hash % colors.length];
    const ch = (title.match(/[A-Za-z0-9\u4e00-\u9fa5]/) || ['·'])[0];
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="${c[0]}"/><stop offset="1" stop-color="${c[1]}"/>` +
      `</linearGradient></defs><rect width="320" height="180" fill="url(#g)"/>` +
      `<text x="18" y="148" font-size="72" fill="rgba(255,255,255,.88)" font-family="sans-serif">${ch}</text></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function withCovers(items) {
    items.forEach((it) => {
      if (!it.cover) it.cover = svgCover(it.title || '');
    });
    return items;
  }

  /** 模拟 B 站原生卡片：只由“页面”提供内容，插件负责隐藏 / 排序 / 角标 */
  function renderNative(items, result) {
    const host = $('#bc-native-list');
    host.innerHTML = '';
    items.forEach((it) => {
      const card = document.createElement('article');
      card.className = 'bili-video-card fx-native-card';
      card.dataset.id = it.id;
      const link = document.createElement('a');
      link.className = 'fx-native-cover-link';
      link.href = it.url || '#';
      link.target = '_blank';
      link.rel = 'noreferrer noopener';
      const img = document.createElement('img');
      img.src = it.cover;
      img.alt = '';
      img.loading = 'lazy';
      link.appendChild(img);
      card.appendChild(link);
      const dur = document.createElement('span');
      dur.className = 'fx-native-duration';
      dur.textContent = fmtDuration(it.durationSec);
      card.appendChild(dur);
      const title = document.createElement('div');
      title.className = 'fx-native-title';
      title.textContent = it.title;
      card.appendChild(title);
      const meta = document.createElement('div');
      meta.className = 'fx-native-meta';
      meta.textContent = [
        it.author && it.author.name,
        it.stats && it.stats.play !== undefined ? `播放 ${fmtCount(it.stats.play)}` : '',
        it.stats && it.stats.danmaku !== undefined ? `弹幕 ${fmtCount(it.stats.danmaku)}` : ''
      ].filter(Boolean).join(' · ');
      card.appendChild(meta);
      if (it.badges && it.badges.indexOf('广告') >= 0) {
        const ad = document.createElement('span');
        ad.className = 'fx-native-ad';
        ad.textContent = '广告';
        card.appendChild(ad);
      }
      it.el = card;
      host.appendChild(card);
    });

    if (nativeView) nativeView.destroy();
    nativeView = B.native.createView({
      root: host,
      onMarkIrrelevant: async (id) => {
        cfg = await B.settings.addToBlacklist(id);
        run(false);
      }
    });
    nativeView.update({ query, items, result, cfg });
  }

  const TOGGLES = [
    { label: 'R1 广告', path: 'rules.ad.enabled' },
    { label: 'R3 零相关', path: 'rules.irrelevant.enabled' },
    { label: 'R4 重复折叠', path: 'rules.duplicate.enabled' },
    { label: 'R5 超短切片', path: 'rules.shortClip.enabled' },
    { label: 'R6 作者多样性', path: 'rules.diversity.enabled' },
    { label: '时效衰减', path: 'recency.enabled' },
    { label: '同义扩展', path: 'synonym.enabled' },
    { label: '显示胶囊', path: 'ui.showCapsule' }
  ];

  const PRESETS = [
    ['strict', '严格'],
    ['balanced', '平衡'],
    ['lenient', '宽松']
  ];

  function patchPath(path, value) {
    const parts = path.split('.');
    const out = {};
    let cur = out;
    parts.slice(0, -1).forEach((p) => {
      cur[p] = {};
      cur = cur[p];
    });
    cur[parts[parts.length - 1]] = value;
    return out;
  }

  function buildControls() {
    const qSel = $('#query');
    qSel.innerHTML = '';
    Object.keys(window.FIXTURES).forEach((q) => {
      const opt = document.createElement('option');
      opt.value = q;
      opt.textContent = `${q}（${window.FIXTURES[q].length} 条）`;
      qSel.appendChild(opt);
    });
    qSel.value = query;
    qSel.addEventListener('change', () => {
      query = qSel.value;
      history.replaceState(null, '', '#' + encodeURIComponent(query));
      renderOfficial();
      run(true);
    });

    const pg = $('#presetGroup');
    pg.innerHTML = '';
    PRESETS.forEach(([value, text]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.dataset.value = value;
      b.addEventListener('click', async () => {
        cfg = await B.settings.applyPreset(value);
        paint();
        run(false);
      });
      pg.appendChild(b);
    });

    $('#sortPref').addEventListener('change', async (e) => {
      cfg = await B.settings.patch({ sortPreference: e.target.value });
      paint();
      run(false);
    });

    const box = $('#toggles');
    box.innerHTML = '';
    TOGGLES.forEach((t) => {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.path = t.path;
      input.addEventListener('change', async () => {
        cfg = await B.settings.patch(patchPath(t.path, input.checked));
        paint();
        run(false);
      });
      label.appendChild(input);
      label.appendChild(document.createTextNode(t.label));
      box.appendChild(label);
    });

    $('#rerun').addEventListener('click', () => run(true));
    $('#reset').addEventListener('click', async () => {
      cfg = await B.settings.reset();
      paint();
      run(true);
    });
  }

  function paint() {
    document.querySelectorAll('#presetGroup button').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.value === cfg.preset);
    });
    document.querySelectorAll('#toggles input').forEach((input) => {
      input.checked = !!B.config.getPath(cfg, input.dataset.path, false);
    });
    $('#sortPref').value = cfg.sortPreference || 'relevance';
  }

  function renderOfficial() {
    const host = $('#official');
    host.innerHTML = '';
    (window.FIXTURES[query] || []).forEach((it, i) => {
      const row = document.createElement('div');
      row.className = 'fx-row';
      const rank = document.createElement('span');
      rank.className = 'fx-rank';
      rank.textContent = String(i + 1);
      row.appendChild(rank);
      const mid = document.createElement('div');
      mid.className = 'fx-row-title';
      mid.appendChild(document.createTextNode(it.title));
      if (it.badges && it.badges.length) {
        it.badges.forEach((b) => {
          const tag = document.createElement('span');
          tag.className = 'fx-ad';
          tag.textContent = b;
          mid.appendChild(tag);
        });
      }
      const meta = document.createElement('div');
      meta.className = 'fx-row-meta';
      meta.textContent = [it.author && it.author.name, it.stats && it.stats.play !== undefined ? `播放 ${it.stats.play}` : '无互动数据', it.durationSec ? `${it.durationSec}s` : ''].filter(Boolean).join(' · ');
      mid.appendChild(meta);
      row.appendChild(mid);
      host.appendChild(row);
    });
  }

  function renderDebug(result) {
    const qm = result.query;
    const els = [
      `意图 <b>${qm.intent}</b>`,
      `N <b>${result.totalCount}</b>`,
      `可见 <b>${result.visibleCount}</b>`,
      `过滤 广告 ${result.filteredCount.ad} / 无关 ${result.filteredCount.irrelevant} / 注水 ${result.filteredCount.junk} / 重复 ${result.filteredCount.duplicate} / 切片 ${result.filteredCount.clip}`,
      `兜底补回 <b>${result.records.filter((r) => r.ex.mustKeep).length}</b>`
    ];
    // 扰动率：可见条目里新序与原序不同的比例
    const visible = result.records.filter((r) => r.ex.kept);
    const moved = visible.filter((r) => r.ex.rankAfter !== r.ex.rankBefore).length;
    const disturb = visible.length ? Math.round((moved / visible.length) * 100) : 0;
    els.push(`扰动率 <b>${disturb}%</b>`);

    const termChips = qm.terms
      .map((t) => `<span class="fx-term">${t.text}<span>${t.type} · ${t.weight.toFixed(2)}</span></span>`)
      .join('');
    $('#debug').innerHTML =
      `<div>${els.join(' · ')}</div>` +
      `<div class="fx-terms">${termChips}</div>` +
      `<div class="fx-terms">同义扩展：${qm.synonyms.length ? qm.synonyms.map((s) => `「${s.text}」←「${s.source}」`).join('、') : '未触发'}　高亮反推：${qm.confirmed.length ? qm.confirmed.join('、') : '无'}</div>`;
  }

  function run(resetState) {
    const items = withCovers(window.FIXTURES[query] || []);
    const result = B.ranker.rank(items, query, cfg);
    renderNative(items, result);
    if (!view) {
      view = B.render.createView({
        root: $('#bc-mount-host'),
        onMarkIrrelevant: async (id) => {
          cfg = await B.settings.addToBlacklist(id);
          run(false);
        },
        onSetPreset: async (name) => {
          cfg = await B.settings.applyPreset(name);
          paint();
          run(false);
        }
      });
    }
    view.update({ query, items, result, cfg, resetState: !!resetState });
    renderDebug(result);
  }

  (async function init() {
    query = decodeURIComponent((location.hash || '').replace(/^#/, '')) || Object.keys(window.FIXTURES)[0];
    if (!window.FIXTURES[query]) query = Object.keys(window.FIXTURES)[0];
    if (B.loadQueryExpand) await B.loadQueryExpand();
    cfg = await B.settings.load();
    buildControls();
    paint();
    renderOfficial();
    run(true);

    B.settings.subscribe((next, meta) => {
      cfg = next;
      paint();
      if (meta && meta.source === 'external') run(false);
    });

    // 供自动化 / 手工排查使用
    window.__bcFixture = {
      run,
      rank: (q, items) => B.ranker.rank(items || window.FIXTURES[q || query], q || query, cfg),
      getCFG: () => cfg
    };
  })();
})();
