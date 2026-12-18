/**
 * content script 入口：采集 → 排序 → 就地改造原生卡片（主路径）→ 监听 SPA 翻页。
 *
 * 主路径（native）：B 站原生卡片不动，广告 display:none，保留项用 order 重排，
 * 排序理由挂在原卡片的小角标上。封面/时长/UP 主/播放量/hover 预览全部原生。
 *
 * 降级（custom）：找不到卡片元素或原生布局无法 order 时，撤下原生列表，
 * 用 render.js 自建列表（必须带封面、时长、UP 主、播放量）。
 *
 * fail-open：字段整体缺失 / 风控页 → 撤出插件，保留官方结果。
 */
(function (global) {
  'use strict';
  const B = global.BiliClean;
  if (!B || !B.render || !B.adapter) return;
  if (global.location.hostname !== 'search.bilibili.com') return;

  const doc = global.document;
  let cfg = null;
  let adapter = null;
  let customView = null;
  let nativeView = null;
  let mount = null;
  let nativeRoot = null;
  let observer = null;
  let debounceTimer = null;
  let lastSignature = '';
  let lastResult = null;
  let started = false;
  let lastFailReason = '';
  let failRetry = 0;
  let retryTimer = null;
  let activeMode = 'native';
  let lastHiddenIds = new Set();

  function log() {
    try {
      console.info.apply(console, ['[搜索结果净化]'].concat(Array.from(arguments)));
    } catch (e) {
      /* ignore */
    }
  }

  function ensureMount() {
    if (!mount) {
      mount = doc.createElement('div');
      mount.id = 'bc-mount';
      mount.className = 'bc-mount';
    }
    if (!mount.parentNode && nativeRoot && nativeRoot.parentNode) {
      nativeRoot.parentNode.insertBefore(mount, nativeRoot);
    }
    // 原生模式下它只承载诊断数据，不该占位
    mount.style.display = activeMode === 'native' ? 'none' : '';
  }

  function hideNative(root, hide) {
    if (!root) return;
    if (hide) {
      if (root.style.display !== 'none') {
        root.dataset.bcPrevDisplay = root.style.display || '';
        root.style.display = 'none';
      }
    } else if (root.dataset.bcPrevDisplay !== undefined) {
      root.style.display = root.dataset.bcPrevDisplay;
      delete root.dataset.bcPrevDisplay;
    }
  }

  function resolveMode(root) {
    const m = (cfg && cfg.ui && cfg.ui.mode) || 'auto';
    if (m === 'custom') return 'custom';
    if (!root) return 'custom';
    if (m === 'native') return 'native';
    // auto：只要能拿到原生卡片，就走就地改造
    try {
      return root.querySelectorAll('.bili-video-card').length ? 'native' : 'custom';
    } catch (e) {
      return 'custom';
    }
  }

  function writeDiagnostics(collected, result) {
    if (!mount) return;
    try {
      const info = adapter.inspect(collected.items);
      mount.dataset.bcFields = JSON.stringify(info.counts);
      mount.dataset.bcSource = info.counts.fromVue > 0 ? 'vue' : 'dom';
      mount.dataset.bcVue = String(collected.vue || 0);
      mount.dataset.bcTerms = JSON.stringify(result.query.terms.map((t) => t.text));
      mount.dataset.bcProtected = JSON.stringify(result.query.protectedNames || []);
      mount.dataset.bcIntent = result.query.intent;
      mount.dataset.bcPageNoRel = String(!!result.pageNoRelevance);
      mount.dataset.bcMode = activeMode;
      mount.dataset.bcHidden = JSON.stringify(
        result.filteredHidden.map((r) => {
          const hide = r.ex.filters.find((f) => f.hide);
          return {
            title: r.it.title,
            rank: r.ex.rankBefore,
            score: Math.round(r.ex.score * 100) / 100,
            rule: hide ? hide.rule : ''
          };
        })
      );
    } catch (e) {
      /* 自检失败不影响渲染 */
    }
  }

  function openOptions() {
    const fallback = () => {
      try {
        if (global.chrome && chrome.runtime && chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
      } catch (e) {
        log('打开设置失败', e && e.message);
      }
    };
    try {
      if (global.chrome && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({ type: 'bc:openOptions' }, (res) => {
          if (!res || !res.ok) {
            log('SW 打开设置失败，尝试 openOptionsPage', res && res.error);
            fallback();
          }
        });
        return;
      }
    } catch (e) {
      log('发送打开设置消息失败', e && e.message);
    }
    fallback();
  }

  function viewCallbacks() {
    return {
      onOpenSettings: openOptions,
      onMarkIrrelevant: async (id) => {
        cfg = await B.settings.addToBlacklist(id);
        lastSignature = '';
        refresh('blacklist');
      },
      onSetPreset: async (name) => {
        cfg = await B.settings.applyPreset(name);
        lastSignature = '';
        refresh('preset');
      },
      onVisibilityChange: () => {
        if (nativeView) lastHiddenIds = new Set(nativeView.getHiddenIds());
      },
      onModeChange: (mode) => {
        doc.documentElement.setAttribute('data-bili-reorder', mode === 'official' ? 'official' : 'v1');
      }
    };
  }

  async function refresh(reason) {
    if (!cfg || !cfg.enabled) return teardown();
    const collected = await adapter.collectAsync();
    if (!collected.ok) {
      teardownUiOnly();
      // 页面还在水合 / 懒渲染时，可见卡片数会短暂不足：先重试几次，别急着彻底退出
      const transient = /可用卡片|可见卡片|未找到结果列表容器/.test(collected.reason || '');
      if (transient && failRetry < 12) {
        failRetry += 1;
        doc.documentElement.setAttribute('data-bili-reorder', 'pending');
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = null;
          refresh('retry-' + failRetry).catch((e) => log('重试失败', e && e.message));
        }, Math.min(3000, 700 * failRetry));
        return;
      }
      // fail-open：字段整体缺失 / 结构变化 / 风控页 → 撤出插件，保持官方结果可见
      doc.documentElement.setAttribute('data-bili-reorder', 'off');
      doc.documentElement.setAttribute('data-bili-failopen', collected.reason || 'unknown');
      if (collected.reason !== lastFailReason) {
        lastFailReason = collected.reason || '';
        log('已撤回，使用 B 站原生结果：' + lastFailReason);
      }
      return;
    }
    failRetry = 0;
    lastFailReason = '';
    doc.documentElement.removeAttribute('data-bili-failopen');
    nativeRoot = collected.root;
    const query = adapter.query();
    activeMode = resolveMode(nativeRoot);
    const signature = query + '|' + activeMode + '|' + collected.items.map((it) => it.id).join(',') + '|' + cfg.preset;
    if (signature === lastSignature) {
      if (activeMode === 'custom') hideNative(nativeRoot, true);
      return;
    }
    lastSignature = signature;

    const result = B.ranker.rank(collected.items, query, cfg);
    lastResult = result;
    ensureMount();
    writeDiagnostics(collected, result);

    if (activeMode === 'native' && B.native) {
      try {
        if (customView) {
          customView.destroy();
          customView = null;
        }
        hideNative(nativeRoot, false);
        if (!nativeView || nativeView.state.root !== nativeRoot) {
          if (nativeView) nativeView.destroy();
          nativeView = B.native.createView(Object.assign({ root: nativeRoot }, viewCallbacks()));
        }
        nativeView.update({ root: nativeRoot, query, items: collected.items, result, cfg });
        lastHiddenIds = new Set(nativeView.getHiddenIds());
      } catch (err) {
        // 原生结构失配（卡片被替换、布局无法 order、组件异常）→ 降级到自建列表
        log('原生改造失败，降级为自建列表', err && err.message);
        if (nativeView) {
          nativeView.destroy();
          nativeView = null;
        }
        activeMode = 'custom';
        lastSignature = '';
        mount.style.display = '';
        hideNative(nativeRoot, true);
      }
    }
    if (activeMode === 'custom') {
      if (nativeView) {
        nativeView.destroy();
        nativeView = null;
      }
      hideNative(nativeRoot, true);
      if (!customView) customView = B.render.createView(Object.assign({ root: mount }, viewCallbacks()));
      customView.update({ query, items: collected.items, result, cfg });
    }
    doc.documentElement.setAttribute('data-bili-reorder', 'v1');
    doc.documentElement.setAttribute('data-bili-removed-ads', String(result.filteredCount.ad || 0));
    log(
      (activeMode === 'native' ? '就地重排' : '自建列表'),
      result.totalCount,
      '条，隐藏',
      result.filteredHidden.length,
      '条',
      reason || ''
    );
  }

  function teardownUiOnly() {
    if (nativeView) {
      nativeView.destroy();
      nativeView = null;
    }
    if (customView) {
      customView.destroy();
      customView = null;
    }
    if (nativeRoot) hideNative(nativeRoot, false);
    if (mount && mount.parentNode) mount.parentNode.removeChild(mount);
    lastSignature = '';
    lastHiddenIds = new Set();
  }

  function teardown() {
    teardownUiOnly();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    failRetry = 0;
    doc.documentElement.removeAttribute('data-bili-reorder');
    doc.documentElement.removeAttribute('data-bili-removed-ads');
    doc.documentElement.removeAttribute('data-bili-failopen');
    started = false;
  }

  function schedule(reason) {
    if (!cfg || !cfg.enabled) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      refresh(reason).catch((e) => log('刷新失败', e && e.message));
    }, 350);
  }

  function startObserving() {
    if (observer) observer.disconnect();
    observer = new MutationObserver(() => {
      if (!cfg || !cfg.enabled) return;
      // 新卡片插入到绘制前先压掉已知隐藏项与广告，避免重建时闪回。
      // 官方顺序模式下不能这么做，否则刚恢复的卡片会被重新隐藏。
      const ranked = nativeView && nativeView.getStatus().mode === 'ranked';
      if (activeMode === 'native' && ranked && nativeRoot && B.native) B.native.prehide(nativeRoot, lastHiddenIds);
      // 我们自己插入的节点也会触发，交给 signature 去重
      schedule('dom-change');
    });
    observer.observe(doc.body, { childList: true, subtree: true });

    ['pushState', 'replaceState'].forEach((name) => {
      const orig = history[name];
      if (!orig || orig.__bcPatched) return;
      const patched = function () {
        const r = orig.apply(this, arguments);
        schedule('history-' + name);
        return r;
      };
      patched.__bcPatched = true;
      history[name] = patched;
    });
    global.addEventListener('popstate', () => schedule('popstate'));
  }

  function statusPayload() {
    return {
      active: !!(cfg && cfg.enabled && lastResult),
      query: lastResult ? lastResult.query.raw : '',
      total: lastResult ? lastResult.totalCount : 0,
      visible: lastResult ? lastResult.visibleCount : 0,
      hidden: lastResult ? lastResult.filteredHidden.length : 0,
      filtered: lastResult ? lastResult.filteredCount : null,
      preset: cfg ? cfg.preset : '',
      mode: activeMode,
      rendered: activeMode === 'native' ? (nativeView ? nativeView.getStatus().rendered : 'native') : 'custom'
    };
  }

  async function boot() {
    if (started) return;
    started = true;
    cfg = await B.settings.load();
    if (B.loadQueryExpand) await B.loadQueryExpand();
    adapter = B.adapter.createAdapter();

    if (!adapter.isWired) {
      doc.documentElement.setAttribute('data-bili-reorder', 'v1-unwired');
      log('适配层尚未接线，等待字段/选择器确认；本轮不修改页面。');
      return;
    }
    if (!cfg.enabled) {
      log('总开关处于关闭状态，未接管页面。');
      return;
    }
    await refresh('boot');
    if (cfg.enabled) startObserving();

    B.settings.subscribe((next) => {
      const wasEnabled = cfg && cfg.enabled;
      cfg = next;
      if (!cfg.enabled) {
        teardown();
        return;
      }
      if (!wasEnabled) {
        started = true;
        refresh('enabled').then(startObserving);
        return;
      }
      lastSignature = '';
      schedule('settings');
    });

    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'bc:getStatus') {
          sendResponse(statusPayload());
          return;
        }
        if (msg.type === 'bc:restoreOfficial') {
          const v = activeMode === 'native' ? nativeView : customView;
          if (v) v.setMode('official');
          sendResponse({ ok: true, mode: activeMode });
          return;
        }
        if (msg.type === 'bc:rerank') {
          lastSignature = '';
          refresh('manual').then(() => sendResponse({ ok: true, status: statusPayload() }));
          return true;
        }
      });
    }
  }

  boot().catch((e) => log('初始化失败，保持原生列表', e));
})(typeof window !== 'undefined' ? window : globalThis);
