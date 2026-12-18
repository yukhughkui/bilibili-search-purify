/**
 * 结果列表渲染（本轮为自建列表，方便夹具与真页共用同一套 UI）。
 * 不读设置、不存设置：所有动作通过回调交给宿主（content script / 夹具页）。
 * 观感对齐 research/搜索结果页界面与交互方案.md：L0 横幅 / L1 胶囊 / L2 解释面板。
 */
(function (global) {
  'use strict';
  const B = (global.BiliClean = global.BiliClean || {});
  const doc = global.document;

  const FIELD_LABEL = { title: '标题', tags: '标签', desc: '简介', author: 'UP 主' };
  const REASON_SHORT = { R0: '手动隐藏', R1: '广告角标', R2: '无关注水', R3: '零字面相关', R4: '重复搬运', R5: '超短切片', R8: 'SEO 矩阵' };

  function el(tag, cls, text) {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtCount(n) {
    if (n === undefined || n === null || !isFinite(n)) return '';
    if (n >= 1e8) return `${(n / 1e8).toFixed(1)}亿`;
    if (n >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
    return String(n);
  }

  function fmtDuration(sec) {
    if (sec === undefined || sec === null || !isFinite(sec)) return '';
    const s = Math.max(0, Math.round(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    const pad = (x) => (x < 10 ? `0${x}` : String(x));
    return h ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
  }

  function fmtDate(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    if (isNaN(d.getTime())) return '';
    const pad = (x) => (x < 10 ? `0${x}` : String(x));
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function safeTitleHtml(item) {
    const fallback = String(item.title || '');
    const html = item.titleHtml;
    if (!html) return null;
    const tmp = doc.createElement('div');
    tmp.innerHTML = html;
    Array.from(tmp.querySelectorAll('*')).forEach((node) => {
      if (node.tagName !== 'EM') node.replaceWith(doc.createTextNode(node.textContent || ''));
    });
    return tmp.innerHTML || null;
  }

  function pickShortReason(ex) {
    const hide = ex.filters.find((f) => f.hide);
    if (!hide) return '已过滤';
    const tag = REASON_SHORT[hide.rule] || '已过滤';
    return hide.detail ? `${tag}：${hide.detail}` : tag;
  }

  function capsuleInfo(ex, record) {
    let text = `相关 ${ex.dispScore}`;
    let cls = '';
    const hasSyn = ex.hits.some((h) => h.type === 'synonym');
    const hasLiteral = ex.hits.some((h) => h.type !== 'synonym');
    const downSum =
      ex.penalties.reduce((s, p) => s + (p.points || 0), 0) +
      ex.filters.reduce((s, f) => s + (f.points || 0), 0);
    if (ex.mustKeep) {
      text += ' · 补回';
      cls = 'is-muted';
    } else if (ex.bonuses.some((b) => b.code === 'phrase')) {
      text += ' · 短语命中';
      cls = 'is-phrase';
    } else if (hasSyn && !hasLiteral) {
      // 「同义」只在「靠同义扩展才留下来」时标注，避免字面命中的结果被误标
      text += ' · 同义';
      cls = 'is-muted';
    } else if (downSum <= -1) {
      text += ' · 降权';
      cls = 'is-warn';
    }
    return { text, cls };
  }

  function createView(opts) {
    const root = opts.root;
    const state = {
      query: '',
      items: [],
      result: null,
      cfg: null,
      mode: 'ranked',
      restored: new Set(),
      pinned: new Set(),
      expanded: new Set(),
      foldedOpen: new Set(),
      hiddenOpen: false,
      infoOpen: false,
      expandedAll: new Set()
    };

    const api = {
      state,
      update,
      setMode(mode) {
        state.mode = mode === 'official' ? 'official' : 'ranked';
        renderAll();
        if (opts.onModeChange) opts.onModeChange(state.mode);
      },
      destroy() {
        clear(root);
      }
    };

    function recordById(id) {
      if (!state.result) return null;
      return state.result.records.find((r) => r.it.id === id) || null;
    }

    function hiddenRecords() {
      if (!state.result) return [];
      return state.result.records.filter((r) => !r.ex.kept && !state.restored.has(r.it.id) && !state.pinned.has(r.it.id));
    }

    function visibleRecords() {
      if (!state.result) return [];
      if (state.mode === 'official') {
        return B.ranker.officialOrder(state.result.items).map((it) => recordById(it.id)).filter(Boolean);
      }
      const list = state.result.order.slice();
      const extra = state.result.records.filter((r) => (state.restored.has(r.it.id) || state.pinned.has(r.it.id)) && !list.includes(r.it));
      extra.forEach((rec) => {
        const idx = list.findIndex((it) => {
          const r = recordById(it.id);
          return r && r.ex.rankBefore > rec.ex.rankBefore;
        });
        if (idx < 0) list.push(rec.it);
        else list.splice(idx, 0, rec.it);
      });
      return list.map((it) => recordById(it.id)).filter(Boolean);
    }

    function isOfficialPos(r) {
      return state.pinned.has(r.it.id);
    }

    function renderBanner() {
      const banner = el('div', 'bc-banner');
      const dot = el('span', 'bc-dot');
      banner.appendChild(dot);

      if (state.mode === 'official') {
        const main = el('div', 'bc-banner-main');
        main.appendChild(el('span', 'bc-strong', '已恢复 B 站官方顺序 · 本次搜索不再重排'));
        banner.appendChild(main);
        const actions = el('div', 'bc-banner-actions');
        const redo = el('button', 'bc-btn bc-btn-primary', '重新净化');
        redo.type = 'button';
        redo.addEventListener('click', () => {
          state.mode = 'ranked';
          renderAll();
        });
        actions.appendChild(redo);
        actions.appendChild(settingsBtn());
        banner.appendChild(actions);
        return banner;
      }

      const result = state.result;
      const hidden = hiddenRecords();
      const main = el('div', 'bc-banner-main');
      main.appendChild(el('span', 'bc-strong', '已按相关性重排' + (result ? ` ${visibleRecords().length} 条` : '')));

      if (result) {
        main.appendChild(el('span', 'bc-sep', '·'));
        const toggle = el('button', 'bc-link' + (hidden.length ? '' : ' is-disabled'), `隐藏 ${hidden.length} 条 ${hidden.length ? '▾' : ''}`);
        toggle.type = 'button';
        toggle.addEventListener('click', () => {
          if (!hidden.length) return;
          state.hiddenOpen = !state.hiddenOpen;
          renderAll();
        });
        main.appendChild(toggle);
        const c = result.filteredCount;
        const parts = [];
        if (c.ad) parts.push(`广告 ${c.ad}`);
        if (c.irrelevant) parts.push(`无关 ${c.irrelevant}`);
        if (c.junk) parts.push(`注水 ${c.junk}`);
        if (c.duplicate) parts.push(`重复 ${c.duplicate}`);
        if (c.clip) parts.push(`切片 ${c.clip}`);
        if (c.matrix) parts.push(`矩阵 ${c.matrix}`);
        if (parts.length && state.cfg && state.cfg.ui.bannerShowFiltered) {
          main.appendChild(el('span', 'bc-breakdown', parts.join(' · ')));
        }
        if (result.pageNoRelevance) {
          main.appendChild(el('span', 'bc-warn-text', '· 本页没有相关结果'));
        }
      } else {
        main.appendChild(el('span', 'bc-sep', '·'));
        main.appendChild(el('span', 'bc-breakdown', '等待页面数据…'));
      }
      banner.appendChild(main);

      const actions = el('div', 'bc-banner-actions');
      const why = el('button', 'bc-btn bc-btn-ghost', '为什么？');
      why.type = 'button';
      why.addEventListener('click', () => {
        state.infoOpen = !state.infoOpen;
        renderAll();
      });
      actions.appendChild(why);
      actions.appendChild(settingsBtn());
      const restore = el('button', 'bc-btn bc-btn-primary', '↩ 恢复官方顺序');
      restore.type = 'button';
      restore.addEventListener('click', () => {
        state.mode = 'official';
        renderAll();
      });
      actions.appendChild(restore);
      banner.appendChild(actions);
      return banner;
    }

    function settingsBtn() {
      const b = el('button', 'bc-btn bc-btn-ghost', '设置');
      b.type = 'button';
      b.addEventListener('click', () => {
        if (opts.onOpenSettings) opts.onOpenSettings();
        else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
      });
      return b;
    }

    function renderInfo() {
      const box = el('div', 'bc-info');
      box.appendChild(el('div', 'bc-info-title', '这段时间发生了什么'));
      const p1 = el('p');
      p1.textContent = `把 ${state.result ? state.result.totalCount : 0} 条结果按「标题 / 标签 / 简介的字面命中」重排；播放量只占几个百分点，不会因为谁投得多就靠前。`;
      box.appendChild(p1);
      const rules = [
        ['广告', '只看卡片角标（广告 / 推广 / 赞助），绝不看标题里有没有「广告」两个字。'],
        ['零字面相关', '标题、标签、简介一个查询字都没沾上的，默认隐藏；可切宽松档改为沉底。'],
        ['重复搬运', '标题几乎一样、时长接近、且不是分集，折叠成「另有 N 个相似结果」。'],
        ['超短切片', '45 秒以内、覆盖度低、标题又短的内容降权；命中整条查询则豁免。']
      ];
      const ul = el('ul', 'bc-info-rules');
      rules.forEach(([name, desc]) => {
        const li = el('li');
        li.appendChild(el('b', null, name + '：'));
        li.appendChild(doc.createTextNode(desc));
        ul.appendChild(li);
      });
      box.appendChild(ul);
      const p2 = el('p', 'bc-info-limit');
      p2.textContent = '我的局限：1–2 个字的宽泛查询（例如「原神」）相关性拉不开，此时主要靠多样性与时效；语义相关但字面不沾的内容可能被误伤，可以切到宽松档，或点开每条右下角的「这条其实不相关 / 回到官方位置」纠正我。';
      box.appendChild(p2);
      return box;
    }

    function renderHiddenPanel() {
      const hidden = hiddenRecords();
      if (!state.hiddenOpen) return null;
      const box = el('div', 'bc-hidden');
      const title = el('div', 'bc-hidden-title', `已隐藏 ${hidden.length} 条`);
      box.appendChild(title);
      if (!hidden.length) {
        box.appendChild(el('div', 'bc-hidden-empty', '这次没有隐藏任何结果'));
        return box;
      }
      hidden.forEach((rec) => {
        const row = el('div', 'bc-hidden-row');
        row.dataset.bcRank = String(rec.ex.rankBefore || '');
        row.dataset.bcScore = rec.ex.score.toFixed(2);
        const hide = rec.ex.filters.find((f) => f.hide);
        row.dataset.bcRule = hide ? hide.rule : '';
        const t = el('span', 'bc-hidden-name', rec.it.title || '(无标题)');
        row.appendChild(t);
        row.appendChild(el('span', 'bc-hidden-reason', pickShortReason(rec.ex)));
        const btn = el('button', 'bc-btn bc-btn-ghost', '恢复');
        btn.type = 'button';
        btn.addEventListener('click', () => {
          state.restored.add(rec.it.id);
          renderAll();
        });
        row.appendChild(btn);
        box.appendChild(row);
      });
      return box;
    }

    function contributionRows(ex) {
      const rows = [];
      const hitSum = ex.hits.reduce((s, h) => s + h.points, 0);
      const bonusSum = ex.bonuses.reduce((s, b) => s + b.points, 0);
      const penaltySum = ex.penalties.reduce((s, p) => s + p.points, 0) + ex.filters.reduce((s, f) => s + (f.points || 0), 0);
      if (hitSum) rows.push({ label: '相关性', value: hitSum, cls: hitSum >= 0 ? 'pos' : 'neg' });
      if (bonusSum) rows.push({ label: '加分', value: bonusSum, cls: 'pos' });
      if (penaltySum) rows.push({ label: '降权', value: penaltySum, cls: 'neg' });
      return rows;
    }

    function renderExplain(rec) {
      const ex = rec.ex;
      const panel = el('div', 'bc-explain');
      panel.setAttribute('role', 'region');
      panel.setAttribute('aria-label', '排序理由');

      const head = el('div', 'bc-explain-head');
      head.appendChild(el('span', 'bc-explain-title', '为什么排在这里'));
      const rank = el('span', 'bc-explain-rank');
      rank.textContent = `原 #${ex.rankBefore || '-'} → 现 #${ex.rankAfter || '隐藏'}`;
      head.appendChild(rank);
      panel.appendChild(head);

      const body = el('div', 'bc-explain-body');
      const left = el('div', 'bc-explain-left');

      const shown = state.expandedAll.has(rec.it.id) ? ex.hits : ex.hits.slice(0, 3);
      const hitList = el('ul', 'bc-hit-list');
      shown.forEach((h) => {
        const li = el('li');
        const name = h.type === 'synonym' ? `${h.term} ← ${h.source}` : h.term;
        li.appendChild(el('span', 'bc-hit-term', `「${name}」`));
        li.appendChild(el('span', 'bc-hit-field', FIELD_LABEL[h.field] + (h.type === 'synonym' ? ' · 同义' : '') + (h.type === 'em' ? ' · 高亮' : '')));
        li.appendChild(el('span', 'bc-hit-score', `+${h.points.toFixed(1)}`));
        hitList.appendChild(li);
      });
      if (!ex.hits.length) hitList.appendChild(el('li', 'bc-hit-empty', '没有任何字面命中'));
      left.appendChild(hitList);

      if (ex.bonuses.length) {
        const bl = el('ul', 'bc-hit-list is-bonus');
        ex.bonuses.forEach((b) => {
          const li = el('li');
          li.appendChild(el('span', 'bc-hit-term', b.label));
          li.appendChild(el('span', 'bc-hit-field', '加分'));
          li.appendChild(el('span', 'bc-hit-score', `+${Number(b.points).toFixed(1)}`));
          bl.appendChild(li);
        });
        left.appendChild(bl);
      }
      if (ex.penalties.length) {
        const pl = el('ul', 'bc-hit-list is-penalty');
        ex.penalties.forEach((p) => {
          const li = el('li');
          li.appendChild(el('span', 'bc-hit-term', p.label));
          li.appendChild(el('span', 'bc-hit-field', '降权'));
          li.appendChild(el('span', 'bc-hit-score', Number(p.points).toFixed(1)));
          pl.appendChild(li);
        });
        left.appendChild(pl);
      }
      ex.filters.forEach((f) => {
        const line = el('div', 'bc-filter-line', `${f.rule} · ${f.detail}（${f.action}）`);
        left.appendChild(line);
      });
      if (ex._freshNote) left.appendChild(el('div', 'bc-filter-line', ex._freshNote));

      body.appendChild(left);

      const right = el('div', 'bc-explain-right');
      const rows = contributionRows(ex);
      const max = Math.max(1, ...rows.map((r) => Math.abs(r.value)));
      rows.forEach((r) => {
        const row = el('div', 'bc-bar-row');
        row.appendChild(el('span', 'bc-bar-label', r.label));
        const track = el('span', 'bc-bar-track');
        const fill = el('span', 'bc-bar-fill ' + r.cls);
        fill.style.width = `${Math.max(4, (Math.abs(r.value) / max) * 100)}%`;
        track.appendChild(fill);
        row.appendChild(track);
        row.appendChild(el('span', 'bc-bar-value', `${r.value > 0 ? '+' : ''}${r.value.toFixed(1)}`));
        right.appendChild(row);
      });
      if (ex.hits.length > 3) {
        const more = el('button', 'bc-link bc-more', state.expandedAll.has(rec.it.id) ? '收起' : `全部 ${ex.hits.length} 项 ▾`);
        more.type = 'button';
        more.addEventListener('click', () => {
          if (state.expandedAll.has(rec.it.id)) state.expandedAll.delete(rec.it.id);
          else state.expandedAll.add(rec.it.id);
          renderAll();
        });
        right.appendChild(more);
      }
      body.appendChild(right);
      panel.appendChild(body);

      const foot = el('div', 'bc-explain-foot');
      const mark = el('button', 'bc-btn bc-btn-ghost', '这条其实不相关');
      mark.type = 'button';
      mark.addEventListener('click', () => {
        if (opts.onMarkIrrelevant) opts.onMarkIrrelevant(rec.it.id);
      });
      foot.appendChild(mark);
      const pin = el('button', 'bc-btn bc-btn-ghost', isOfficialPos(rec) ? '取消回官方位置' : '回到官方位置');
      pin.type = 'button';
      pin.addEventListener('click', () => {
        if (isOfficialPos(rec)) state.pinned.delete(rec.it.id);
        else state.pinned.add(rec.it.id);
        renderAll();
      });
      foot.appendChild(pin);
      panel.appendChild(foot);
      return panel;
    }

    function renderCard(rec, index) {
      const it = rec.it;
      const ex = rec.ex;
      const card = el('article', 'bc-card');
      card.dataset.id = it.id;
      card.dataset.biliOrigRank = String(ex.rankBefore || '');
      card.dataset.bcRankAfter = String(ex.rankAfter || '');
      card.dataset.bcScore = ex.score.toFixed(2);
      card.dataset.bcDown = (
        ex.penalties.reduce((s, p) => s + (p.points || 0), 0) +
        ex.filters.reduce((s, f) => s + (f.points || 0), 0)
      ).toFixed(2);
      card.dataset.bcFlags = [
        ex.mustKeep ? 'mustKeep' : '',
        ex.foldedInto ? 'folded' : '',
        state.pinned.has(it.id) ? 'pinned' : ''
      ].filter(Boolean).join(',');
      if (state.mode === 'official') card.classList.add('is-official');

      const cover = el('a', 'bc-cover');
      cover.href = it.url || '#';
      cover.target = '_blank';
      cover.rel = 'noreferrer noopener';
      cover.setAttribute('aria-hidden', 'true');
      if (it.cover) {
        const img = el('img', 'bc-cover-img');
        img.src = it.cover;
        img.alt = '';
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        cover.appendChild(img);
      } else {
        cover.appendChild(el('span', 'bc-cover-empty'));
      }
      const dur = fmtDuration(it.durationSec);
      if (dur) cover.appendChild(el('span', 'bc-duration', dur));
      card.appendChild(cover);

      const body = el('div', 'bc-body');
      const titleRow = el('div', 'bc-title-row');
      const title = el('a', 'bc-title');
      title.href = it.url || '#';
      title.target = '_blank';
      title.rel = 'noreferrer noopener';
      const html = safeTitleHtml(it);
      if (html) title.innerHTML = html;
      else title.textContent = it.title || '(无标题)';
      titleRow.appendChild(title);

      if (state.cfg && state.cfg.ui.showShiftMark) {
        const moved = ex.rankAfter > 0 && (Math.abs(ex.rankAfter - ex.rankBefore) > 3 || (ex.rankAfter <= 3 && ex.rankAfter !== ex.rankBefore));
        if (moved && state.mode === 'ranked') titleRow.appendChild(el('span', 'bc-shift', `原 #${ex.rankBefore}`));
      }
      body.appendChild(titleRow);

      if (it.desc) {
        const desc = el('div', 'bc-desc', it.desc);
        body.appendChild(desc);
      }

      const meta = el('div', 'bc-meta');
      const bits = [];
      if (it.author && it.author.name) bits.push(it.author.name);
      if (it.stats && it.stats.play !== undefined) bits.push(`播放 ${fmtCount(it.stats.play)}`);
      if (it.stats && it.stats.danmaku !== undefined) bits.push(`弹幕 ${fmtCount(it.stats.danmaku)}`);
      if (it.pubTime) bits.push(fmtDate(it.pubTime));
      meta.textContent = bits.join(' · ');
      if (bits.length) body.appendChild(meta);

      if (it.badges && it.badges.length) {
        const tags = el('div', 'bc-tags');
        it.badges.forEach((b) => tags.appendChild(el('span', 'bc-tag is-badge', b)));
        (it.tags || []).slice(0, 4).forEach((t) => tags.appendChild(el('span', 'bc-tag', t)));
        body.appendChild(tags);
      } else if (it.tags && it.tags.length) {
        const tags = el('div', 'bc-tags');
        it.tags.slice(0, 4).forEach((t) => tags.appendChild(el('span', 'bc-tag', t)));
        body.appendChild(tags);
      }

      card.appendChild(body);

      if (state.cfg ? state.cfg.ui.showCapsule : true) {
        const cap = capsuleInfo(ex, rec);
        const capsule = el('button', 'bc-capsule ' + cap.cls, cap.text);
        capsule.type = 'button';
        capsule.setAttribute('aria-expanded', state.expanded.has(it.id) ? 'true' : 'false');
        capsule.title = ex.recon || '查看排序理由';
        capsule.addEventListener('click', () => {
          if (state.expanded.has(it.id)) state.expanded.delete(it.id);
          else state.expanded.add(it.id);
          renderAll();
        });
        card.appendChild(capsule);
      }

      if (state.expanded.has(it.id)) card.appendChild(renderExplain(rec));
      card.dataset.bcIndex = String(index);
      return card;
    }

    function renderFolded() {
      if (!state.result) return null;
      const keepers = state.result.records.filter((r) => r.ex.kept && r.ex.foldedGroup && r.ex.foldedGroup.length);
      if (!keepers.length) return null;
      const wrap = el('div', 'bc-folded');
      keepers.forEach((keeper) => {
        const open = state.foldedOpen.has(keeper.it.id);
        const row = el('button', 'bc-folded-head', `另有 ${keeper.ex.foldedGroup.length} 个与《${keeper.it.title}》相似的结果 ${open ? '▴' : '▾'}`);
        row.type = 'button';
        row.addEventListener('click', () => {
          if (open) state.foldedOpen.delete(keeper.it.id);
          else state.foldedOpen.add(keeper.it.id);
          renderAll();
        });
        wrap.appendChild(row);
        if (open) {
          keeper.ex.foldedGroup.forEach((g) => {
            const child = recordById(g.id);
            if (!child) return;
            const line = el('div', 'bc-folded-row');
            line.appendChild(el('span', 'bc-folded-name', g.title));
            line.appendChild(el('span', 'bc-folded-reason', child.ex.recon || '标题高度相似'));
            wrap.appendChild(line);
          });
        }
      });
      return wrap;
    }

    function renderPageNote() {
      if (!state.result || !state.result.pageNoRelevance || state.mode === 'official') return null;
      return el(
        'div',
        'bc-note',
        '这一页 B 站给的结果与查询几乎没有字面重合，可能是泛化兜底。已尽量保留可用条目，建议翻页或换个关键词。'
      );
    }

    function renderMinKeepNote() {
      if (!state.result) return null;
      const n = state.result.records.filter((r) => r.ex.kept && r.ex.mustKeep).length;
      if (!n) return null;
      return el('div', 'bc-note', `规则过滤后结果不足，已按分数补回 ${n} 条`);
    }

    function renderEmpty() {
      if (!state.result || state.mode === 'official') return null;
      if (visibleRecords().length) return null;
      const box = el('div', 'bc-empty');
      box.appendChild(el('div', 'bc-empty-title', '这次没有留下任何结果'));
      box.appendChild(el('div', 'bc-empty-desc', '严格档把全部结果都判成了不相关。可以切到宽松档，或在下方被隐藏列表里逐条恢复。'));
      const btn = el('button', 'bc-btn bc-btn-primary', '切到宽松档');
      btn.type = 'button';
      btn.addEventListener('click', () => {
        if (opts.onSetPreset) opts.onSetPreset('lenient');
      });
      box.appendChild(btn);
      return box;
    }

    function renderAll() {
      clear(root);
      root.classList.add('bc-root');
      if (state.cfg) root.dataset.theme = state.cfg.theme || 'auto';

      if (state.mode === 'ranked' && state.result) {
        doc.documentElement.setAttribute('data-bili-reorder', 'v1');
        doc.documentElement.setAttribute('data-bili-removed-ads', String(state.result.filteredCount.ad || 0));
      } else if (state.result) {
        doc.documentElement.setAttribute('data-bili-reorder', 'v1-official');
        doc.documentElement.setAttribute('data-bili-removed-ads', '0');
      }

      root.appendChild(renderBanner());
      if (state.infoOpen && state.result) root.appendChild(renderInfo());
      const hiddenPanel = renderHiddenPanel();
      if (hiddenPanel) root.appendChild(hiddenPanel);
      const pageNote = renderPageNote();
      if (pageNote) root.appendChild(pageNote);
      const note = renderMinKeepNote();
      if (note) root.appendChild(note);

      const list = el('div', 'bc-list');
      const visible = visibleRecords();
      visible.forEach((rec, i) => list.appendChild(renderCard(rec, i)));
      root.appendChild(list);

      const empty = renderEmpty();
      if (empty) root.appendChild(empty);
      const folded = renderFolded();
      if (folded) root.appendChild(folded);
    }

    function update(payload) {
      if (payload.query !== undefined) state.query = payload.query;
      if (payload.items) state.items = payload.items;
      if (payload.result) state.result = payload.result;
      if (payload.cfg) state.cfg = payload.cfg;
      if (payload.resetState) {
        state.restored.clear();
        state.pinned.clear();
        state.expanded.clear();
        state.foldedOpen.clear();
        state.expandedAll.clear();
        state.hiddenOpen = false;
      }
      renderAll();
    }

    return api;
  }

  B.render = { createView, fmtCount, fmtDuration, fmtDate, pickShortReason };
})(typeof window !== 'undefined' ? window : globalThis);
