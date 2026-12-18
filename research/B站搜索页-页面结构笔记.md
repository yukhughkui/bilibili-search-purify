# B 站网页版搜索结果页 —— 页面结构与注入方案笔记

> 观察对象：`https://search.bilibili.com/all?keyword=史家双璧`（截图同款查询）
> 环境：Chrome 158 headless，视口 1418×802，**匿名未登录**
> 证据分级：**实测**＝本机 DOM/点击实测；**代码**＝页面线上 bundle / CSS 中的类名与渲染分支；**截图**＝用户提供的截图；**推测**＝经验判断
> 所有"实测"均在 2026-12-18 当次页面版本（`data-v-8240d13b` 等 scope id）下成立，B 站发版可能变。

---

## 0. 结论先行（给后续实现的 6 条硬结论）

1. **结果页没有无限滚动**。全量结果走底部 `.vui_pagenation` 分页，点击是 **SPA 路由切换**（`history` 变化，无整页 reload，实测 `window` 变量在翻页后仍存活）。所以"滚动加载时新增节点"这一假设不成立，真正要处理的是"**翻页时列表被整体重建**"。
2. **没有右侧栏**。`.search-page-all` 与 `.video-list` 宽度分别为 1403 / 1291，内容区占满，列表中不存在 side/rail 容器（实测 `[class*=side]` 命中的都是顶部导航与"回到顶部"按钮）。
3. **广告与普通视频卡共用同一组件、同一网格**，就插在 `.video-list` 的第 N 个子位置（截图里是第 1 行第 3 个）。所以"广告是独立容器"的假设也不成立。
4. 广告卡的 DOM 有**可判定的差异**：封面角标是 `bili-video-card__stats--ad`（文案「广告」），信息区可能有 `bili-video-card__info--ad`，且**不渲染 `bili-video-card__info--date`**（代码 + 截图双重证据，匿名会话抓不到广告，见 §4.4）。
5. 卡片外层容器有**两套 class**：SSR 首屏是 `col_3 col_xs_1_5 ...`，SPA 翻页后是 `video-list-item col_3 ...`；`.search-all-list` 在 SPA 翻页后**消失**。选择器必须锚在 `.video-list` + `.bili-video-card` 上，不要锚 `.video-list-item`、`.search-all-list`。
6. 注入方式建议：**MVP 用 DOM 层过滤 + `order` 重排（不移动节点）**；"自建列表整体渲染"留作二期，代价是必须自己签 wbi 调 `x/web-interface/wbi/search/type` 并自实现样式/交互/懒加载（详见 §6）。

---

## 1. 一屏槽位示意（截图 + 实测盒子尺寸对齐）

```
┌ div.bili-header                                            h=64   sticky
│  logo / 首页 番剧 直播 游戏中心 会员购 漫画 赛事 下载客户端   |  头像 大会员 消息 动态 收藏 历史 创作中心 投稿
├ div.search-header                                  top=89  h=161
│   [ input.nav-search-input ................ ] [搜索]         ← 搜索框（sticky 时缩为 div.search-fixed-header，h=64）
│   div.vui_tabs  top=148 h=44
│   综合* | 视频 99+ | 番剧 0 | 影视 0 | 直播 0 | 专栏 66 | 用户 0
├ div.search-conditions  top=216 h=34
│   综合排序* 最多播放 最新发布 最多弹幕 最多收藏          更多筛选 ▾
│   └ div.more-conditions.hide（点开后：时间 / 时长 / 分区 三行按钮）
├ div.search-page-all  top=250  h=1615
│   ├ div.brand-ad-list.search-all-list      ← 品牌广告横条位（本次查询 h=0、childNodes 为空）
│   └ div.video.i_wrapper.search-all-list
│       └ div.video-list.row   w=1291   flex-wrap
│           [卡1][卡2][卡3=广告][卡4][卡5]        ← 实测视口 1418 下 5 列/行，卡宽 258
│           …（可见 30 张，另有 12 张 display:none）
│   └ div.flex_center.mt_x50.mb_x50 > div.vui_pagenation  w=586
│           上一页 | 1* 2 3 4 5 6 7 … 34 | 下一页
└ 右侧栏：不存在
```

### 槽位职责与"是否投放/推荐位"

