# B 站搜索结果净化 · 同类方案调研笔记

> 调研日期：2026-12-18 ｜ 范围：只做调研，不写代码
> 证据标记：`[实测]` = 本次在本机抓取线上页面 / bundle / 源码确认；`[源码]` = 读项目源码确认；`[文档]` = 官方或项目文档；`[社区]` = 作者或用户陈述，未独立复现
> 相关笔记：[B站搜索页-页面结构笔记.md](./B站搜索页-页面结构笔记.md)（槽位与选择器）、[MV3工程约束-B站搜索接管插件.md](./MV3工程约束-B站搜索接管插件.md)（权限与请求形态）

---

## 0. 结论速览

1. 目前**没有**一个现成方案是「专治 B 站搜索页污染」的：最贴题的是油猴脚本 **bilibili-cleaner**（搜索页视频过滤 + 相关性阈值），其次是扩展 **BewlyCat**（整页重写搜索页 + 免 Cookie 搜索）。
2. 现有方案分三条技术路线：**DOM 过滤**（bilibili-cleaner、uBO/AdGuard）、**接口拦截**（bilibili-cleaner 只用于第 2 页起补数据）、**自建结果页**（BewlyCat）。没有谁做「接口拦截 + 重排后回灌」这种中间路线。
3. B 站自带筛选（排序 / 时长 / 分区 / 日期）能压掉**形态不匹配**的结果，但压不掉**营销动机**：广告位照旧出现在结果里，投流视频与普通卡片同构。
4. 首屏结果**不走搜索接口**（SSR + `window.__pinia`），任何拦截 `fetch` 的方案都抓不到第 1 页——这是所有方案最容易踩的坑。
5. 相关性过滤已经被验证「能做到但不完美」：bilibili-cleaner 作者直言第 2 页起 B 站本身就搜不出强相关结果，阈值拉满也只能减弱不能消除。
6. 对 Edge 插件：MVP 用 **DOM 卡片级过滤 + 免 Cookie 请求** 性价比最高；「自建结果页」能力最强但代价是 wbi 签名、风控、分页、与站内 UI 长期共存。

---

## 1. 先划清「要拦什么」

同一页结果里混着四种完全不同的东西，能用前端手段区分它们的程度差别很大：

| 类型 | 页面表现 | 前端可识别性 | 说明 |
|---|---|---|---|
| A 广告位（CPM / 品牌） | 卡片右下角带「广告」角标，点击跳 `gaoneng.bilibili.com/tetris/page/...&adtype=CPM` 或 `cm.bilibili.com` | **高**（角标 class + 外链域名） | `[实测]` 默认搜索页 50 张卡中 1 张 |
| B 运营位 | 「活动 / 品牌广告 / 游戏 / 赛事 / 相关搜索」等模块 | **高**（在 state 里是独立 `result_type`） | `card` / `operation_card` / `activity` / `web_game` / `star` / `esports` / `clustering_card` / `related_search` |
| C 个性化「相关」视频 | 无任何角标，与正常结果同构 | **低**（只能靠文本相关性打分） | 这是用户体感里「前排全是无关内容」的主体 |
| D 投流 / 买量视频 | 无角标，与正常结果同构 | **极低**（前端未暴露任何字段） | 平台侧买曝光，页面上刻意与自然结果同构；只能靠相关性/质量启发式间接压 |

结论：A、B 是「结构可判定」，C、D 是「语义判定」，必须两套判据分开设计，别指望一个 CSS 选择器全包。

---

## 2. 逐个方案的评估

### 2.1 bilibili-cleaner（油猴脚本，最贴题）

- 链接：<https://github.com/festoney8/bilibili-cleaner> ｜ 稳定版：<https://greasyfork.org/zh-CN/scripts/479861>
- 维护状态：`[实测]` v4.5.18（2026-12-14 发布），1.1k star，MIT，活跃；支持 Tampermonkey / Violentmonkey / ScriptCat（MV3 兼容）。

**拦截对象**

