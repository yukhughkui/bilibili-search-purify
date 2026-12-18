(function () {
  'use strict';
  const B = window.BiliClean;
  const $ = (sel) => document.querySelector(sel);
  const PRESET_HINT = {
    strict: '隐藏零相关与广告，宁可少留',
    balanced: '隐藏零相关与广告',
    lenient: '零相关只看不藏，广告沉底',
    custom: '自定义参数（在「更多设置」里调整过）'
  };

  let cfg = null;
  let tabId = null;

  function paint() {
    if (!cfg) return;
    $('#enabled').checked = !!cfg.enabled;
    document.querySelectorAll('#preset button').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.value === cfg.preset);
    });
    $('#presetHint').textContent = PRESET_HINT[cfg.preset] || PRESET_HINT.custom;
    $('#keepAds').checked = cfg.rules.ad.mode !== 'hide';
    document.querySelectorAll('#sortPref button').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.value === (cfg.sortPreference || 'relevance'));
    });
  }

  async function refreshStatus() {
    const box = $('#status');
    if (tabId === null) {
      box.textContent = '当前标签页不可用。';
      return;
    }
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'bc:getStatus' });
      if (!res) {
        box.textContent = '当前页没有响应（可能不是 B 站搜索页）。';
        return;
      }
      if (!res.active) {
        box.innerHTML = '当前页未生效。打开 <b>search.bilibili.com</b> 的搜索结果页后自动接管。';
        return;
      }
      const hidden = res.hidden ? `隐藏 ${res.hidden} 条` : '没有隐藏结果';
      box.innerHTML = `已重排 <b>${res.total}</b> 条 · 保留 <b>${res.visible}</b> 条 · ${hidden}`;
    } catch (e) {
      box.innerHTML = '当前页未生效。打开 <b>search.bilibili.com</b> 的搜索结果页后自动接管。';
    }
  }

  async function activeTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tabs && tabs[0] ? tabs[0].id : null;
  }

  function bind() {
    $('#enabled').addEventListener('change', async (e) => {
      cfg = await B.settings.patch({ enabled: e.target.checked });
      paint();
    });

    document.querySelectorAll('#preset button').forEach((b) => {
      b.addEventListener('click', async () => {
        cfg = await B.settings.applyPreset(b.dataset.value);
        paint();
      });
    });

    $('#keepAds').addEventListener('change', async (e) => {
      const keep = e.target.checked;
      cfg = await B.settings.patch({
        rules: { ad: { mode: keep ? 'down' : 'hide', weakMode: 'down' } }
      });
      paint();
    });

    document.querySelectorAll('#sortPref button').forEach((b) => {
      b.addEventListener('click', async () => {
        cfg = await B.settings.patch({ sortPreference: b.dataset.value });
        paint();
      });
    });

    $('#restore').addEventListener('click', async () => {
      if (tabId === null) return;
      try {
        await chrome.tabs.sendMessage(tabId, { type: 'bc:restoreOfficial' });
        $('#status').textContent = '已在当前页恢复 B 站官方顺序，刷新页面即重新净化。';
      } catch (e) {
        $('#status').textContent = '当前页没有响应，可能不是 B 站搜索页。';
      }
    });

    $('#more').addEventListener('click', async () => {
      // 内容脚本里 openOptionsPage 在 Edge 会静默失败；popup 也可能被 CORS/CSP 拦，
      // 统一交给 service worker 用 chrome.tabs.create 打开，失败再退回 openOptionsPage。
      try {
        const res = await chrome.runtime.sendMessage({ type: 'bc:openOptions' });
        if (!res || !res.ok) {
          if (chrome.runtime.openOptionsPage) await chrome.runtime.openOptionsPage();
        }
        window.close();
      } catch (e) {
        try {
          await chrome.runtime.openOptionsPage();
          window.close();
        } catch (err) {
          $('#status').textContent = '打开设置失败：' + (err && err.message ? err.message : String(err));
        }
      }
    });
  }

  (async function init() {
    cfg = await B.settings.load();
    paint();
    bind();
    await activeTab();
    refreshStatus();
    B.settings.subscribe((next) => {
      cfg = next;
      paint();
      refreshStatus();
    });
  })();
})();