| 槽位 | 容器（实测） | 装什么 | 经验判断 |
|---|---|---|---|
| 顶部导航 | `div.bili-header` | 站点级导航、账号区 | 与搜索无关；插件若要塞 UI，这里是唯一"脏"位置之外的安全区 |
| 搜索头 | `div.search-header`、`input.nav-search-input`、`div.search-fixed-header.search-sticky-header` | 关键词输入 + sticky 副本 | 可做插件入口（注入"可信检索"开关/关键词改写） |
| 结果类型 tab | `div.vui_tabs` → `li.vui_tabs--nav-item`（active：`vui_tabs--nav-item-active`），文字 `span.vui_tabs--nav-text`，计数 `span.vui_tabs--nav-num` | 综合/视频/番剧/影视/直播/专栏/用户 | 各 tab 是不同的结果集与组件；广告位主要在"综合"与"视频" |
| 排序/筛选条 | `div.search-conditions` → `div.conditions-order` → `div.search-condition-row`（排序按钮）+ `button.i_button_more`（更多筛选）+ `div.more-conditions.hide` | 5 个排序 tab、更多筛选面板 | 排序会改变整个结果数组；插件重排必须尊重/接管这里的语义 |
| 品牌广告横条 | `div.brand-ad-list.search-all-list`（代码中还有 `brand-ad-desc`、`brand-ad-activity-cards`、`activity-cards-list`） | 大客户"品牌广告"整条，可含活动卡 | **纯投放位**，本次查询空。经验上它是搜索页最贵的固定位 |
| 结果网格 | `div.video.i_wrapper.search-all-list > div.video-list.row` | 视频卡（含**信息流广告卡**） | 广告与自然结果混排在同一网格，位置不固定（截图为首行第 3 格） |
| 结果卡的"大卡" | 未见 | — | 截图为等宽 5 列网格，无跨列大卡；番剧/影视 tab 的卡片是另一套组件，本笔记不覆盖 |
| 分页 | `div.vui_pagenation` → `button.vui_pagenation--btn-num` / `--btn-side` | 1…34 页 | 每页 DOM 42 张卡（含隐藏），翻页整块重建 |

---

## 2. 结果列表 DOM 结构（实测）

### 2.1 容器链（首屏，SSR 输出）

```
div.search-content--gray.search-content
└ div.search-page-wrapper
  └ div.search-page.search-page-all
    └ div                                  ← 无 class
      ├ div.brand-ad-list.search-all-list  ← 品牌广告位，空
      └ div.video.i_wrapper.search-all-list
        └ div.video-list.row               ← ★ 结果网格（唯一稳定锚点）
          └ div.col_3.col_xs_1_5.col_md_2.col_xl_1_7.mb_x40   ← 卡片槽位（SSR 版）
      └ div.flex_center.mt_x50.mb_x50 > div.vui_pagenation
```

**SPA 翻页/切 tab 之后（实测）**：`div.search-all-list` 两个节点都消失，槽位 class 变成
`div.video-list-item.col_3...`（还可能叠加 `to_hide_xs` / `to_hide_md` / `to_hide_xl`）。

> 结论：**只锚 `.video-list` 及其 `> div`**。`.video-list-item` 只在 SPA 后才出现，`.search-all-list` 只存在于首屏 SSR。

### 2.2 单张卡片内部（实测 outerHTML 精简）

```
div.bili-video-card
├ div.bili-video-card__skeleton.hide          ← 骨架屏，常驻但 .hide
└ div.bili-video-card__wrap
  ├ div.bili-video-card__no-interest           ← "不感兴趣"遮罩，display:none
  ├ a[href="//www.bilibili.com/video/BVxxxx/"]  target=_blank
  │ ├ div.bili-video-card__image
  │ │ ├ div.bili-video-card__image--wrap
  │ │ │ └ picture.v-img.bili-video-card__cover > source[srcset] + img[src][alt][loading=lazy]
  │ │ └ div.bili-video-card__mask
  │ │   └ div.bili-video-card__stats
  │ │     ├ div.bili-video-card__stats--left
  │ │     │ └ span.bili-video-card__stats--item  (svg.icon + span 数字) ×2  ← 播放 / 弹幕
  │ │     └ span.bili-video-card__stats__duration                        ← 时长 03:15
  │ └ div.bili-video-card__info
  │   └ div.bili-video-card__info--right
  │     ├ a > h3.bili-video-card__info--tit[title="…"]     ← 标题（title 属性=纯文本）
  │     └ div.bili-video-card__info--bottom
  │       └ a.bili-video-card__info--owner[href="//space.bilibili.com/{mid}"]
  │         ├ svg.bili-video-card__info--author-ico
  │         ├ span.bili-video-card__info--author          ← UP 名
  │         └ span.bili-video-card__info--date            ← " · 52分钟前"
```

