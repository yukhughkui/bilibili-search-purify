# B 站搜索结果接口 —— 数据来源、字段语义与污染特征（技术侦察）

> 侦察目标：搞清 `search.bilibili.com` 综合页与视频页的**真实数据来源**、签名机制、以及响应里能不能区分「广告 / 投流 / 商单 / 推荐插入」。
> 环境：Windows + curl 8.23 / Python 3.14，**匿名未登录**，2026-12-18 当天线上发版（搜索 SPA 入口 `index-62470e53.js`）。
> 证据分级：**实测** = 本次真实请求/真实响应；**代码** = 线上 bundle 里的请求构造与渲染分支；**未验证** = 拿不到或只在登录态成立。
> 关联笔记：[B站搜索页-页面结构笔记.md](./B站搜索页-页面结构笔记.md)（DOM/选择器）、[MV3工程约束-B站搜索接管插件.md](./MV3工程约束-B站搜索接管插件.md)（权限/注入/风控 Origin）。

---

## 0. 结论先行

1. **搜索页只有两个数据接口**：综合 tab 走 `GET /x/web-interface/wbi/search/all/v2`（服务端固定每页 20 条，`page_size` 传了也被忽略），视频 tab 走 `GET /x/web-interface/wbi/search/type?search_type=video`（每页 42 条）。两者都在 `api.bilibili.com`，都带 `web_location=1430654` 与 `ad_resource`（综合 `5646` / 视频 `5654`）。**[实测+代码]**
2. **WBI 签名（`w_rid`+`wts`）确实存在，但当前不是硬门槛**：完全不带 `w_rid` 也返回 `code:0` 正常数据；**带了错误的 `w_rid` 会被软拦截** —— HTTP 200、`code:0`、`data` 只剩 `{"v_voucher":"voucher_..."}`。这是本项目最容易踩的风控坑。**[实测]**
3. **`/all` 首屏是 SSR 直出**：HTML 里就有 42 张 `bili-video-card`（实测 `BV1GVygB8EhP` 与接口第 1 条一致），首屏结果不依赖搜索 XHR；`/video` tab 的 HTML 里 0 张卡，全靠 XHR。→ **在页面里拦响应只能覆盖「第二页起 + 视频 tab」，覆盖不了 `/all` 第一页。** **[实测]**
4. **响应里没有可用的广告布尔标记**。实测 18 个关键词、每词 20~42 条，**不存在** `is_ad` / `goto` / `is_union` / `is_ad_loc` 这类字段；`rec_reason` 恒 `""`、`rec_tags` 恒 `null`、`biz_data` 恒 `null`、`corner` 恒 `""`、`is_pay`/`is_charge_video`/`badgepay` 恒 `0/false`。**[实测]**
5. **广告只有一个可判定载体：`result` 里的 `brand_ad` 分组**（前端专门有一套 brand ad 卡片组件与 `spm=search.search-result.ad_card.*` 埋点）。本次 18 个关键词全部 `brand_ad: []`，匿名态抓不到，与页面结构笔记的结论一致：**信息流广告基本只对登录态投放**。**[实测为空 + 代码]**
6. **`is_union_video=1` 不是商单，是「联合投稿」**。用 `x/web-interface/view` 交叉验证：两条 `is_union_video=1` 的条目 `rights.is_cooperation=1` 且有 `staff[]`。**拿它当"推广"标记会误杀正常科普视频（例如漫士的傅里叶变换，210 万播放）。** **[实测]**
7. **真正污染前排的不是广告位，而是零播放的 SEO/带货矩阵视频**：`洗地机推荐` top20 里 **18 条播放 < 1000**、18 条是 30 天内发布；`打印机 家用` 17/20；`考研辅导` 第 1 条 68 播放、第 2 条 2 播放、第 3 条 0 播放。这些条目**没有任何接口标记**，只能靠行为特征（播放/互动/发布时间/UP 名是否等于关键词）识别。**[实测]**

---

## 1. 数据来源：两个接口 + 两个引导接口

### 1.1 引导：buvid 与 WBI key

```
GET https://api.bilibili.com/x/frontend/finger/spi
→ {"code":0,"data":{"b_3":"89AC23A6-...33101infoc","b_4":"A1DB4BD5-...=="}}
```
`b_3` / `b_4` 分别写入 cookie `buvid3` / `buvid4`（domain `.bilibili.com`）。实测**不写 cookie 也能拿到搜索结果**，但建议照做（页面自己就带）。