- 搜索页视频卡：时长、UP 主（含关键词）、BV 号、标题关键词、**相关性阈值**；另有标题白名单，白名单优先级高于黑名单。
- 搜索页 UP 主卡（`user-list`）、专栏搜索结果（作者黑白名单 + 关键词）。
- 页面净化：顶栏、侧栏、推荐搜索词等装饰元素。

**实现方式（源码级）**

`[源码]` [src/modules/filters/variety/video/pages/search.ts](https://github.com/festoney8/bilibili-cleaner/blob/dev/src/modules/filters/variety/video/pages/search.ts)

1. 遍历 `.video .bili-video-card`，用选择器取值（`.bili-video-card__info--tit`、`__info--author`、`__stats__duration`、`wrap > a` 的 href 取 BV），命中就隐藏元素。
2. 相关性打分的数据有**三条来源，按顺序兜底**：
   - 第 2 页起：hook `fetch` 响应，只认 `api.bilibili.com` + `/search/type` + `search_type=video`，把 `title/description/author/tag/hit_columns` 按 bvid 存进 Map；
   - 第 1 页：首屏不走接口，从 `window.__pinia.searchResponse.searchAllResponse.result` 里按 `result_type === 'video'` 取；
   - 兜底：读卡片自身的 Vue 实例 `el.querySelector('.bili-video-card').__VUE__[0].props.info`（字段结构与接口不同，作者是对象、无 tag）。
3. 打分规则：`hit_columns` 非空直接 100 分（说明搜索命中了字段）；否则用 bigram 覆盖率算 0~100；默认阈值 15，用户可调。

**已知的坑（多数由作者本人在 issue 中确认）**

- `[社区]` **首屏不是接口返回的**，纯接口拦截方案在第 1 页完全失效（issue #359）。
- `[社区]` 第 2 页起 B 站本身就只有弱相关结果：搜「塔菲 麦克风」时只含「麦克风」的结果与只含「塔菲」的结果在打分上无法区分，阈值 100 也挡不住（issue #359 评论）。
- `[社区]` 搜索页「无限滚动」是**灰度**功能（payload 里有 `display_option.is_search_page_grayed`），分页与连续滚动两套形态并存，过滤逻辑要能同时适配（issue #273）。
- `[源码]` 过滤是「隐藏」而非「移除」，被过滤的空位不会补新结果，容易出现一页只剩几条。
- 正则/白名单过激会导致大面积误伤（README 明确警告）；搜索页过滤与首页共享同一份全局关键词黑白名单，但开关分页面独立。

### 2.2 BewlyCat（浏览器扩展，BewlyBewly 的活跃 fork）

- 链接：<https://github.com/keleus/BewlyCat> ｜ Chrome 商店 `oopkfefbgecikmfbbapnlpjidoomhjpl` ｜ Edge 商店 `aaammfjdfifgnfnbflolojihjfhdploj`
- 维护状态：`[实测]` v1.8.7（2026-12-07），4.9k star，活跃；原版 **BewlyBewly 已于 2025-02 归档**（8.7k star，read-only）。

**拦截对象**

不是「过滤」而是**整页重写**：搜索页换成自己实现的 Vue 结果页，自带上限分页、类别 tab、排序/时长/日期/分区筛选、UP 主关系操作；并提供一个「去个性化搜索 + 登录/游客身份切换」开关。

**实现方式（源码级）**

- `[源码]` [src/constants/searchApi.ts](https://github.com/keleus/BewlyCat/blob/main/src/constants/searchApi.ts)：直接把站内接口参数抄成常量，走 `https://api.bilibili.com/x/web-interface/wbi/search/all/v2` 与 `/x/web-interface/wbi/search/type`，`page_size=42`（与线上 bundle 一致），参数含 `order / duration / pubtime_begin_s / pubtime_end_s / ad_resource / web_roll_page / web_location` 等。
- `[源码]` [src/background/utils.ts](https://github.com/keleus/BewlyCat/blob/main/src/background/utils.ts)：请求统一由 background 发出，`bewlyNoCookie ? 'omit' : configuredCredentials` —— **「去个性化」就是搜索请求不带 Cookie**（`credentials: 'omit'`）。
- `[源码]` [useSearchRequest.ts](https://github.com/keleus/BewlyCat/blob/main/src/contentScripts/views/SearchResults/composables/useSearchRequest.ts)：自己处理 `code !== 0`、风控（`isBilibiliRiskControl`）、AbortController 取消过期请求、`totalPages` 自己算。
- `[源码]` 目录 `src/contentScripts/views/SearchResults/` 下有 `Pagination.vue`、`components/DatePicker.vue`、`SearchVideoFilters.vue` 等，等于把搜索页全部前端逻辑重做一遍。

**已知的坑**

- `[社区]` **去个性化 ≠ 更相关**：有用户实测去掉登录态后个性化结果少了个性化污染，但整体不相关结果反而更多（issue #359 评论）。
- `[源码]` 必须自己实现 wbi 签名（`w_rid` / `wts`），且要处理 412 风控页（HTML 而非 JSON）。
- 未登录态会导致部分字段缺失（粉丝数、关注关系、评论数等），UI 需要降级分支。
- 扩展体积与维护成本高，且与站内路由、关键词输入框、SEO 落地页的兼容长期需要跟进。
- `[社区]` 这类重写页与站内其他脚本（如 bilibili-cleaner）互不兼容：作者明确「bewlycat 的搜索页是它自己写的全新页面，和 B 站搜索已经是两个不同网页」。

### 2.3 BewlyBewly（已归档，不适合作为依赖）

- 链接：<https://github.com/BewlyBewly/BewlyBewly> ｜ `[实测]` 2025-02-26 最后提交，仓库已 read-only。
- 只做界面重绘（首页/播放页），**不做搜索结果过滤**；因此对本项目只剩「工程结构参考」价值（vitesse-webext 模板、tabs 权限、Dark mode 适配）。
- 重要副作用：它会接管首页布局，与 bilibili-cleaner 的新版首页净化不兼容（README 有明确兼容性说明）。

### 2.4 Bilibili-Evolved

- 链接：<https://github.com/the1812/Bilibili-Evolved>（31k star，`[实测]` 2026-12-12 仍有提交）
- `[文档]` [组件清单](https://bilibili-evolved-doc.vercel.app/docs/user/features) 里只有「动态过滤器」「删除广告」「隐藏视频推荐」等，**没有搜索结果页的过滤/重排组件**；它的价值在于「组件化 + 设置存储 + 请求 hook + 样式注入」的成熟工程范式，可以照抄思路，不能直接复用功能。

### 2.5 小型油猴脚本（UP/关键词黑名单类）

- 「哔哩哔哩-屏蔽指定内容」<https://greasyfork.org/zh-CN/scripts/397669>（早期脚本，靠 DOM 遍历隐藏；`[社区]` 与「旧播放页」脚本存在存储冲突）
- 「B站屏蔽增强器」<https://greasyfork.org/zh-CN/scripts/461382>（按用户名/UID/标题模糊或正则、播放量/时长阈值屏蔽，附带一堆播放页增强；`[文档]` 小众软件有介绍）
- 共同点：全是**DOM 隐藏 + 本地黑名单**，无相关性计算、无接口调用；维护度低、更新滞后，适合做「用户自定义黑名单」的交互参考。

### 2.6 uBlock Origin / AdGuard 静态规则

- 对象：顶栏、首页横幅、播放页元素、直播礼物栏、伪装成视频卡片的广告、埋点脚本。
- 实现：纯 CSS 选择器隐藏（cosmetic filter），个别用 `$csp` / `+js()` 脚本注入。
- 现状：`[实测]` 第三方中文规则集 [hicircle/adblock-cn-filters](https://github.com/hicircle/adblock-cn-filters) 里针对 `search.bilibili.com` **只有一条**（隐藏顶栏），没有任何卡片级规则；`[社区]` 2025 年的规则分享（[AcFun 文章](https://www.acfun.cn/a/ac47189121)）也只覆盖 `[href*="cm.bilibili.com"]` 这类伪装广告与 `is-rcmd` 推荐卡，不针对搜索页。
- 能做到的极限写法（uBO）：

```
search.bilibili.com##.bili-video-card__wrap:has(.bili-video-card__stats--ad)
```

- 坑：
  - `:has()` 在 uBO 支持良好，AdGuard（尤其 MV3 Beta）对 `:has()` / 扩展选择器支持不完整，跨软件要写多套；
  - 只能靠「静态特征」判定，做不了相关性；误杀一整类 `.bili-video-card` 会连正常结果一起干掉；
  - 规则由第三方维护，B 站改类名就失效，且无法给用户「为什么被拦」的解释；
  - Chromium 全面 MV3 后，AdGuard 的拦截能力（尤其脚本注入）弱于 Firefox 版 uBO。

### 2.7 站内视频广告类（范围外，但要知道边界）

- BilibiliSponsorBlock（众包标注跳过「恰饭」片段）、VideoAdGuard（LLM 读字幕判断广告段）、BiliSkip（字幕 + LLM 标记进度条）——都作用于**播放页时间轴**，与搜索结果页无关。
- 风险提示：`[社区]` BilibiliSponsorBlock 曾因收到合规通知下架（[IT之家报道](http://m.toutiao.com/group/7716000168621752870/)）。做「修改平台展示」类工具时，这条是明确的外部风险信号。

---

## 3. 横向对比

| 方案 | 拦截对象 | 实现方式 | 是否处理首屏 | 能否补位/重排 | 维护状态 | 主要坑 |
|---|---|---|---|---|---|---|
| bilibili-cleaner | 搜索页卡片、UP 卡、专栏 | DOM 隐藏 + fetch hook 补数据 + `__pinia`/`__VUE__` 读数据 | 是（读 pinia） | 否（只隐藏） | 活跃 v4.5.18 | 首屏不走接口；第 2 页起弱相关；灰度无限滚动 |
| BewlyCat | 整页结果 | 自建 Vue 结果页 + background 调 wbi 接口 | 是（自己请求） | 是 | 活跃 v1.8.7 | wbi 签名、412 风控、未登录态字段缺失、与其他脚本不共存 |
| BewlyBewly | 仅界面 | 重绘 UI | 不涉及 | 否 | **已归档** | 与首页净化脚本冲突 |
| Bilibili-Evolved | 动态/首页 | 组件化 DOM | 不适用 | 否 | 活跃 | 无搜索页组件 |
| 屏蔽类油猴脚本 | UP/关键词 | DOM 隐藏 + 本地黑名单 | 是 | 否 | 低 | 误伤、无相关性 |
| uBO / AdGuard | 静态元素 | CSS 选择器 | 是 | 否 | 规则集维护 | 只能静态特征；`:has()` 跨软件不一 |

---

## 4. B 站自带搜索筛选参数能压掉多少

### 4.1 参数事实（`[实测]` 线上 bundle `laputa-search/index-62470e53.js`）

搜索页请求的参数对象（bundle 内 `U7` 函数生成，与 BewlyCat 抄的常量一致）：

```js
{
  __refresh__: true, _extra: '', context: '',
  page: 1, page_size: 42,
  order: '',                      // totalrank | click | pubdate | dm | stow | scores
  pubtime_begin_s: 0, pubtime_end_s: 0,   // 发布时间区间（秒级时间戳）
  duration: '',                   // 0 全部 | 1 <10min | 2 10-30 | 3 30-60 | 4 >60
  from_source: '', from_spmid: '333.337', platform: 'pc',
  highlight: 1, single_column: 0, keyword,
  ad_resource: '5646', source_tag: 3, web_roll_page: 1, web_location: 1430654
}
```

对应到页面 URL（实测 `&order=pubdate`、`&duration=2`、`&tids_1=201`、`&page=2` 均返回 200，但 SSR 与客户端渲染行为不一致，见 4.2）：

| 维度 | UI 文案 | URL 参数 | 效果边界 |
|---|---|---|---|
| 排序 | 综合排序 / 最多播放 / 最新发布 / 最多弹幕 / 最多收藏 | `order=totalrank/click/pubdate/dm/stow/scores` | `pubdate` 能显著提升时效性，但**不改变广告位** |
| 日期 | 全部日期 / 最近一天 / 最近一周 / 最近半年 / 自定义 | `pubtime_begin_s` + `pubtime_end_s` | 对「考古类」需求伤害大；营销稿多为近期，压不掉 |
| 时长 | 全部 / 10 分钟以下 / 10-30 / 30-60 / 60 以上 | `duration=0..4` | 对教程类很有效（能砍掉切片、短视频灌水），对投流长视频无效 |
| 分区 | 全部分区 / 动画 / 影视 / 游戏 / 兴趣 / 生活 / 轻小说 / 笔记 / 科技 | `tids`（页面用 `tids_1`/`tids_2`） | 选对分区能砍掉最大一坨跨区污染；选错直接搜不到 |
| 其他 | — | `page`、`page_size=42`、`single_column`、`highlight` | `single_column` 只是版式；`highlight` 影响标题里 `<em>` 高亮 |

### 4.2 实测到的三个硬事实

1. **筛选态的 SSR 不一致**：默认 URL 与 `tids_1=201` 的 HTML 里能直接数到 50 张 `.bili-video-card__wrap`；但加 `order=pubdate`、`duration=2` 后 HTML 里 **0 张卡**，结果由客户端再请求接口渲染。→ DOM 方案必须用 MutationObserver 等二次渲染，不能只在 `DOMContentLoaded` 跑一次。
2. **广告位不受任何筛选影响**：默认页 50 张卡中有 1 张带 `.bili-video-card__stats--ad` 的「广告」卡，链接为 `gaoneng.bilibili.com/tetris/page/?...&adtype=CPM`，页面里另有 4 处 gaoneng 链接与 2 处 `cm.bilibili.com`。换排序/时长不会让它消失。
3. **运营位是显式的**：首屏 payload 的 `result` 数组里除了 `video`，还有 `card` / `operation_card` / `activity` / `web_game` / `star` / `esports` / `clustering_card` / `related_search` 等空数组槽位，一旦命中非空即为运营投放，可程序化识别（本仓库另一条线的取样也印证了「每页固定约 1 条广告」的稳定规律，见 [数码教程类关键词-实测取样.md](./数码教程类关键词-实测取样.md)）。

### 4.3 结论：自带筛选能压掉多少

- **能压掉**：跨分区灌水、时长形态不匹配（切片/超短）、过期内容、低播放排序偏好——以及「你想找的是教程但平台给你推娱乐」这类**形态错配**。
- **压不掉**：CPM/品牌广告位（永远在）、运营活动卡、投流买量视频（与自然结果同构）、以及**语义不相关但形态完全正确**的视频（C 类污染的主体）。
- 因此：自带筛选值得做进产品（作为「一键收紧」预设 + 默认值），但**不能替代插件**，它最多把「明显无关」压掉一部分，压不掉用户抱怨的那一层。

---

## 5. 对「做一个 Edge 插件」最有参考价值的三种做法

### 做法 A：DOM 卡片级过滤（bilibili-cleaner 路线）

- **怎么做**：内容脚本 + MutationObserver 盯 `.bili-video-card__wrap` 列表；用「角标 / 外链域名 / result_type / 文本相关性」四类判据决定隐藏；判据配置化（改版只改选择器配置）。
- **优点**：改动最小、与站内 UI 零冲突、首屏立即可见、可做「为什么被过滤」的解释、不触碰 wbi 签名与风控。
- **缺点**：只能删不能补（过滤后列表变稀疏、可能出现一页只剩几条）；拿不到接口里的 `description/tag/hit_columns`，相关性只能靠标题+UP 名，精度低于接口数据（除非同时 hook 第 2 页起的接口，像 bilibili-cleaner 那样三路兜底）。
- **参考价值**：**必做**，是 MVP 的主干。

### 做法 B：自建结果页（BewlyCat 路线）

- **怎么做**：background/service worker 里自己调 `x/web-interface/wbi/search/{all,type}/v2`，自己签名、分页、渲染列表，再叠加排序与过滤。
- **优点**：能力上限最高——可以重排、可以补位（把 2~3 页结果合并后重排）、可以按相关性绝对排序、可以做「去个性化」。
- **缺点**：需要复刻 wbi（`w_rid`/`wts`/mixin key）、处理 412 风控与 HTML 错误页、处理未登录态字段缺失、`page_size=42` 与站内分页语义要对齐、与站内搜索框/路由/SEO 落地页共存；一旦 B 站改签名或参数，整页失效。BewlyCat 是 4.9k star 的项目在长期维护这条路，说明成本真实存在。
- **参考价值**：作为**二期**能力（先只借它的「多页合并补位」思路，不整体重写页面）。

### 做法 C：免 Cookie 请求 / 去个性化（BewlyCat 的 `bewlyNoCookie` 思路）

- **怎么做**：把搜索请求的 `credentials` 设为 `'omit'`（扩展里由 background 发请求时控制），得到不含登录画像的结果集合，再与登录态结果做交集/并集或直接替换。
- **优点**：改动极小，直击「按兴趣画像塞结果」这一条痛点；可与做法 A 叠加（免 Cookie 取数 + DOM 过滤展示）。
- **缺点**：`[社区]` 去个性化只是**去掉画像**，不保证更相关（实测有人「不相关结果更多」）；未登录态会丢关注/粉丝等字段；风控概率上升（无 Cookie 的请求更易触发 412）。
- **参考价值**：作为**可开关的实验特性**，默认关，用数据（本仓库评测方案里的相关性指标）决定是否默认开。

### 推荐组合

1. **MVP**：做法 A（DOM 过滤）+ 做法 C（免 Cookie 作为可选项）+ 自带筛选预设（`order=pubtime` 与 `duration` 的「一键收紧」）。
2. **二期**：借做法 B 的「接口取数 + 多页合并补位」，但**不重绘整页**——只把补位后的结果注入原生列表，降低与站内 UI 的耦合。
3. 明确不做：AdGuard/uBO 式纯规则（表达力不够）、照抄 BewlyBewly（已归档）、把「投流识别」当可控目标（前端无字段）。

---

## 6. 跨方案坑清单（按踩坑概率排序）

1. **首屏不走接口**：第 1 页结果在 `window.__pinia.searchResponse.searchAllResponse.result` 里，hook `fetch` 拿不到；兜底是卡片上的 `__VUE__[0].props.info`，但该字段结构随构建变化，不能作为唯一来源。
2. **筛选/分页触发二次渲染**：带 `order`/`duration` 的 URL 首屏 HTML 无卡片，必须等客户端请求完成；MutationObserver 要防抖并区分「自然加载」与「自己注入」。
3. **wbi 签名**：自建请求必须带 `w_rid` + `wts`（2023-03 起启用），并保持 `buvid3` 等 Cookie 与 `Referer`；否则 `-412`。
4. **412 / 风控页是 HTML**：`code !== 0` 之外还要判「返回体是不是 `<!DOCTYPE`」，否则会 JSON 解析崩溃（BewlyCat 就是这么处理的）。
5. **灰度形态并存**：无限滚动（`is_search_page_grayed`）与分页同时存在，两套 DOM 结构都要能识别。
6. **广告与正常卡片同构**：只有角标/外链可判；`.bili-video-card` 整类隐藏会误伤，必须用 `:has()` 或逐卡判角标。
7. **过滤造成稀疏**：只隐藏不补位会让一页只剩几条，用户感知是「插件坏了」；要么补位，要么显式提示「已过滤 N 条」。
8. **样式/脚本冲突**：BewlyBewly 接管首页布局、Bilibili-Evolved 接管顶栏、旧播放页脚本整体接管页面；注入类插件必须做「检测到 X 就降级」。
9. **选择器随构建 hash 变化**：类名带 `data-v-xxxx`、bundle 名带 hash，选择器要写成稳定前缀 + 结构判断，并留配置化逃生口。

---

## 7. 来源

**同类方案**

- [festoney8/bilibili-cleaner（GitHub）](https://github.com/festoney8/bilibili-cleaner) ｜ [Greasy Fork 479861](https://greasyfork.org/zh-CN/scripts/479861)
- bilibili-cleaner 搜索页过滤源码：<https://github.com/festoney8/bilibili-cleaner/blob/dev/src/modules/filters/variety/video/pages/search.ts>
- issue #359「过滤掉标题、简介、标签都不含搜索词的视频」：<https://github.com/festoney8/bilibili-cleaner/issues/359>
- issue #273「恢复搜索界面分页」：<https://github.com/festoney8/bilibili-cleaner/issues/273>
- PR #323「add user card detection in video search filter」：<https://github.com/festoney8/bilibili-cleaner/pull/323>
- [keleus/BewlyCat（GitHub）](https://github.com/keleus/BewlyCat) ｜ [Chrome 商店](https://chromewebstore.google.com/detail/oopkfefbgecikmfbbapnlpjidoomhjpl) ｜ [Edge 商店](https://microsoftedge.microsoft.com/addons/detail/bewlycat/aaammfjdfifgnfnbflolojihjfhdploj)
- BewlyCat 搜索参数常量：<https://github.com/keleus/BewlyCat/blob/main/src/constants/searchApi.ts>
- BewlyCat 请求层（`bewlyNoCookie` → `credentials: 'omit'`）：<https://github.com/keleus/BewlyCat/blob/main/src/background/utils.ts>
- BewlyCat 搜索请求状态与风控处理：<https://github.com/keleus/BewlyCat/blob/main/src/contentScripts/views/SearchResults/composables/useSearchRequest.ts>
- [BewlyBewly（已归档）](https://github.com/BewlyBewly/BewlyBewly)
- [the1812/Bilibili-Evolved](https://github.com/the1812/Bilibili-Evolved) ｜ [组件文档](https://bilibili-evolved-doc.vercel.app/docs/user/features)
- [哔哩哔哩-屏蔽指定内容（Greasy Fork 397669）](https://greasyfork.org/zh-CN/scripts/397669)
- [B站屏蔽增强器（Greasy Fork 461382）](https://greasyfork.org/zh-CN/scripts/461382) ｜ [小众软件介绍](https://www.appinn.com/bili-filter-tools/)

**广告过滤规则**

- [hicircle/adblock-cn-filters](https://github.com/hicircle/adblock-cn-filters)
- [2025 年针对 BiliBili 网页的静态拦截规则分享（AcFun）](https://www.acfun.cn/a/ac47189121)
- [AdGuard 过滤器机制说明](https://adguard.com/kb/general/ad-filtering/adguard-filters/)

**接口与参数**

- [bilibili-API-collect 搜索接口（镜像）](https://janson20.github.io/bilibili-api-collect-mirror/docs/search/search_request.html)
- [bilibili-API-collect WBI 签名（镜像）](https://janson20.github.io/bilibili-api-collect-mirror/docs/misc/sign/wbi.html)
- 线上搜索页 bundle（本次探测用）：`https://s1.hdslb.com/bfs/static/shanks/laputa-search/assets/index-62470e53.js`

**范围外但相关（合规风险提示）**

- [BilibiliSponsorBlock 下架报道（IT之家）](http://m.toutiao.com/group/7716000168621752870/)
- [VideoAdGuard](https://github.com/Warma10032/VideoAdGuard) ｜ [BiliSkip](https://biliskip.bakapiano.com/)