补充实测：小卡里同一 BV 有 **2 个链接**（封面 a + 标题 a），所以 `.video-list .bili-video-card a[href*="/video/BV"]` 会翻倍（84 links / 42 卡）；去重要按 `BV` 号。

### 2.3 选择器清单（含验证状态）

| 目标 | 选择器 | 状态 | 备注 |
|---|---|---|---|
| 结果网格 | `.video-list` | **实测** | `/all` 与 `/video` 都在；首屏与 SPA 后都稳定 |
| 卡片槽位 | `.video-list > div` | **实测** | 42 个/页；SSR 与 SPA 后 class 不同，慎用 class 定位 |
| 卡片根 | `.video-list .bili-video-card` | **实测** | 最稳的单卡锚点 |
| 卡片内容层 | `.bili-video-card__wrap` | **实测** | 内部未被 `<a>` 包裹的判断入口 |
| 视频链接 | `.bili-video-card__image` 的父 `a[href*="/video/BV"]` | **实测** | 广告卡未必是 BV 链接（未验证） |
| 封面图 | `.bili-video-card__cover img` / `picture[srcset]` | **实测** | `!web-search-common-cover` 是固定 URL 后缀模板 |
| 封面浮层 | `.bili-video-card__mask`、`.bili-video-card__stats` | **实测** | 只在有 stats 时出现（`key:0` 分支） |
| 播放/弹幕数 | `.bili-video-card__stats--item span` | **实测** | 顺序：播放, 弹幕；`--stats__live` 是直播卡 |
| 时长 | `.bili-video-card__stats__duration` | **实测** | 广告卡无此节点 |
| 标题 | `.bili-video-card__info--tit[title]` | **实测** | 取 `title` 属性比 `textContent` 干净（无高亮 `<em>`） |
| UP 名 | `.bili-video-card__info--author` | **实测** | 广告卡此处是"广告主名"（代码） |
| 发布时间 | `.bili-video-card__info--date` | **实测** | **广告卡缺失**，可直接当判据 |
| 广告角标（封面） | `.bili-video-card__stats--ad` | **代码+截图** | 文案 `广告` 或火箭图标，见 §4 |
| 广告图标（信息区） | `.bili-video-card__info--ad`、`.bili-video-card__info--ad-creative` | **代码**（CSS 有对应规则） | 未在匿名会话中实测到 |
| 结果类型 tab | `.vui_tabs--nav-item`（active： `.vui_tabs--nav-item-active`） | **实测**（点击 LI 生效） | 文字在 `.vui_tabs--nav-text` |
| 排序按钮 | `.search-condition-row > button.vui_button--tab` | **实测** | 用文本匹配（"综合排序"等），无独立语义 class |
| 更多筛选面板 | `.more-conditions.hide.ov_hidden` | **实测** | 需先点 `button.i_button_more` |
| 分页 | `.vui_pagenation`、`.vui_pagenation--btn-num`、`.vui_pagenation--btn-side`、`.vui_pagenation--extend` | **实测** | 数字按钮靠 `textContent` 匹配；当前页带 `vui_button--active-blue` |
| sticky 搜索头 | `.search-fixed-header.search-sticky-header` | **实测** | 与 `.search-header` 并存，注意别重复注入 UI |
| 页面主体 | `.search-page.search-page-all` | **实测** | SPA 后仍在 |
| 品牌广告位 | `.brand-ad-list` | **实测**（存在但空） | 内含 `brand-ad-desc` / `brand-ad-activity-cards`（代码） |
| 卡片骨架 | `.bili-video-card__skeleton.hide` | **实测** | 常驻，**不要**当成加载中信号 |
| 不感兴趣遮罩 | `.bili-video-card__no-interest` | **实测** | 常驻 `display:none` |

**不要依赖**（实测证明会变/无意义）：
- `div[data-v-8240d13b]`、`[data-v-720cae75]`、`[data-v-9d1fa57e]` 等 Vue scope id —— 每次发版重编即变；
- `.video-list-item`（首屏 SSR 没有）、`.search-all-list`（SPA 后消失）；
- 卡片数字下标（广告插入位置会变）。