```
GET https://api.bilibili.com/x/web-interface/nav
→ {"code":-101,"message":"账号未登录","data":{"wbi_img":{
     "img_url":"https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
     "sub_url":"https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png"}}}
```
`code:-101` 未登录不影响取 key。key 就是文件名去掉 `.png`。

### 1.2 两个搜索接口

| 用途 | 路径 | 站点实际参数（实测/代码） |
|---|---|---|
| 综合 tab `/all` | `/x/web-interface/wbi/search/all/v2` | `keyword, page, page_size=42, web_location=1430654, order?, search_type?`；**`page_size` 实测被服务端忽略，恒返 20 条** |
| 视频 tab `/video` | `/x/web-interface/wbi/search/type` | `keyword, page, page_size=42, search_type=video, order, pubtime_begin_s, pubtime_end_s, duration, tids, dynamic_offset, web_roll_page=1, ad_resource=5654, web_location=1430654` |

前端请求构造（从 bundle 里抠出来的完整默认对象，**实测照抄可通**）：

```js
// U7()：综合/视频共用的默认参数
{ __refresh__: true, _extra: "", context: "", page: 1, page_size: 42, order: "",
  pubtime_begin_s: 0, pubtime_end_s: 0, duration: "", from_source: "", from_spmid: "333.337",
  platform: "pc", highlight: 1, single_column: 0, keyword, qv_id, ad_resource: "5646",
  source_tag: 3, gaia_vtoken }
// 视频页在默认对象上再覆盖：search_type:"video", ad_resource:"5654",
// dynamic_offset:0, web_roll_page:1, page_size:42(Kye)
```

另外 `ss()` 里还固定带 `category_id:""`、`from_source`（埋点来源）。注意：这套默认参数里的 `page_size:42` **只对 `search/type` 生效**，`search/all/v2` 会被服务端强制成 20。

### 1.3 代码里可见、本次没有实测的接口（不要当已确认）

`/x/web-interface/wbi/search/square`、`/x/web-interface/search/square`、`/x/web-interface/search/egg`、`/x/web-interface/suggest`、`/x/overseas/web/search/intervention`、`/x/web-interface/feedback/dislike`、`/x/kv-frontend/namespace/data`（A/B 配置）、`/x/article/metas`。

---

## 2. 分页语义

| 观测项 | 综合 tab `all/v2` | 视频 tab `type` |
|---|---|---|
| 默认 `page_size` | **固定 20**（服务端决定） | 42 |
| 传 42 是否生效 | **否**（实测仍 `pagesize:20`、`video` 组 20 条） | 是（实测 `pagesize:42`） |
| 实测 `numResults` / `numPages` | 1000 / 50 | 1000 / 24 |
| `next` 字段 | `2`（下一页页码） | `next` 存在 |
| 翻页参数 | `page=N` | `page=N` + `dynamic_offset`（首页 0，第 2 页 42/30）+ `web_roll_page=1` |
| 第 2 页是否返回不同内容 | — | 是（实测首条与末条都与第 1 页不同；未逐条比对重合率） |
| 上限 | `numResults` 硬顶 1000 → 深分页拿不到 | 同 |

补充：`is_hit_web_inf` 是前端决定"是否启用无限滚动"的开关（bundle 里 `infiniteState = is_hit_web_inf ? "ENABLED" : "DISABLED"`）；桌面 `/all` 实测仍走 `.vui_pagenation` 分页。

---

## 3. WBI 签名：完整可复现流程

### 3.1 算法（[实测] 已被本机脚本复现）

1. 取 `img_key = basename(img_url,".png")`、`sub_key = basename(sub_url,".png")`。
2. `raw = img_key + sub_key`，按 64 位混排表取前 32 位 → `mixin_key`：

```python
MIXIN = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,
         37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52]
mixin_key = "".join((img_key + sub_key)[i] for i in MIXIN)[:32]
```

3. 所有参数（含 `wts`）按 key 升序，值做 `encodeURIComponent`，拼成 `k=v&k=v`；**注意：空字符串也要参与拼接**（`_extra=`、`context=`、`duration=` 都在内）。
4. `w_rid = md5(query + mixin_key)`，`wts` 用**秒级**时间戳。
5. 最终 URL = 原子参数 + `wts` + `w_rid`（URL 里顺序无所谓，签名的是排序后的串）。

