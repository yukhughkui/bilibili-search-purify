/**
 * 原生卡就地改造视图（主路径）。
 *
 * 原则：不重建卡片、不搬动节点，只做三件事——
 *   1. 广告 / 被过滤项 display:none，可在「已隐藏 N 条」里单条恢复；
 *   2. 保留的卡片用 flex/grid 的 order 排成我们的顺序；
 *   3. 在原卡片上挂一个轻量角标，点开才是排序理由。
 *
 * 封面、时长、UP 主、播放量、hover 预览、点击跳转全部是 B 站原生的，插件不碰。
 * 结构失配（找不到卡片元素 / 布局无法 order）时由 content.js 降级到 render.js 的自建列表。
 */
(function (global) {
  'use strict';
  const B = global.BiliClean;
  if (!B) return;
  const doc = global.document;

  const BADGE_SELECTOR = '.bc-native-badge, .bc-native-explain';
  const RULE_LABEL = {
    R0: '手动隐藏',
    R1: '广告角标',
    R2: '无关注水',
    R3: '零字面相关',
    R4: '重复搬运',
    R5: '超短切片',
    R6: '作者多样性',
    R8: 'SEO 矩阵'
  };

  function fmtCount(n) {
    if (n === undefined || n === null || !isFinite(n)) return '';
    if (n >= 1e8) return (n / 1e8).toFixed(1).replace(/\.0$/, '') + '亿';
    if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
    return String(n);
  }

  function fmtDuration(sec) {
    if (sec === undefined || sec === null || !isFinite(sec)) return '';
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m >= 60) {
      const h = Math.floor(m / 60);
      return `${h}:${String(m % 60).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    }
    return `${m}:${String(r).padStart(2, '0')}`;
  }

  function badgeInfo(ex) {
    const down =
      ex.penalties.reduce((s, p) => s + (p.points || 0), 0) +
      ex.filters.reduce((s, f) => s + (f.points || 0), 0);
    let text = `相关 ${ex.dispScore}`;
    let cls = '';
    if (ex.mustKeep) {
      text += ' · 补回';
      cls = 'is-muted';
    } else if (ex.bonuses.some((b) => b.code === 'phrase')) {
      text += ' · 短语';
      cls = 'is-phrase';
    } else if (down <= -1) {
      text += ' · 降权';
      cls = 'is-warn';
    }
    return { text, cls };
  }

  function makeBar(state, api, opts) {
    const bar = doc.createElement('div');
    bar.className = 'bc-native-bar';
    bar.dataset.bcNativeBar = '1';
    const dot = doc.createElement('span');
    dot.className = 'bc-dot';
    bar.appendChild(dot);
    const text = doc.createElement('span');
    text.className = 'bc-native-text';
    bar.appendChild(text);
    const hiddenBtn = doc.createElement('button');
    hiddenBtn.type = 'button';
    hiddenBtn.className = 'bc-link bc-native-hidden-toggle';
    bar.appendChild(hiddenBtn);
    const spacer = doc.createElement('span');
    spacer.className = 'bc-native-spacer';
    bar.appendChild(spacer);
    const settings = doc.createElement('button');
    settings.type = 'button';
    settings.className = 'bc-link';
    settings.textContent = '设置';
    settings.addEventListener('click', () => opts.onOpenSettings && opts.onOpenSettings());
    bar.appendChild(settings);
    const toggle = doc.createElement('button');
    toggle.type = 'button';
    toggle.className = 'bc-link';
    bar.appendChild(toggle);

    text.textContent = state.mode === 'official'
      ? '已恢复 B 站官方顺序 · 本次搜索不再重排'
      : `已按相关性重排 ${state.visibleCount} 条`;
    if (state.mode === 'official') {
      hiddenBtn.hidden = true;
      toggle.textContent = '重新净化';
      toggle.addEventListener('click', () => api.setMode('ranked'));
    } else {
      hiddenBtn.hidden = false;
      hiddenBtn.textContent = `隐藏 ${state.hiddenCount} 条 ${state.hiddenOpen ? '▴' : '▾'}`;
      hiddenBtn.addEventListener('click', () => {
        state.hiddenOpen = !state.hiddenOpen;
        api.renderBar();
        api.renderDrawer();
      });
      toggle.textContent = '↩ 恢复官方顺序';
      toggle.addEventListener('click', () => api.setMode('official'));
    }
    return bar;
  }

  function renderExplain(rec, api, opts) {
    const ex = rec.ex;
    const panel = doc.createElement('div');
    panel.className = 'bc-native-explain';
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', '排序理由');

    const head = doc.createElement('div');
    head.className = 'bc-native-explain-head';
    const title = doc.createElement('span');
    title.textContent = '为什么排在这里';
    head.appendChild(title);
    const rank = doc.createElement('span');
    rank.className = 'bc-native-explain-rank';
    rank.textContent = `原 #${ex.rankBefore || '-'} → 现 #${ex.rankAfter || '隐藏'}`;
    head.appendChild(rank);
    const close = doc.createElement('button');
    close.type = 'button';
    close.className = 'bc-native-close';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭');
    close.addEventListener('click', () => api.closeExplain(rec.it.id));
    head.appendChild(close);
    panel.appendChild(head);

    if (ex.recon) {
      const recon = doc.createElement('div');
      recon.className = 'bc-native-recon';
      recon.textContent = ex.recon;
      panel.appendChild(recon);
    }

    const list = doc.createElement('ul');
    list.className = 'bc-native-hits';
    ex.hits.slice(0, 4).forEach((h) => {
      const li = doc.createElement('li');
      const name = h.type === 'synonym' ? `${h.term} ← ${h.source}` : h.term;
      li.textContent = `${name} · ${h.field} +${h.points.toFixed(1)}`;
      list.appendChild(li);
    });
    ex.bonuses.slice(0, 2).forEach((b) => {
      const li = doc.createElement('li');
      li.className = 'is-pos';
      li.textContent = `${b.label} +${Number(b.points).toFixed(1)}`;
      list.appendChild(li);
    });
    ex.penalties.forEach((p) => {
      const li = doc.createElement('li');
      li.className = 'is-neg';
      li.textContent = `${p.label} ${Number(p.points).toFixed(1)}`;
      list.appendChild(li);
    });
    ex.filters.forEach((f) => {
      const li = doc.createElement('li');
      li.className = 'is-neg';
      li.textContent = `${f.rule} · ${f.detail}`;
      list.appendChild(li);
    });
    if (!list.children.length) {
      const li = doc.createElement('li');
      li.textContent = '没有任何字面命中';
      list.appendChild(li);
    }
    panel.appendChild(list);

    const foot = doc.createElement('div');
    foot.className = 'bc-native-explain-foot';
    const mark = doc.createElement('button');
    mark.type = 'button';
    mark.className = 'bc-link';
    mark.textContent = '这条其实不相关';
    mark.addEventListener('click', () => opts.onMarkIrrelevant && opts.onMarkIrrelevant(rec.it.id));
    foot.appendChild(mark);
    panel.appendChild(foot);
    return panel;
  }

  function createView(opts) {
    const state = {
      root: opts.root,
      query: '',
      items: [],
      result: null,
      cfg: null,
      mode: 'ranked',
      restored: new Set(),
      expanded: new Set(),
      hiddenOpen: false,
      hiddenCount: 0,
      visibleCount: 0
    };
    const api = {
      state,
      update,
      setMode,
      destroy,
      renderBar,
      renderDrawer,
      closeExplain,
      getHiddenIds,
      getStatus
    };
    let bar = null;
    let drawer = null;
    let rootStyle = null;
    let mounted = false;

    function rememberRoot() {
      if (rootStyle) return;
      const root = state.root;
      rootStyle = {
        display: root.style.display,
        gridTemplateColumns: root.style.gridTemplateColumns,
        gap: root.style.gap
      };
    }

    function restoreRoot() {
      if (!rootStyle || !state.root) return;
      const root = state.root;
      root.style.display = rootStyle.display;
      root.style.gridTemplateColumns = rootStyle.gridTemplateColumns;
      root.style.gap = rootStyle.gap;
      delete root.dataset.bcNative;
    }

    /** 保证 order 生效；原生若不是 flex/grid，则补一个和 B 站接近的网格 */
    function ensureOrderable() {
      const root = state.root;
      rememberRoot();
      const cs = global.getComputedStyle ? global.getComputedStyle(root) : null;
      const display = cs ? cs.display : '';
      if (display !== 'grid' && display !== 'flex' && display !== 'inline-grid' && display !== 'inline-flex') {
        root.style.display = 'grid';
        root.style.gridTemplateColumns = 'repeat(auto-fill, minmax(210px, 1fr))';
        if (!root.style.gap) root.style.gap = '20px 16px';
      }
      root.dataset.bcNative = '1';
    }

    function removeOurNodes(card) {
      const nodes = card.querySelectorAll(BADGE_SELECTOR);
      for (let i = nodes.length - 1; i >= 0; i--) nodes[i].parentNode.removeChild(nodes[i]);
    }

    function rememberDisplay(card) {
      if (card.dataset.bcPrevDisplay !== undefined) return;
      card.dataset.bcPrevDisplay = card.style.getPropertyValue('display') || '';
      card.dataset.bcPrevDisplayPriority = card.style.getPropertyPriority('display') || '';
    }

    function restoreDisplay(card) {
      if (card.dataset.bcPrevDisplay === undefined) return;
      const value = card.dataset.bcPrevDisplay;
      const priority = card.dataset.bcPrevDisplayPriority || '';
      if (value) card.style.setProperty('display', value, priority);
      else card.style.removeProperty('display');
      delete card.dataset.bcPrevDisplay;
      delete card.dataset.bcPrevDisplayPriority;
    }

    function showCard(card, order) {
      rememberDisplay(card);
      card.style.removeProperty('display');
      card.classList.remove('bc-native-hidden');
      card.style.order = String(order);
      card.dataset.bcNativeOrder = String(order);
    }

    function hideCard(card) {
      rememberDisplay(card);
      card.style.setProperty('display', 'none', 'important');
      card.classList.add('bc-native-hidden');
      card.dataset.bcNativeHidden = '1';
    }

    function cleanupCard(card) {
      removeOurNodes(card);
      card.classList.remove('bc-native-hidden', 'bc-native-restored');
      restoreDisplay(card);
      card.style.removeProperty('order');
      delete card.dataset.bcNativeOrder;
      delete card.dataset.bcNativeHidden;
      delete card.dataset.bcBadge;
    }

    function recordFor(id) {
      if (!state.result) return null;
      return state.result.records.find((r) => r.it.id === id) || null;
    }

    function displayList() {
      if (!state.result) return [];
      const list = state.result.order.slice();
      const extra = state.result.records.filter(
        (r) => !r.ex.kept && state.restored.has(r.it.id) && list.indexOf(r.it) < 0
      );
      extra
        .sort((a, b) => a.ex.rankBefore - b.ex.rankBefore)
        .forEach((rec) => {
          const idx = list.findIndex((it) => {
            const r = recordFor(it.id);
            return r && r.ex.rankBefore > rec.ex.rankBefore;
          });
          if (idx < 0) list.push(rec.it);
          else list.splice(idx, 0, rec.it);
        });
      return list;
    }

    function attachBadge(card, rec) {
      const cfg = state.cfg || {};
      if (cfg.ui && cfg.ui.showCapsule === false) return;
      const ex = rec.ex;
      const info = badgeInfo(ex);
      const badge = doc.createElement('button');
      badge.type = 'button';
      badge.className = 'bc-native-badge ' + info.cls;
      badge.textContent = info.text;
      badge.title = ex.recon || '查看排序理由';
      badge.dataset.bcBadge = rec.it.id;
      badge.setAttribute('aria-expanded', state.expanded.has(rec.it.id) ? 'true' : 'false');
      badge.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (state.expanded.has(rec.it.id)) state.expanded.delete(rec.it.id);
        else state.expanded.add(rec.it.id);
        apply();
      });
      if (global.getComputedStyle && global.getComputedStyle(card).position === 'static') {
        card.style.position = 'relative';
      }
      card.appendChild(badge);
      if (state.expanded.has(rec.it.id)) card.appendChild(renderExplain(rec, api, opts));
    }

    function apply() {
      if (!state.result || !state.root) return;
      const items = state.items.filter((it) => it.el && it.el.isConnected);
      if (!items.length) return;
      ensureOrderable();
      mounted = true;

      if (state.mode === 'official') {
        state.root.querySelectorAll('.bili-video-card').forEach(cleanupCard);
        restoreRoot();
        renderBar();
        renderDrawer();
        return;
      }

      const display = displayList();
      const displayIds = new Set(display.map((it) => it.id));
      const known = new Set();
      let visibleOnScreen = 0;
      items.forEach((it) => {
        const card = it.el;
        known.add(card);
        cleanupCard(card);
        // B 站自己隐藏的宽屏预留槽位保持原样，不强行展示
        if (it.ctx && it.ctx.hiddenBySite) return;
        if (displayIds.has(it.id)) {
          const order = display.findIndex((x) => x.id === it.id);
          showCard(card, order);
          if (state.restored.has(it.id)) card.classList.add('bc-native-restored');
          const rec = recordFor(it.id);
          if (rec) {
            card.dataset.biliOrigRank = String(rec.ex.rankBefore || '');
            card.dataset.bcRankAfter = String(rec.ex.rankAfter || '');
            card.dataset.bcScore = rec.ex.score.toFixed(2);
            attachBadge(card, rec);
          }
          if (global.getComputedStyle && global.getComputedStyle(card).display !== 'none') visibleOnScreen += 1;
        } else {
          hideCard(card);
        }
      });
      // 不在采集结果里的卡片（广告位骨架、推荐位）统一压到末尾
      state.root.querySelectorAll('.bili-video-card').forEach((card) => {
        if (known.has(card)) return;
        card.style.order = '9999';
      });

      state.hiddenCount = state.result.records.filter((r) => !r.ex.kept && !state.restored.has(r.it.id)).length;
      state.visibleCount = visibleOnScreen;
      renderBar();
      renderDrawer();
    }

    function renderBar() {
      if (!state.root || !state.root.parentNode) return;
      if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
      bar = makeBar(state, api, opts);
      state.root.parentNode.insertBefore(bar, state.root);
    }

    function renderDrawer() {
      if (drawer && drawer.parentNode) drawer.parentNode.removeChild(drawer);
      drawer = null;
      if (!state.hiddenOpen || !state.result || state.mode === 'official') return;
      const wrap = doc.createElement('div');
      wrap.className = 'bc-native-hidden-list';
      state.result.records
        .filter((r) => !r.ex.kept && !state.restored.has(r.it.id))
        .forEach((rec) => {
          const row = doc.createElement('div');
          row.className = 'bc-native-hidden-row';
          const main = doc.createElement('div');
          main.className = 'bc-native-hidden-main';
          const t = doc.createElement('span');
          t.className = 'bc-native-hidden-title';
          t.textContent = rec.it.title;
          main.appendChild(t);
          const hide = rec.ex.filters.find((f) => f.hide);
          const reason = doc.createElement('span');
          reason.className = 'bc-native-hidden-reason';
          reason.textContent = hide ? `${RULE_LABEL[hide.rule] || hide.rule}：${hide.detail || ''}` : '已过滤';
          main.appendChild(reason);
          row.appendChild(main);
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'bc-link';
          btn.textContent = '恢复';
          btn.addEventListener('click', () => {
            state.restored.add(rec.it.id);
            apply();
            if (opts.onVisibilityChange) opts.onVisibilityChange();
          });
          row.appendChild(btn);
          wrap.appendChild(row);
        });
      if (!wrap.children.length) {
        const empty = doc.createElement('div');
        empty.className = 'bc-native-hidden-row';
        empty.textContent = '没有被隐藏的结果';
        wrap.appendChild(empty);
      }
      (bar || state.root).parentNode.insertBefore(wrap, state.root);
      drawer = wrap;
      // 恢复后数量变化，横幅里的数字跟着更新
      if (bar) {
        const toggle = bar.querySelector('.bc-native-hidden-toggle');
        if (toggle) toggle.textContent = `隐藏 ${state.hiddenCount} 条 ▴`;
      }
    }

    function closeExplain(id) {
      state.expanded.delete(id);
      apply();
    }

    function setMode(mode) {
      state.mode = mode === 'official' ? 'official' : 'ranked';
      state.hiddenOpen = false;
      apply();
      if (opts.onModeChange) opts.onModeChange(state.mode);
    }

    function update(payload) {
      if (payload.root && payload.root !== state.root) {
        destroy();
        state.root = payload.root;
        rootStyle = null;
      }
      state.query = payload.query || '';
      state.items = payload.items || [];
      state.result = payload.result;
      state.cfg = payload.cfg || state.cfg;
      state.expanded = new Set([...state.expanded].filter((id) => recordFor(id)));
      state.restored = new Set([...state.restored].filter((id) => recordFor(id)));
      apply();
    }

    function getHiddenIds() {
      if (!state.result) return [];
      return state.result.records
        .filter((r) => !r.ex.kept && !state.restored.has(r.it.id))
        .map((r) => r.it.id);
    }

    function getStatus() {
      return {
        mode: state.mode,
        rendered: state.mode === 'ranked' ? 'native' : 'official',
        visible: state.result ? state.result.visibleCount : 0,
        hidden: state.hiddenCount
      };
    }

    function destroy() {
      if (state.root) {
        state.root.querySelectorAll('.bili-video-card').forEach(cleanupCard);
        restoreRoot();
      }
      if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
      if (drawer && drawer.parentNode) drawer.parentNode.removeChild(drawer);
      bar = null;
      drawer = null;
      mounted = false;
    }

    return api;
  }

  /** MutationObserver 里同步调用：新卡片一出现就先压掉已知广告 / 已知隐藏项，避免闪回 */
  function prehide(root, hiddenIds) {
    if (!root) return;
    const ids = hiddenIds instanceof Set ? hiddenIds : new Set(hiddenIds || []);
    const cards = root.querySelectorAll('.bili-video-card');
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (card.style.display === 'none') continue;
      if (card.querySelector('.bili-video-card__stats--ad, .bili-video-card__info--ad, .bili-video-card__info--ad-tag')) {
        card.style.setProperty('display', 'none', 'important');
        continue;
      }
      const a = card.querySelector('a[href*="/video/BV"]');
      if (!a) continue;
      const m = String(a.href).match(/\/video\/(BV[0-9A-Za-z]+)/);
      if (m && ids.has(m[1])) card.style.setProperty('display', 'none', 'important');
    }
  }

  B.native = { createView, prehide, fmtCount, fmtDuration };
})(typeof window !== 'undefined' ? window : globalThis);