---

## 3. 分页 / 换页机制（实测，和"无限滚动"的直觉相反）

| 观测项 | 值 | 方法 |
|---|---|---|
| 滚动到底后卡片数 | 42 → 42 → 42（无新增） | 连滚 5 次，每 2.5s 采样 |
| 页面高度 | 2349 恒定 | 同上 |
| 翻页控制 | `.vui_pagenation` 存在，数字 1–7 + `34` | DOM 采样 |
| 点击第 2 页后 | URL 变 `?vt=…&keyword=…&page=2&o=30`，**无整页 reload** | 翻页前 `window.__spaFlag='alive'`，翻页后仍可取到 |
| 翻页后旧节点复用 | 旧 42 个节点 **0 个存活**（`keptOldNodes: 0`） | 给节点挂 `__mk` 后翻页校验 |
| 翻页后 DOM 变化 | `.search-all-list` 消失；槽位加 `video-list-item` | class 快照 |
| 触发的接口 | `GET api.bilibili.com/x/web-interface/wbi/search/type?search_type=video&page=2&page_size=42&dynamic_offset=30&web_roll_page=1&…w_rid=…` | CDP Network 抓包 |

**衍生结论**：
- 首屏数据是 **SSR 直出**（首屏没有 `search/type` 请求，实测 `window.__cap` 里 0 条搜索接口），翻页才有 XHR。
- 每页 42 个槽位，但**只有 30 个可见**：第 31–42 个带 `to_hide_md`（36–41 还带 `to_hide_xl`），实测 `display:none`。这是 B 站为更宽视口预留的响应式节点，不是重复数据（42 个 BV 全唯一）。
- 因此"过滤/重排"必须处理 **隐藏节点**：绝不能按"可见数量"假设网格是满的，否则重排后会出现空洞或把同一条视频挤到别的行。

---

## 4. 广告 / 推广卡的特征差异

### 4.1 截图直接可见的差异（证据：截图裁剪）

| 特征 | 普通视频卡 | 广告卡（截图第 1 行第 3 格） |
|---|---|---|
| 封面左下 | ▶ 播放量 + 弹幕数 | **无**（mask 里没有 stats--left） |
| 封面右下 | 时长 `10:07` | **「广告」文字** |
| 标题下 | `UP 图标 + 作者名 · 2天前` | 只有标题 + 一个 `⋮`（反馈入口），**无作者名、无日期** |
| `⋮` 菜单 | 常规（不感兴趣等） | 「屏蔽广告（选择后将优化广告展示）」+ 恐怖血腥恶心/低俗擦边/粗制滥造/不想看该品牌/不想看该视频/内容不相关 + 我要投诉 + 我为什么会看到此广告 |

### 4.2 代码证据（线上 bundle `laputa-search/index-62470e53.js` + `index-e6c00d01.css`）

- 广告条目来自搜索接口返回项的 `biz_data.ad_content`，被归一化为：
  `{ is_ad:1, is_ad_loc, src_id:source_id, resource_id, ad_cb, creative_id }`
- 广告卡的可用字段：`title`、`jump_url`、`covers[0].url`、`ad_tag_style`、`adver_name`（→ 直接当 `author.name`）、`desc`、`feedback_panel`、`quality_infos`、`rcmd_reason_style`、`sales_type`、`pc_style`
- 封面角标渲染分支（决定 DOM 长相）：

  ```js
  // 封面右下角：普通卡是 duration，广告卡换成 stats--ad
  e.isNewStyleAd(e.info)
    ? span.bili-video-card__stats--ad [
        e.isNormalAd(e.info) ? <span>广告</span>          // 普通样式广告：文字"广告"
                             : <svg icon="homeicon/rocket_flat/1">  // 新样式：火箭图标
      ]
    : span.bili-video-card__stats__duration
  ```
- 信息区角标（标题前）：`div.bili-video-card__info--ad > svg[homeicon/ad/1]`；
  `type === AdCardType.video82` 时换成 `span.bili-video-card__info--ad-creative`（`homeicon/creative_ad/1`）。
- 关键判别式：**日期只在非广告时渲染**
  `!e.isAd(e.info) && e.info.pubdate ? span.bili-video-card__info--date : 空`