本次实测到的一组值（**会随日期轮换，仅作对照**）：

```
img_key : 7cd084941338484aae1ad9425b84077c
sub_key : 4932caff0ff746eab6f01bf08b70ac45
mixin   : ea1db124af3c7062474693fa704f4ff8
签名前串: __refresh__=true&_extra=&ad_resource=5654&context=&duration=&dynamic_offset=0&from_source=
         &from_spmid=333.337&highlight=1&keyword=%E5%85%89%E5%88%BB%E8%83%B6&order=&page=1&page_size=42
         &platform=pc&pubtime_begin_s=0&pubtime_end_s=0&search_type=video&single_column=0&source_tag=3
         &web_location=1430654&web_roll_page=1&wts=1797566947
w_rid   : 43c68200116f9d6c92d1752d368829ef
```

真实请求（视频 tab，42 条，`code:0`）：

```
GET https://api.bilibili.com/x/web-interface/wbi/search/type?keyword=%E5%85%89%E5%88%BB%E8%83%B6&page=1
    &page_size=42&search_type=video&web_location=1430654&__refresh__=true&_extra=&context=&order=
    &pubtime_begin_s=0&pubtime_end_s=0&duration=&from_source=&from_spmid=333.337&platform=pc
    &highlight=1&single_column=0&ad_resource=5654&source_tag=3&dynamic_offset=0&web_roll_page=1
    &wts=1797566947&w_rid=43c68200116f9d6c92d1752d368829ef
```

### 3.2 四个实测出来的关键事实

| 实验 | 结果 |
|---|---|
| 完全不带 `w_rid`/`wts`（甚至用非 wbi 路径 `/x/web-interface/search/type`） | **`code:0` + 20 条正常数据**（未传 page_size） → 当前签名不是硬门槛 |
| `w_rid` 是瞎填的（`deadbeef...`） | **HTTP 200 / `code:0`**，但 `data` 只剩 `{"v_voucher":"voucher_daf752c2-..."}` → 静默降级，**不报错、不给数据** |
| 参数里有空值但我漏签了（`_extra`/`context` 未参与 md5） | 同样掉 `v_voucher` → **空值必须参与签名**，这是最容易写错的一处 |
| 连发 12 个请求（无间隔） | 12/12 `code:0`，未触发限流（阈值未知） |

`v_voucher` 是 B 站 gaia 风控的"验证凭证"：前端拿到它之后会走人机验证再重放请求。bundle 里确实存在 `gaia` 相关调用与 `gaia_vtoken` 参数。

### 3.3 bundle 里的硬编码兜底 key（谨慎使用）

```js
new Vc({ encWbiKeys: { wbiImgKey: "76e91e21c4df4e16af9467fd6f3e1095",
                       wbiSubKey: "ddfca332d157450784b807c59cd7921e" } })
```
线上 bundle 自带一对 key 作为离线兜底。它与本次 `nav` 返回的 key **不同** → 已过期或按环境区分。仅作"`nav` 失败时"的降级猜测，**用前必须校验**。

---

## 4. 响应结构

`data` 顶层字段（`all/v2` 实测）：

```
seid, page, pagesize, next, numResults, numPages, suggest_keyword, rqt_type("search"),
exp_list{...}, is_hit_web_inf, egg_hit, pageinfo, top_tlist{...}, show_column,
show_module_list, app_display_option{is_search_page_grayed:0}, in_black_key, in_white_key,
result[], is_search_page_grayed
```

- `top_tlist` = 各 tab 的命中数：`{"video":1000,"bili_user":109,"article":1000,"movie":0,"bangumi":0,...}`（实测）。
- `show_module_list` = 该查询允许出现的分组：`["tips","brand_ad","esports","activity","web_game","card","media_bangumi","media_ft","bili_user","user","star","video"]`。
- `exp_list` = 灰度/实验开关（几十个 `"<数字>":true`），**同一关键词每次请求可能不同**，可用于复现实验差异，但不能当广告判据。
- `in_black_key` / `in_white_key` / `is_search_page_grayed`：本次 18 个词恒为 `0`，**未验证**其语义。

