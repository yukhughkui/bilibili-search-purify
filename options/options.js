(function () {
  'use strict';
  const B = window.BiliClean;
  const $ = (sel) => document.querySelector(sel);
  let cfg = null;

  const SCHEMA = [
    {
      title: '相关性核心（BM25 变体）',
      tip: '标题字段权重是最强的一根杠杆',
      fields: [
        { path: 'bm25.k1', name: 'bm25.k1 词频饱和', type: 'number', min: 0.8, max: 2, step: 0.1, hint: '中文短文本 1.0–1.4 都稳，别超过 2' },
        { path: 'bm25.bTitle', name: '标题长度归一 bTitle', type: 'number', min: 0.3, max: 0.9, step: 0.05, hint: '标题普遍很长时调到 0.5' },
        { path: 'bm25.bDesc', name: '简介长度归一 bDesc', type: 'number', min: 0.5, max: 1, step: 0.05, hint: '简介长，长文本惩罚重些' },
        { path: 'bm25.idfFloor', name: 'IDF 下限', type: 'number', min: 0, max: 0.6, step: 0.05, hint: '宽查询乱序 → 0.35；长尾区分不开 → 0.1' },
        { path: 'bm25.idfMode', name: 'IDF 模式', type: 'select', options: [['floored', 'floored（默认）'], ['local', 'local'], ['flat', 'flat（仅调试）']] },
        { path: 'field.title', name: '标题字段权重', type: 'number', min: 1.5, max: 5, step: 0.1 },
        { path: 'field.tags', name: '标签字段权重', type: 'number', min: 0, max: 2, step: 0.1 },
        { path: 'field.desc', name: '简介字段权重', type: 'number', min: 0, max: 1.5, step: 0.1 },
        { path: 'field.author', name: 'UP 主字段权重', type: 'number', min: 0, max: 1.5, step: 0.1, hint: '习惯按作者搜的人可以调到 1.0' },
        { path: 'term.phraseWhole', name: '整条查询短语权重', type: 'number', min: 0.8, max: 2, step: 0.05 },
        { path: 'term.confirmed', name: '高亮反推词权重', type: 'number', min: 1, max: 1.6, step: 0.05 },
        { path: 'term.bigram', name: 'bigram 权重', type: 'number', min: 0.3, max: 0.9, step: 0.05, hint: '生僻词召回靠它；调低会让近似标题上浮' },
        { path: 'term.unigram', name: 'unigram 权重', type: 'number', min: 0.1, max: 0.5, step: 0.05, hint: '太高会「一个字沾边就上分」' },
        { path: 'term.maxCount', name: '词条数上限', type: 'number', min: 6, max: 20, step: 1 }
      ]
    },
    {
      title: '加分与降权',
      fields: [
        { path: 'bonus.em', name: '高亮命中加分 / 个', type: 'number', min: 0, max: 1.5, step: 0.1 },
        { path: 'bonus.phraseWhole', name: '整串命中标题加分', type: 'number', min: 0, max: 3, step: 0.1 },
        { path: 'bonus.coverageWeight', name: '覆盖度调制权重', type: 'number', min: 0, max: 0.4, step: 0.05, hint: '0 则退化为纯 BM25' },
        { path: 'penalty.junkTitle', name: '标题党降权', type: 'number', min: 0, max: 2, step: 0.1 },
        { path: 'penalty.lowInteraction', name: '高播放低互动降权', type: 'number', min: 0, max: 2, step: 0.1 },
        { path: 'penalty.keywordStuff', name: '关键词堆砌降权', type: 'number', min: 0, max: 2, step: 0.1 }
      ]
    },
    {
      title: '时效与互动',
      tip: '时效只做乘性软衰减，永远不进硬过滤',
      fields: [
        { path: 'recency.enabled', name: '启用时效衰减', type: 'checkbox' },
        { path: 'recency.halfLifeDays.default', name: '默认半衰期（天）', type: 'number', min: 7, max: 1500, step: 1 },
        { path: 'recency.d.default', name: '默认衰减深度 d', type: 'number', min: 0, max: 0.5, step: 0.01, hint: '教程 0.12 / 时效 0.35 / 泛娱乐 0.25' },
        { path: 'eng.beta.default', name: '互动总权重 β（默认档）', type: 'number', min: 0, max: 1.2, step: 0.05, hint: '超过 1.0 会开始有「投流感」' },
        { path: 'eng.minPlayForPenalty', name: '低互动判定播放门槛', type: 'number', min: 0, max: 10000000, step: 10000 }
      ]
    },
    {
      title: '规则开关',
      tip: '被隐藏的条目始终可以在页面横幅里逐条恢复',
      rules: [
        { path: 'rules.ad', name: 'R1 广告与投流', hint: '只看角标 / 商品卡 / 默认昵称，绝不看标题里有没有「广告」二字', modes: [['hide', '隐藏'], ['down', '降权']] },
        { path: 'rules.junk', name: 'R2 无关注水', hint: '标题党 + 零覆盖、高播放低互动且超短；发布 < 3 天豁免', modes: [['down', '降权'], ['hide', '隐藏']] },
        { path: 'rules.irrelevant', name: 'R3 零字面相关', hint: '最主要的一条：一个查询字都没沾上就隐藏', modes: [['hide', '隐藏'], ['down', '沉底']] },
        { path: 'rules.duplicate', name: 'R4 重复搬运', hint: '标题相似度 + 时长 + 集数守卫，折叠不删除', modes: [['fold', '折叠'], ['hide', '隐藏']] },
        { path: 'rules.shortClip', name: 'R5 超短切片', hint: '命中整条查询短语时强制豁免', modes: [['down', '降权'], ['hide', '隐藏']] },
        { path: 'rules.diversity', name: 'R6 作者多样性', hint: '仅泛娱乐 / 默认意图且查询 ≤ 2 段时生效', modes: [['shift', '后移'], ['hide', '隐藏']] },
        { path: 'rules.matrix', name: 'R8 SEO 矩阵占位', hint: '播放 ≤ 5 且标题 ≥ 2 段 #，或作者名含查询词；实测 6 删 0 误杀', modes: [['hide', '隐藏'], ['down', '降权']] }
      ],
      fields: [
        { path: 'rules.irrelevant.minCoverage', name: 'R3 触发覆盖率阈值', type: 'number', min: 0, max: 1, step: 0.1, hint: '0 = 一个字都没沾上才隐藏' },
        { path: 'rules.duplicate.jaccard', name: 'R4 标题相似度阈值', type: 'number', min: 0.7, max: 1, step: 0.01 },
        { path: 'rules.shortClip.maxSec', name: 'R5 超短时长（秒）', type: 'number', min: 10, max: 180, step: 5 },
        { path: 'rules.diversity.maxPerAuthorInTop10', name: 'R6 前 10 名同作者上限', type: 'number', min: 1, max: 5, step: 1 }
      ]
    },
    {
      title: '流程、同义与外观',
      fields: [
        { path: 'flow.minKeep', name: '兜底最少保留条数', type: 'number', min: 0, max: 20, step: 1, hint: '过滤后不足此数会按分数补回' },
        { path: 'flow.topAnchorPenalty', name: '前三名保位惩罚', type: 'number', min: 0, max: 1, step: 0.1, hint: '默认 0，先上线观察' },
        { path: 'synonym.enabled', name: '启用同义扩展', type: 'checkbox', hint: '仅在字面覆盖不足时触发' },
        { path: 'synonym.weight', name: '同义词权重', type: 'number', min: 0, max: 1, step: 0.05 },
        { path: 'synonym.triggerCoverage', name: '触发扩展的覆盖阈值', type: 'number', min: 0, max: 1, step: 0.1, hint: '主词条 df 占比低于此值才扩展' },
        { path: 'ui.mode', name: '渲染模式', type: 'select', options: [['auto', '自动（原生优先）'], ['native', '原生卡就地改造'], ['custom', '自建列表（降级）']], hint: 'auto：能拿到原生卡片就就地改造，否则降级自建列表' },
        { path: 'ui.showCapsule', name: '显示「相关 xx」胶囊', type: 'checkbox' },
        { path: 'ui.showShiftMark', name: '显示「原 #7」位移标记', type: 'checkbox' },
        { path: 'theme', name: '主题', type: 'select', options: [['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']] }
      ]
    }
  ];

  function toast(text) {
    let node = $('.op-toast');
    if (!node) {
      node = document.createElement('div');
      node.className = 'op-toast';
      document.body.appendChild(node);
    }
    node.textContent = text;
    node.classList.add('is-show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => node.classList.remove('is-show'), 1600);
  }

  function fieldRow(field) {
    const row = document.createElement('div');
    row.className = 'op-field';
    const label = document.createElement('div');
    label.className = 'op-field-label';
    const name = document.createElement('div');
    name.className = 'op-field-name';
    name.textContent = field.name;
    label.appendChild(name);
    if (field.hint) {
      const hint = document.createElement('div');
      hint.className = 'op-field-hint';
      hint.textContent = field.hint;
      label.appendChild(hint);
    }
    row.appendChild(label);

    let input;
    if (field.type === 'checkbox') {
      input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!B.config.getPath(cfg, field.path, false);
    } else if (field.type === 'select') {
      input = document.createElement('select');
      field.options.forEach(([value, text]) => {
        const opt = document.createElement('option');
        opt.value = value;
        opt.textContent = text;
        input.appendChild(opt);
      });
      input.value = B.config.getPath(cfg, field.path, '');
    } else {
      input = document.createElement('input');
      input.type = 'number';
      input.min = field.min;
      input.max = field.max;
      input.step = field.step;
      input.value = B.config.getPath(cfg, field.path, '');
    }
    input.addEventListener('change', async () => {
      let value;
      if (field.type === 'checkbox') value = input.checked;
      else if (field.type === 'select') value = input.value;
      else {
        value = parseFloat(input.value);
        if (!isFinite(value)) value = B.config.getPath(B.config.DEFAULTS, field.path, 0);
        if (field.min !== undefined) value = Math.max(field.min, value);
        if (field.max !== undefined) value = Math.min(field.max, value);
        input.value = value;
      }
      cfg = await B.settings.set(field.path, value);
      paintPreset();
      toast('已保存：' + field.name);
    });
    row.appendChild(input);
    return row;
  }

  function ruleRow(rule) {
    const r = B.config.getPath(cfg, rule.path, {});
    const row = document.createElement('div');
    row.className = 'op-rule';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = !!r.enabled;
    checkbox.addEventListener('change', async () => {
      cfg = await B.settings.set(rule.path + '.enabled', checkbox.checked);
      toast((checkbox.checked ? '已开启：' : '已关闭：') + rule.name);
    });
    row.appendChild(checkbox);

    const label = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'op-field-name';
    name.textContent = rule.name;
    label.appendChild(name);
    if (rule.hint) {
      const hint = document.createElement('div');
      hint.className = 'op-field-hint';
      hint.textContent = rule.hint;
      label.appendChild(hint);
    }
    row.appendChild(label);

    const select = document.createElement('select');
    rule.modes.forEach(([value, text]) => {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = text;
      select.appendChild(opt);
    });
    select.value = r.mode || rule.modes[0][0];
    select.addEventListener('change', async () => {
      cfg = await B.settings.set(rule.path + '.mode', select.value);
      toast('已保存：' + rule.name + ' → ' + select.options[select.selectedIndex].text);
    });
    row.appendChild(select);
    return row;
  }

  function paintPreset() {
    document.querySelectorAll('#preset button').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.value === cfg.preset);
    });
    $('#presetTip').textContent = cfg.preset === 'custom' ? '当前为自定义参数' : `当前：${cfg.preset}`;
    $('#enabled').checked = !!cfg.enabled;
    $('#blacklistInfo').textContent = `本地黑名单：${(cfg.blacklist.ids || []).length} 条（在结果解释面板里标记「这条其实不相关」加入）`;
  }

  function build() {
    const host = $('#groups');
    host.textContent = '';
    SCHEMA.forEach((group) => {
      const card = document.createElement('section');
      card.className = 'op-card';
      const head = document.createElement('div');
      head.className = 'op-card-head';
      const h2 = document.createElement('h2');
      h2.textContent = group.title;
      head.appendChild(h2);
      if (group.tip) {
        const tip = document.createElement('span');
        tip.className = 'op-tip';
        tip.textContent = group.tip;
        head.appendChild(tip);
      }
      card.appendChild(head);
      (group.rules || []).forEach((rule) => card.appendChild(ruleRow(rule)));
      (group.fields || []).forEach((field) => card.appendChild(fieldRow(field)));
      host.appendChild(card);
    });
  }

  function bindTop() {
    $('#enabled').addEventListener('change', async (e) => {
      cfg = await B.settings.patch({ enabled: e.target.checked });
      paintPreset();
      toast(e.target.checked ? '总开关已开启' : '总开关已关闭');
    });

    document.querySelectorAll('#preset button').forEach((b) => {
      b.addEventListener('click', async () => {
        cfg = await B.settings.applyPreset(b.dataset.value);
        build();
        paintPreset();
        toast('已切换到' + b.textContent + '档');
      });
    });

    $('#export').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(cfg, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'bili-clean-settings.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });

    $('#import').addEventListener('click', () => $('#importFile').click());
    $('#importFile').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const json = JSON.parse(await file.text());
        cfg = await B.settings.save(B.config.merge(cfg, json));
        build();
        paintPreset();
        toast('设置已导入');
      } catch (err) {
        toast('导入失败：不是合法 JSON');
      }
      e.target.value = '';
    });

    $('#reset').addEventListener('click', async () => {
      if (!window.confirm('恢复默认设置？黑名单也会一并清空。')) return;
      cfg = await B.settings.reset();
      build();
      paintPreset();
      toast('已恢复默认');
    });

    $('#openSearch').addEventListener('click', () => {
      const url = 'https://search.bilibili.com/all?keyword=' + encodeURIComponent('iPhone 相册 去重');
      try {
        chrome.tabs.create({ url });
      } catch (e) {
        location.href = url;
      }
    });
  }

  function fatal(err) {
    console.error('[搜索结果净化] 设置页初始化失败', err);
    const box = document.createElement('div');
    box.className = 'op-card';
    box.style.borderColor = '#f45a5a';
    const h = document.createElement('h2');
    h.textContent = '设置页加载失败';
    const p = document.createElement('p');
    p.className = 'op-hint';
    p.textContent = '错误：' + (err && err.message ? err.message : String(err)) + '。可在 edge://extensions 的「错误」里查看详情，或重新加载扩展后再试。';
    box.appendChild(h);
    box.appendChild(p);
    document.querySelector('.op').appendChild(box);
  }

  (async function init() {
    try {
      cfg = await B.settings.load();
      build();
      paintPreset();
      bindTop();
      B.settings.subscribe((next, meta) => {
        cfg = next;
        if (meta && meta.source === 'external') {
          build();
          paintPreset();
        }
      });
    } catch (e) {
      fatal(e);
    }
  })();
})();