- CSS 佐证（`index-e6c00d01.css` 中有对应规则，且是"图标尺寸"而非文字块）：
  `.bili-video-card .bili-video-card__info--ad{margin-right:4px;width:calc(var(--subtitle-line-height)*2);height:var(--subtitle-line-height);color:var(--text3);display:inline-flex;pointer-events:none}`

### 4.3 给判据用的推荐组合（DOM 层，按可靠性排序）

1. 存在 `.bili-video-card__stats--ad` → 广告（封面角标，最直接）；
2. 存在 `.bili-video-card__info--ad` 或 `--ad-creative` → 广告；
3. **无 `.bili-video-card__info--date`** 且存在 `.bili-video-card__info--bottom` → 强嫌疑（实测普通卡 42/42 都有 date，广告 0）；
4. 有 `stats` 但只有 `stats--ad`、没有 `stats--left` → 广告；
5. 不要用"作者名像机构名/标题像卖课"这类语义启发式作唯一判据（会误杀正常带货视频）；也不要用 `a[href]` 域名判定（未验证）。

### 4.4 未在运行时抓到广告卡（重要限制）

两次独立匿名会话（关键词 `史家双璧`、`笔记本电脑`）均：广告角标 0、`ad_content` 0、抓包无 `cm.bilibili.com`。
→ 线上搜索信息流广告**基本只对登录态投放**（截图是登录态）。因此 §4.2 的类名属于**代码/CSS 证据**，§4.1 属于**截图证据**，两者互相校验但**没有 synthetic DOM 快照**。落地实现时应先写"检测到广告就隐藏"并加日志，在真实登录态下降级为"只隐藏带角标的卡"。

---

## 5. 布局稳定性事实（影响注入方案）

| 事实 | 数值/结论 |
|---|---|
| 网格布局 | `display:flex; flex-wrap:wrap`（实测 computed）→ **支持 `order` 属性重排，无需移动节点** |
| 卡宽 | 258px（视口 1418，容器 1291）→ 5 列/行 |
| 每页槽位 | 42，可见 30（12 个 `to_hide_*` 隐藏） |
| 卡片高度 | 随标题行数 1–2 行变化，行高由 `mb_x40` 撑开 → 重排不改变高度，**不会导致布局抖动** |
| 翻页 | Vue 组件全量替换 42 个槽位节点（`keptOldNodes=0`） |
| 列表容器生命周期 | 首屏 SSR 节点被 hydration 接管；SPA 翻页后 `.search-all-list` 消失，`.video-list` 保留 |
| 吸顶 | `.search-fixed-header` 在滚动时出现（top=1547 时为滚动状态），sticky 高 64 |
| 隐藏现有卡的方式 | B 站自己就用 `display:none`（`to_hide_*`）→ 插件沿用 `display:none` 与站点行为一致，无副作用 |

---

## 6. 注入与替换方案对比

### 方案 A：DOM 层过滤 + `order` 重排（推荐做 MVP）

做法：
1. `MutationObserver` 盯 `.search-page-all`（找不到时降级 `document.body`），`{childList:true, subtree:true}`，50–100ms debounce；同时监听 `history.pushState/replaceState` 与 `popstate`（SPA 翻页不会触发 observer 之外的可靠信号）。
2. 每次稳定后：取 `.video-list > div` 全量；对每个槽位读 `.bili-video-card` 提取 `BV / 标题(title 属性) / UP / date / 是否广告`；给广告槽位 `el.style.display='none'` 并打 `data-xsearch-hidden`；对剩余槽位按评分写 `el.style.order = N`。
3. 幂等：只写 `data-*` 与 `style`，不增删节点、不改 class，避免与 Vue diff 打架；重跑前先清掉自己写的 `order`。

优点：几乎不破坏站点布局与交互（hover 内联播放、稍后再看、埋点都在原节点上）；翻页/切 tab 自动重跑；实现量最小。
缺点：只能"重排/隐藏"，无法替换数据来源（还是要靠站点自己的结果集）；原始列表里可能根本没有用户要的结果 → 这时只能"降级提示"而不是"变出结果"。
稳定性影响：**低**。`display:none` 与 `order` 都是行内样式，站点重渲染会自然丢弃（自愈），不会留下脏状态。

### 方案 B：自行请求接口 + 整体自建列表