`result[]` 是按 `result_type` 分组的数组，分组即前端的模块枚举：

| result_type | 实测是否出现数据 | 说明 |
|---|---|---|
| `video` | 有（唯一有数据的组） | 自然结果视频卡 |
| `brand_ad` | **空** | 品牌/信息流广告位（见 §5.2） |
| `bili_user` / `user` | 偶有（`小米手机` → 1 条官方号） | 用户卡 |
| `media_bangumi` / `media_ft` | 空 | 番剧/影视 |
| `tips` / `esports` / `activity` / `web_game` / `card` | 空 | 提示条、赛事、活动、小游戏、专题卡 |

`search/type` 的 `data.result` 是**扁平数组**（没有 `result_type`，每条 `type:"video"`），别按 `all/v2` 的结构解析。

---

## 5. 字段清单与语义

### 5.1 视频条目字段（实测样本：`光刻胶` 第 1 条 `BV1GVygB8EhP`）

```json
{"type":"video","id":115569583983747,"aid":115569583983747,"bvid":"BV1GVygB8EhP",
 "title":"给芯片“印照片”的神奇胶水？<em class=\"keyword\">光刻胶</em>，到底有多关键？",
 "author":"科普中国","mid":92601724,"typeid":"201","typename":"科学科普",
 "play":13169,"video_review":1,"favorites":272,"like":482,"review":26,
 "duration":"2:6","pubdate":1763945040,"senddate":1763945041,
 "badgepay":false,"is_pay":0,"is_union_video":0,"is_charge_video":0,"is_intervene":0,
 "corner":"","cover":"","desc":"","rec_reason":"","rec_tags":null,"new_rec_tags":[],
 "biz_data":null,"spread_id":0,"card_status":0,"cny_flag":0,
 "hit_columns":["title","description"],"rank_index":1,"rank_offset":1,
 "tag":"胶水,芯片,照片,科普", ...}
```

| 字段 | 类型/实测值 | 语义（证据） | 能不能用来判定污染 |
|---|---|---|---|
| `type` | `"video"` | 卡片类型 | 否 |
| `bvid` / `aid` | `BV1GVygB8EhP` / 115569583983747 | 视频 id | 去重/关联必用 |
| `title` | 含 `<em class="keyword">` 高亮标签 | 标题，需自行 strip | 关键词命中率计算用 |
| `tag` | 逗号分隔字符串 | UP 自填标签（可被堆砌） | 弱信号 |
| `description` | 纯文本 | 简介 | 弱信号 |
| `mid` / `author` | 92601724 / 科普中国 | UP 主 | **强信号**（矩阵号名字常等于关键词） |
| `typeid` / `typename` | `"201"` / 科学科普 | 分区 | 相关性可用 |
| `play` | int | 播放量 | **强信号**（<1000 极可疑） |
| `video_review` / `danmaku` | int | 弹幕数 | 互动质量 |
| `favorites` / `like` / `review` | int | 收藏/点赞/评论 | 互动质量 |
| `duration` | `"2:6"` | 时长，`分:秒` | 过滤切片/搬运 |
| `pubdate` / `senddate` | unix 秒 | 发布/投稿时间 | **强信号**（+近 7 天 + 零播放 = 投流） |
| `hit_columns` | `["title","description"]` | 命中字段列表 | 相关性加权可用 |
| `rank_index` / `rank_offset` | 1 / 1 | 在本页的位置（广告占位时会跳号） | 原始排序参照 |
| `is_union_video` | `0`，少数 `1` | **联合投稿**，实测 `view.is_cooperation=1` 且 `staff[]` 非空 | **不能当广告**（会误杀） |
| `badgepay` | 恒 `false` | 疑似"付费/充电"角标（未验证） | 否（本次 0 命中） |
| `is_pay` | 恒 `0` | 付费稿件（未验证） | 否 |
| `is_charge_video` | 恒 `0` | 充电专属（未验证） | 否 |
| `is_intervene` | 恒 `0` | 疑似人工/运营干预位（未验证） | 待观察 |
| `corner` | 恒 `""` | 卡片角标文案（页面上"广告"角标可能来自这里，未观测到非空） | 待观察 |
| `rec_reason` | 恒 `""` | 前端会渲染成 `special-card-info-reason`（代码可见），即"推荐理由" | 待观察（本次全空） |
| `rec_tags` / `new_rec_tags` | `null` / `[]` | 推荐标签 | 待观察 |
| `biz_data` | 恒 `null` | 商业化数据；前端从 `biz_data.ad_content.extra.card` 取广告素材（代码） | **登录态下可能是唯一广告信号** |
| `spread_id` | 恒 `0` | 疑似投放/分发 id（未验证） | 待观察 |
| `card_status` / `cny_flag` | 恒 `0` | 未验证 | 否 |