做法：隐藏 `.video-list`（`display:none`），在同一父容器下插入自己的列表容器，用自有数据渲染。
必须解决：`api.bilibili.com/x/web-interface/wbi/search/type` 的 **wbi 签名（`w_rid`/`wts`）+ `buvid`/`b_nut` 风控 ticket + `page_size=42 / dynamic_offset=30` 语义**、封面图 URL 模板（`@672w_378h_1c_!web-search-common-cover`）、以及站点交互复刻。
优点：真正能"换结果"（这是产品目标）；排序/过滤完全可控。
缺点：风控与签名是持续成本（会漂移、会 412）；站点分页条仍在操作被隐藏的原列表，出现"翻页了但看不到变化"的割裂感；自建列表的样式/层级/hover/懒加载/埋点都要自实现，且站点改版时**你的列表不会自动跟着变**（布局稳定性风险转移到自己身上）。
稳定性影响：**高**（对站点）→ 反过来对自己：**维护成本高**。

### 方案 C：混合（推荐二期形态）

- 保留 B 站网格与卡片组件，只接管"内容"：把可信检索结果按 `order` 插到最前，站点原有结果整体后移并折叠为"更多结果"；
- 需要**新增**卡片（原生结果里没有的）时，克隆一张 `.bili-video-card` 作为模板改字段（比自建 DOM 更容易跟随站点样式），但要在 `data-*` 上标记自建，observer 里跳过这些节点；
- 广告处理始终走方案 A 的三条判据。

### 结论

- 短期（可用）→ **A**：`display:none` 过滤 + `order` 重排 + MutationObserver/history 双监听。
- 长期（达成"替换搜索结果"目标）→ **C**：A 打底，接口侧只做"补数据"，不整页接管。
- 直接上 **B** 的主要风险不是技术，而是**风控与改版**：B 站前端发版频繁（本次已看到 SSR 与 SPA 两套 class），自建列表每次都要重新对齐。

---

## 7. 未验证 / 待确认（交给其他 lane 或下次实测）

1. **广告卡真实 DOM 快照**：登录态下按 §4.3 采集一次 `outerHTML`，确认 `stats--ad` 与 `info--ad` 的实际位置与文案（是"广告"文字还是图标）。
2. 广告卡的 `a[href]` 形态：是 `//www.bilibili.com/video/BV…` 还是外链/`cm.bilibili.com` 中转（决定能否用 href 兜底）。
3. `brand-ad-list` 有内容时（命中品牌词，如大促词）内部结构 —— 现在只有代码里的 `brand-ad-desc` / `brand-ad-activity-cards`。
4. 番剧/影视/专栏/用户 tab 的卡片组件（不同组件，选择器不同），以及这些 tab 是否也有信息流广告。
5. 视口 ≥1600 时可见列数是否变 6（本次 42=6×7 的整除关系暗示如此），以及 `to_hide_*` 断点具体像素值（外部样式表跨域，`cssRules` 读不到）。
6. 移动/窄屏布局是否改用滚动加载（`web_roll_page=1` 参数暗示存在该模式，但桌面 `/all` 走分页）。
7. `window.__pinia` 存在但 `state.value` 拿不到内容（实测 `no state`），"读 store 取结果"这条路不确定可用。

---

## 8. 复现方法（本笔记所有"实测"的来源）

无头浏览器 + CDP（不装依赖，Node 内置 `WebSocket`）：

1. 启 Chrome：`chrome --headless=new --remote-debugging-port=9334 --user-data-dir=<tmp> --window-size=1440,900 about:blank`
2. 连 `/json/list` 拿页面 target，`Page.navigate` 到
   `https://search.bilibili.com/all?keyword=%E5%8F%B2%E5%AE%B6%E5%8F%8C%E7%92%A7`
3. 等 9s，`Runtime.evaluate` 跑探针（选择器 / 计数 / `getComputedStyle` / `getBoundingClientRect`）
4. 交互探针：`[...document.querySelectorAll('.vui_pagenation--btn-num')].find(b=>b.textContent.trim()==='2').click()`，再对比节点存活率
5. 静态旁证：直接 `curl` SSR HTML（`bili-video-card` 1177 次、`广告` 0 次）、下载线上 bundle 与 CSS 查类名

相关脚本与原始输出（临时目录，可丢弃）：
`%TEMP%\cdp_bili3.js`、`%TEMP%\probes_[a-i].json`、`%TEMP%\laputa-search.js|css`、`%TEMP%\out_[a-i].json`。