**明确不存在于当前响应中的字段**（不要臆造）：`is_ad`、`is_ad_loc`、`goto`、`is_union`、`ad_info`、`business_info`、`rec_reason_style`、`cm_mark`。页面上的广告卡判定用的是**前端归一化后**的 `is_ad`（bundle 里 `biz_data.ad_content` → `{is_ad:1, is_ad_loc, src_id, resource_id, ad_cb, creative_id}`），**不是接口原始字段**。

### 5.2 广告分组 `brand_ad` 的字段形状（仅代码证据，本次全部为空）

前端 `brand_ad` 卡片读的是这些路径（`laputa-search` bundle）：

```
info.type                          // "brand_ad_154" 走 BrandPicAdCard（大图广告），其余走 brand-adver-card
info.bili_user.{mid, uname, official_verify.desc, is_live, room_id, relation}
info.bili_user.expand.is_power_up   // 充电专属角标
info.bili_user.expand.system_notice.{icon,bg_color,text_color,url}
info.card.adver.{adver_name, adver_logo, adver_desc, adver_page_url}
info.card.covers[]                  // 多图素材
info.card.videos[]                  // 附带视频
info.card.choose_button_list[].{text,jump_url}   // "预约/下载/购买/进入"
info.multi_ad_info[].{title,desc}
info.value.biz_data.ad_content.extra.card        // 另一种来源
埋点：spm = "search.search-result.ad_card.1" / ".4"
```

即：**`brand_ad` 条目结构完全不同于 `video` 条目**，用 `result_type` 分流即可，不需要逐字段猜。

---

## 6. 污染实测：商业词 vs 垂直词

采集方式同上（`all/v2`，`page_size=20`，匿名）。`play<1000` 与 `30 天内发布` 均按 top20 计。

| 关键词 | 类型 | 第 1 条（UP / 播放） | top20 中 play<1000 | top20 中 30 天内发布 |
|---|---|---|---|---|
| 洗地机推荐 | 商业·家电 | 洗地机推荐 / 28,350 | **18 / 20** | **18 / 20** |
| 打印机 家用 | 商业·数码 | 阿布达叔 / 216,459 | **17 / 20** | 17 / 20 |
| 考研辅导 | 商业·教育 | 可爱小研包 / **68** | 6 / 20 | 13 / 20 |
| 考研网课 全程班 | 商业·教育 | NaiLong研 / 1,120 | 7 / 20 | 9 / 20 |
| ChatGPT会员 | 商业·软件 | codex97 / 68,906 | 5 / 20 | 9 / 20 |
| 护肤品 推荐 | 商业·美妆 | 有调评测 / 592,311 | 3 / 20 | 5 / 20 |
| 降噪耳机 | 商业·数码 | 知音剑客 / 1,231,925 | 0 / 20 | 8 / 20 |
| 光刻胶 | 垂直·半导体 | 科普中国 / 13,169 | 5 / 20 | 8 / 20 |
| 傅里叶变换 | 垂直·数学 | 漫士沉思录 / 2,109,648 | 2 / 20 | 3 / 20 |
| 苏州园林纪录片 | 垂直·人文 | 隔壁刘同学Zzz / 461,413 | 2 / 20 | 1 / 20 |
| python 付费课程 | 垂直·编程 | 从零开始学Python / 146,741 | 0 / 20 | 1 / 20 |
| 降噪耳机 评测 | 商业·数码 | 知音剑客 / 51,614 | 1 / 20 | 12 / 20 |

### 6.1 被污染条目的具体特征（可直接复核的样本）

**A. 零播放 + 账号名就是关键词（投流/矩阵号，`洗地机推荐` top20 内 18 条）**

| bvid | 播放 | UP 名 | 发布 |
|---|---|---|---|
| `BV1XLmSzwE2p` | 0 | 牵着蜗牛u去旅y行 | 2026-12-16 |
| `BV1RjmQzuEfu` | 1 | 撞进云的怀里 | 2026-12-16 |
| `BV1KdmXzaEKP` | 0 | sjbboo362381 | 2026-12-16 |
| `BV1KAU8zYEt1` | 0 | 奈奈精选 | 2026-12-17 |

→ 特征组合：`play≈0` + `favorites/like/review≈0` + `pubdate` 是最近 1–3 天 + 标题里堆 `关键词 + 2026 + 选购攻略/避坑` + 简介为 `-` 或空。**接口没有任何标记**（`is_union_video=0`、`biz_data=null`、`spread_id=0`）。

**B. 机构/官方号买前排（`考研辅导` top3）**

| 位次 | bvid | 播放 | UP 名 | 标题 |
|---|---|---|---|---|
| 1 | `BV1ePmozXEaa` | 68 | 可爱小研包 | 郑州考研线下辅导机构，内行人筛出2家靠谱的 |
| 2 | 未记录 | 2 | 南开考研部落 | 27考研【南开大学】考点服务指南 |
| 3 | 未记录 | 0 | 莱硕东财考研 | 27年东财考研801经济学知识点讲解——序数效用论 |

浏览器实测（新开匿名会话）打开 `/video?keyword=考研辅导`，**前 5 条与该接口输出基本一致**，且页面上**没有任何"广告/推广"角标** → 证明这些是**自然结果排序被内容农场占位**，不是广告位投放。

**C. 垂直词也会被 SEO 内容挤占，但比例低**：`光刻胶` top20 有 5 条 <1000 播放，典型如「光刻胶在芯片制造中的应用」（科宁多元醇，83 播放）、「光刻胶国产替代突破的好消息一个接一个」（鹏华-会思考的芦苇，238 播放）、「光刻基础_第五集_对准与曝光」（秉火虫游，88 播放）—— 都是企业/材料号做的占位视频；`傅里叶变换`/`苏州园林纪录片` 则只有 1–2 条。

### 6.2 结论：污染的三种形态

| 形态 | 能否用接口字段识别 | 识别信号 |
|---|---|---|
| 品牌广告位（`brand_ad`） | **能**（`result_type==="brand_ad"`） | 但匿名态为空，需登录态验证 |
| 信息流广告卡（`biz_data.ad_content`） | 理论上能（`biz_data != null`） | 本次 0 命中，需登录态验证 |
| **SEO/投流矩阵视频**（用户感知的"前排全是垃圾"） | **不能** | 只能靠 `play/favorites/like/review` 与 `pubdate`、UP 名与关键词的相似度、标题堆词 |

---

## 7. 落地路径结论

**推荐：页面内 DOM 过滤 + `order` 重排为主，接口只做"补数据"，不做整页接管。**

理由（本次新增的技术依据）：

1. **`/all` 首屏是 SSR**：42 张卡直接写进 HTML（`BV1GVygB8EhP` 与接口第 1 条一致），页面结构笔记的 CDP 抓包也显示首屏没有 `search/type` 请求。→ **只靠拦 `fetch` 拿不到第一页**，而第一页恰好是污染最严重的部分。
2. **`/video` tab 是纯 XHR**：HTML 里 0 张卡。→ 这个 tab 可以做到"拿到原始响应再重排"，`/all` 不行。
3. **响应里没有可用的广告字段**（§5），所以"拦响应筛广告"的收益极低；广告位只占 `brand_ad` 一个分组，且匿名态为空。**DOM 层判广告更可靠**（页面结构笔记 §4.3：`.bili-video-card__stats--ad` / `--info--ad` / 缺 `--info--date`）。
4. 需要"变出原生列表里没有的结果"时，才在 **MAIN world** 自己签 WBI 调接口（§3），并且必须做：签名正确（含空值）、`v_voucher` 检测降级、`page_size<=42`、失败回退到"只用原生结果"。
5. **不要**在扩展 SW 里直连 `api.bilibili.com`：`Origin: chrome-extension://` 会 412（MV3 笔记 §2.2 实测）。本次补测 CORS：不带 Origin 时**没有** `Access-Control-Allow-Origin`；带 `Origin: https://search.bilibili.com` 才回显并允许凭证（`Vary: Origin`）。同时 `Access-Control-Expose-Headers` 里出现了 `x-bili-gaia-vvoucher`、`x-bili-gaia-param` —— **风控凭证也走响应头**，这是 `v_voucher` 属于 gaia 的旁证。

---

## 8. 风险清单

| 风险 | 表现 / 证据 | 应对 |
|---|---|---|
| **静默风控 `v_voucher`** | 错签名 → HTTP 200、`code:0`、`data.v_voucher`；本次实测必现（两种错法都复现） | 校验 `data.result` 是否存在；命中 `v_voucher` 立即停手并降级为 DOM 方案，**不要重试**（会升级到验证码） |
| 签名漂移 | key 每日轮换（本次 `7cd084...`，bundle 兜底 `76e91e...` 已不同）；mixin 表也可能变 | 每次启动先 `nav` 取 key；把 mixin 表做成可配置 |
| 时钟偏移 | `wts` 为秒级；偏移过大等同错签名 | 用本机时间即可，但设备时间错乱要能报错 |
| 频率 | 12 次连发 0 报错（阈值未知）；页面自身翻页节奏是"人工点击级" | ≤1 req/s、结果缓存、同关键词复用 |
| Origin 风控 | `chrome-extension://` → 412（MV3 笔记实测） | 请求只在页面上下文发 |
| 未登录差异 | 匿名态 `brand_ad`/`biz_data` 恒空；登录态未知 | 装扩展后在**自己账号**下复测 §5.2、§6.2 的两个信号 |
| 深分页不可得 | `numResults` 硬顶 1000（24–50 页） | 产品文案别承诺"全站检索" |
| 字段漂移 | 搜索 SPA 每次发版重新打包（本次 `index-62470e53.js`） | 解析字段做兼容兜底 + 版本日志；不要依赖 scope id |
| 合规 | 修改页面展示 ≠ 绕过广告/付费；不得转售数据、不得内置联盟链接 | 只做本地展示排序；不把搜索词发往自建服务器；商店文案不出现"官方/去广告" |

---

## 9. 未验证清单（下一轮补）

1. **登录态下 `brand_ad` 的真实 payload**：需要登录账号 + 命中投放词（大促词/品牌词），抓一次 `all/v2` 的 `result[].result_type==="brand_ad"` 原始 JSON。
2. **`biz_data` 非空样本**：本次 18 词 × 20 条全为 `null`，登录态下找一条信息流广告卡，确认 `biz_data.ad_content` 结构。
3. `is_intervene` / `spread_id` / `cny_flag` / `card_status` / `corner` / `rec_reason` 的非零场景语义（可能需要登录态或特定活动词）。
4. `is_hit_web_inf=true` 的触发条件（是否与结果条数 <42 相关）。
5. `/x/web-interface/wbi/search/square`、`/search/egg`、`/x/overseas/web/search/intervention` 的返回与用途。
6. 登录态下首屏是否仍有 SSR、广告卡是否进 SSR（决定 `/all` 第一页能否"拦响应"）。
7. `page_size` 上限（42 是否为硬顶，传 50 未被验证成功过）。
8. `app_display_option`、`in_black_key`/`in_white_key`、`is_search_page_grayed` 的语义。

---

## 10. 复现步骤（最小）

```text
1. GET https://api.bilibili.com/x/frontend/finger/spi      → 拿 b_3/b_4 当 buvid3/buvid4
2. GET https://api.bilibili.com/x/web-interface/nav        → 取 wbi_img.img_url / sub_url
3. 按 §3.1 算 mixin_key → 排序所有参数（含空值）→ md5 → w_rid
4. GET https://api.bilibili.com/x/web-interface/wbi/search/type?...
   header: User-Agent: <桌面 Chrome/Edge UA>；Referer: https://search.bilibili.com/
5. 判定：data.result 存在 = 成功；只有 data.v_voucher = 被风控
6. 对比：curl 'https://search.bilibili.com/all?keyword=<kw>' | grep -c 'bili-video-card__cover'
   → 42 说明首屏走 SSR（本次实测 42）
```

本次侦察用的临时脚本与原始响应在 `%TEMP%\bili_recon.py`、`%TEMP%\bili_test*.py`、`%TEMP%\bili_evidence\*.json`（可丢弃，未入库）。
