# MV3 工程约束笔记：Edge 扩展接管 B 站搜索结果页

> 范围：只记录工程/平台约束，不含排序算法与业务实现。
> 基准：Manifest V3（Chromium）。实测环境 2026-12-18，Windows + Edge（Chromium 内核）。
> 标注约定：`[实测]` 本次用 curl 抓的真实响应；`[文档]` 官方文档明示；`[未验证]` 需要装扩展或登录态才能确认。
> 关联分工：接口字段、页面结构、排序规则、同类方案在其他笔记里，本文只在必要处引用。

---

## 0. 结论速览（先看这 8 条）

1. **权限可以做到极小**：`permissions: ["storage"]` + `host_permissions: ["https://search.bilibili.com/*"]` 就能完成"在搜索页注入 + 读设置"。**不需要** `cookies`、`declarativeNetRequest`、`webRequest`、`tabs`、`activeTab`。
2. **不要在扩展 Service Worker 里直连 `api.bilibili.com`**。B 站风控对 `Origin: chrome-extension://<id>` 直接返回 **412 风控页**（本次实测，见 §2.2）。同一请求换成 `Origin: https://search.bilibili.com` 就是 `code:0` 正常数据。
3. **请求放在页面上下文（MAIN world）里发/截**。`api.bilibili.com` 对 `https://search.bilibili.com` 返回 `Access-Control-Allow-Origin` + `Allow-Credentials: true`（实测），页面上下文天然带 `Referer`、cookie（含 HttpOnly 的 `SESSDATA`）、`buvid3`、风控指纹，无需自己拼登录态。
4. **注入方式**：两条 manifest content_scripts，`run_at: "document_start"`，一条 `world: "MAIN"`（打补丁/发请求/读页面数据），一条 `world: "ISOLATED"`（UI + `chrome.*` API）。manifest 的 `world` 键要求 **Chrome/Edge ≥ 111**。
5. **CSP 不是阻碍**：B 站搜索页目前只发 `Content-Security-Policy-Report-Only`（实测），且扩展注入的内容脚本本来就不受页面 CSP 约束 `[文档]`。不要用 `<script src=chrome.runtime.getURL()>` 的老办法（那个才受页面 `script-src` 限制，还会向 `security.bilibili.com/csp_report` 上报）。
6. **存储**：设置放 `chrome.storage.sync`（总 100 KB、单项 8 KB、512 项、120 写/分、1800 写/时）；缓存/日志放 `storage.local`（默认 10 MB）；跨内容脚本的临时态放 `storage.session`（内存，默认只对 trusted context 开放）。全部设置塞一个 `settings` 键，控制在 8 KB 内。
7. **"整整页接管"（把 `search.bilibili.com` 重定向到扩展页面）风险最高**：页面变成 `chrome-extension://` origin 后所有 B 站接口都会带扩展 Origin → 412。推荐**同页 DOM 级接管**（隐藏原生列表 + 注入自己的结果区）。
8. **商店审核**：修改第三方页面本身不违规，但必须满足"单一用途 + 功能如实披露 + 最小权限 + 隐私政策/数据用途声明 + 不得植入广告或联盟链接 + 不得使用 B 站名称/Logo 暗示官方"。

---

## 1. 权限清单与最小化方案

### 1.1 需要的（最小集）

| 项 | 值 | 为什么 |
|---|---|---|
| `permissions` | `storage` | 存设置。唯一必须的 API 权限 |
| `host_permissions` | `https://search.bilibili.com/*` | 只覆盖要改的搜索页 |
| `content_scripts.matches` | `https://search.bilibili.com/*` | 注入点。**注意：`matches` 本身就会触发"读取和更改您在此网站上的所有数据"的安装警告，`host_permissions` 不是必须的** |
| `web_accessible_resources` | 空 | 用 `world: "MAIN"` 注入时不需要暴露任何资源 |

### 1.2 明确不需要的（附理由）

| 项 | 结论 | 理由 |
|---|---|---|
| `cookies` | **不需要** | 只有调用 `chrome.cookies.*` 才要。登录态由浏览器在请求里自动带，代码根本读不到 `SESSDATA` 也不需要读 |
| `declarativeNetRequest` | **不需要** | DNR 只能改 URL/请求头/拦截、**读不到响应体**，也无法基于响应内容决策 `[文档]`。本项目要的是响应体，DNR 用不上 |
| `webRequest`（观测型） | **不需要** | 同上，且 MV3 下阻塞式 webRequest 已对普通扩展关闭 `[文档]` |
| `tabs` | **不需要** | 只有读 `tab.url/title` 才要；`chrome.tabs.reload` 之类动作不需要 `tabs` 权限 |
| `scripting` | **可选** | 只有动态注入（`scripting.executeScript/registerContentScripts`）才需要。若全部走 manifest 静态注入，可不加 |
| `unlimitedStorage` | **不需要** | 设置量级远小于 100 KB |
| `api.bilibili.com` host 权限 | **先不要** | 走页面上下文请求就不需要（见 §2）。只有确定要 SW 直连时才加，代价是安装警告扩大 + 商店"权限深审"概率上升 |

### 1.3 可直接照抄的 manifest（骨架）

```json
{
  "manifest_version": 3,
  "name": "B站搜索净化（开发版）",
  "version": "0.1.0",
  "minimum_chrome_version": "111",
  "description": "按相关性重排 B 站搜索结果，过滤投流与推荐位。",
  "permissions": ["storage"],
  "host_permissions": ["https://search.bilibili.com/*"],
  "background": { "service_worker": "background.js", "type": "module" },
  "content_scripts": [
    {
      "matches": ["https://search.bilibili.com/*"],
      "run_at": "document_start",
      "world": "MAIN",
      "all_frames": false,
      "js": ["inject/page-hook.js"]
    },
    {
      "matches": ["https://search.bilibili.com/*"],
      "run_at": "document_start",
      "world": "ISOLATED",
      "all_frames": false,
      "js": ["content/main.js"],
      "css": ["content/overlay.css"]
    }
  ],
  "action": { "default_popup": "popup/index.html" }
}
```

要点：

- `minimum_chrome_version: "111"`：`content_scripts.world` 从 Chrome 111 起支持 `[文档]`。Edge 同期版本同样是 Chromium 111。若必须兼容 109/110，只能用 `scripting.executeScript({ world: "MAIN" })`（Chrome 95/102 起）动态注入，代码结构会变复杂。
- 两条 content script 都是 `document_start`：MAIN world 必须在页面自己的脚本执行前把 `fetch`/`XHR` 打上补丁，否则拦不到第一波请求。
- 只匹配 `search.bilibili.com`。**不要写 `https://*.bilibili.com/*`**，那是"接管全站"的权限面，审核和用户信任都会崩。
- 未来若要加 `api.bilibili.com`，建议用 `optional_host_permissions` 运行时申请，而不是塞进入装权限。

### 1.4 权限面与"用户可回收"

- MV3 的 host 权限用户可以随时改成"点击时"或"仅指定站点"。一旦被收回，**SW 里的跨域 fetch 会失效（CORS 豁免没了）**，但页面上下文的请求不受影响 —— 这又是一条选页面上下文的理由。
- 企业环境可能用 Edge `ExtensionSettings` / `Runtime_blocked_hosts` 整体禁掉扩展在 `bilibili.com` 上运行 `[文档]`，这是不可控的外部风险，做好降级（检测不到注入就什么都不做）。

---

## 2. 登录态与扩展内发请求

### 2.1 三条路线的实际表现

| 路线 | Cookie 是否带 | CORS | B 站风控 | 结论 |
|---|---|---|---|---|
| A. 扩展 SW `fetch(url, {credentials:"include"})` + `host_permissions` | 理论带（扩展对已授权主机被视为同站，`SameSite=Strict` 也能发 `[文档]`） | 有 host 权限时豁免 CORS | **大概率 412**（Origin 为 `chrome-extension://`，见 2.2） | **不用** |
| B. 内容脚本（ISOLATED）`fetch(..., {credentials:"include"})` | 以页面身份带，但需要显式 `credentials:"include"`（默认 `same-origin`，`search → api` 是跨 origin） | **受页面 CORS 约束**（Chrome 85 起内容脚本不再享受 host 权限豁免 `[文档]`）；实测 `api.bilibili.com` 对搜索页 origin 返回 `ACAO: https://search.bilibili.com`，**能过** | 正常 | 可用，但依赖 B 站愿意对搜索页放行 |
| C. MAIN world 里直接 `fetch`（等于页面自己的请求） | 由浏览器按页面规则处理（含 HttpOnly cookie） | 与页面自身请求完全一致（`Origin`/`Referer` 天然正确） | 正常 | **首选** |

### 2.2 关键实测证据（`[实测]` 2026-12-18）

请求：`GET https://api.bilibili.com/x/web-interface/wbi/search/type?search_type=video&keyword=test`，固定 UA + `Referer: https://search.bilibili.com/`，只改 `Origin`：

```
Origin: （不带）                              => 200  {"code":0,...}
Origin: https://search.bilibili.com           => 200  {"code":0,"message":"OK",...}
Origin: https://www.bilibili.com              => 200
Origin: https://evil.example.com              => 403
Origin: chrome-extension://abcdefghijklmnop…  => 412  （B 站"错误号: 412 / 触发安全风控策略"HTML 页）
```

同一 `https://search.bilibili.com` origin 的响应头（节选）：

```
Access-Control-Allow-Origin: https://search.bilibili.com
Access-Control-Allow-Credentials: true
Vary: Origin
Cross-Origin-Resource-Policy: cross-origin
```

结论与影响：

- 服务端**会回显**允许的网页 origin 并允许携带凭证 → 路线 B/C 可行；`chrome-extension://` 被明确拦（412），未知网页 origin 被拒（403）。
- 因此"**在扩展页面/SW 里直连接口**"这条路线的最大障碍不是 CORS，而是 B 站风控。若一定要走，备选是 DNR `modifyHeaders` 改写 `Origin`/`Referer` —— **本次未验证 DNR 是否作用于扩展自身发起的请求、也未验证改写后能否过风控**，不作为主方案。
- 页面自己也带 `buvid3`（`Set-Cookie: buvid3=...; domain=.bilibili.com`，实测无 `SameSite` 属性 → Chrome 默认按 `Lax`）。走页面上下文就完全不用管这件事。

### 2.3 Service Worker 里 fetch 的限制（即使不用也要知道）

- SW 生命周期：**30 秒无活动即终止**；单个事件处理超过 **5 分钟**被杀；**fetch 响应超过 30 秒未到**也会被判定超时 `[文档]`。B 站接口一般几百毫秒，问题不大，但大响应/慢网要设 `AbortController` 超时。
- SW 无 DOM、无 `localStorage`；要 `localStorage` 得开 offscreen document `[文档]`。
- 全局变量在休眠后丢失，状态必须落 `chrome.storage.*`。
- SW 里的 `fetch` 若不带 `credentials: "include"`，默认**不带 cookie**；而带上后又踩 §2.2 的 412。

### 2.4 推荐的请求形态（MAIN world，照抄改）

```js
// inject/page-hook.js  (world: MAIN, run_at: document_start)
const API = /\/x\/web-interface\/wbi\/search\/type/;

// 复用页面自己的请求：自动带 cookie / Referer / buvid，无需自己签名
async function search(keyword, page = 1) {
  const url = new URL("https://api.bilibili.com/x/web-interface/wbi/search/type");
  url.searchParams.set("search_type", "video");
  url.searchParams.set("keyword", keyword);
  url.searchParams.set("page", String(page));
  const res = await fetch(url, { credentials: "include" }); // 关键：跨 origin 必须显式 include
  return res.json();
}
```

注意：自己拼 URL 会绕开页面的 WBI 签名（`w_rid`/`wts`）。**本次实测未签名也返回 `code:0`**，但风控随时可能收紧；稳妥做法是"复用页面已发出的请求/响应"（§3.3），或由接口组提供签名实现。

---

## 3. 内容脚本：时机、世界、拦截

### 3.1 注入时机

- `document_start`：DOM 还没建完、页面脚本还没跑 → 唯一能保证"补丁先于页面逻辑"的时机。MAIN world 补丁**必须**用这个。
- `document_idle`：页面脚本可能已经发完第一波搜索请求，拦不到首屏。只适合纯 UI 注入。
- SPA 注意：`search.bilibili.com` 站内翻页/筛选靠 `history.pushState`，**不会重新触发内容脚本**，需要自己监听 `popstate` + 包一层 `history.pushState/replaceState`（MAIN world 里做），否则第二页开始补丁/重排都不生效。

### 3.2 世界选择

| | ISOLATED（默认） | MAIN |
|---|---|---|
| 能用 `chrome.*`（`storage`/`runtime`） | ✅ | ❌ |
| 能改页面 `window.fetch`/`XMLHttpRequest` | ❌（JS 对象隔离） | ✅ |
| 能读页面全局变量（`window.__pinia` 等） | ❌ | ✅ |
| 与页面共享 DOM | ✅ | ✅ |
| 受页面 CSP 限制 | 否 `[文档]` | 否（扩展 API 注入；但若用 `<script src>` 标签注入则受 `script-src` 限制） |

协作方式：MAIN world 用 `window.postMessage({__bsr: ...}, location.origin)` 抛数据，ISOLATED 用 `window.addEventListener("message", …)` 接（校验 `event.source === window` 和 `event.data.__bsr`）。ISOLATED ↔ SW 用 `chrome.runtime.sendMessage` / `connect`。

### 3.3 拦截页面自身 fetch/XHR 响应（推荐做法）

```js
// inject/page-hook.js —— 只做"监听并转发"，不改变页面行为
(() => {
  const TARGET = /\/x\/web-interface\/wbi\/search\/type/;
  const emit = (url, data) =>
    window.postMessage({ __bsr: "search-response", url, data }, location.origin);

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const p = origFetch.apply(this, arguments);
    if (TARGET.test(url)) {
      p.then((r) => r.clone().json().then((d) => emit(url, d)).catch(() => {}));
    }
    return p;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) {
    this.__bsrUrl = String(u);
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (TARGET.test(this.__bsrUrl || "")) {
      this.addEventListener("load", () => {
        try { emit(this.__bsrUrl, JSON.parse(this.responseText)); } catch {}
      });
    }
    return origSend.apply(this, arguments);
  };
})();
```

工程要点：

- 用 `r.clone()`，不要把响应体读掉，否则页面自己解析失败、列表直接空白（这是最容易踩的坑）。
- 只包装、不阻断。**不要 block 原生接口**（除非明确验证过页面在失败时仍能渲染），否则页面可能进入错误分支。
- `postMessage` 是不可信通道：页面脚本可伪造，ISOLATED 侧只当"数据草稿"，关键决策（是否启用、排序权重）仍以 `chrome.storage` 为准。
- 首屏数据可能来自服务端内联或 `window.__pinia`：本次抓 `https://search.bilibili.com/all?keyword=test` 的 HTML 里没有任何搜索结果 JSON（`wbi/search/type` 出现 0 次，`__pinia` 出现 1 次），说明结果基本是**客户端请求**渲染的 → 补丁能覆盖首屏。这一条与"页面结构"那一路的结论要对齐。

### 3.4 CSP 实况

搜索页响应头（实测）：

```
Content-Security-Policy-Report-Only: default-src 'self' data: blob: *.bilibili.com *.hdslb.com … ;
  script-src 'self' 'unsafe-inline' 'unsafe-eval' *.bilibili.com *.hdslb.com api.geetest.com static.geetest.com;
  report-uri https://security.bilibili.com/csp_report
```

- 是 **Report-Only**，不阻断，只会向 B 站上报违规。
- 即使将来变成强制 CSP，`world: "MAIN"` 的 manifest/`scripting` 注入也不受其约束 `[文档]`（扩展 API 注入）。
- **反例**：`<script src="chrome.runtime.getURL('x.js')">` 这种注入受 `script-src` 限制，且必须配 `web_accessible_resources`（等于把自己的脚本暴露给页面），还会触发 B 站 CSP 上报。不要用。

---

## 4. 存储：容量、配额、设置结构

### 4.1 配额（`[文档]` 官方参考）

| 区域 | 容量 | 其他限制 | 适用 |
|---|---|---|---|
| `storage.sync` | **102 400 B（100 KB）**，单键 **8 192 B**，最多 **512** 项 | 写操作 **120 次/分钟**、**1 800 次/小时** | 用户设置、开关、白/黑名单（小） |
| `storage.local` | **10 MB**（Chrome 114 起；113 及更早是 5 MB），`unlimitedStorage` 可解除 | 无写频率限制 | 结果缓存、调试日志、去重记录 |
| `storage.session` | 10 MB，**纯内存**，浏览器会话结束即失；默认仅 trusted context 可访问，内容脚本要 `setAccessLevel("TRUSTED_AND_UNTRUSTED_CONTEXTS")` | 扩展重载/更新后内容清空 `[未验证]` | 跨上下文临时态（如"某 tab 已重排"标记） |
| `storage.managed` | 只读，企业策略下发 | — | 本项目不用 |

补充：

- `storage` 在 ISOLATED 内容脚本里可直接用；MAIN world **用不了** `chrome.*`。
- `storage.local` 默认对内容脚本开放；`sync` 也默认开放（可用 `setAccessLevel` 收紧）。
- **`sync` 不要写敏感数据**（不加密）；B 站登录态一律不落盘。
- Edge 的 `storage.sync` 走 Edge 自己的账户同步链路，跨设备是否真的同步 **`[未验证]`**（不同账户/企业策略下可能退化成"仅本地"）。设置项丢了要能自愈 → 永远用"默认值 + 增量"合并，不要假设 `get` 一定有值。

### 4.2 设置结构建议（一个 `settings` 键，<8 KB）

```json
{
  "schema": 1,
  "enabled": true,
  "scope": { "types": ["video"], "onlyFirstPage": false },
  "filter": {
    "minDurationSec": 60,
    "maxAgeDays": 730,
    "blockUpIds": [],
    "blockKeywords": [],
    "hideAds": true,
    "hideRecommended": true
  },
  "rank": { "mode": "relevance", "weights": { "titleMatch": 3, "tagMatch": 2, "play": 1, "fresh": 1 } },
  "ui": { "layout": "replace", "showBadge": true, "showReason": false },
  "telemetry": { "enabled": false },
  "debug": false
}
```

工程约定：

- 键名固定 `settings`，`schema` 做迁移；其余键用前缀分区：`cache:<keyword>:<page>`（local）、`tab:<tabId>`（session）。
- 写入去抖（≥500 ms），批量 `set` 一次，避免撞 120 次/分钟。
- 内容脚本启动时 `storage.sync.get("settings")` → 缺字段用默认值补全（`sync` 可能因配额失败或新装设备为空）。
- 用户改设置后通过 `storage.onChanged` 广播到已打开页面（避免再走一遍 SW 转发）。

---

## 5. Edge 加载未打包扩展 + 开发期热重载

### 5.1 加载步骤（`[文档]` Microsoft Learn）

1. 地址栏输入 `edge://extensions/`（或 设置 → 扩展 → 管理扩展）。
2. 打开左侧/页面的 **"开发人员模式"** 开关。
3. 点 **"加载解压缩的扩展"**（Load unpacked）→ 选择**包含 `manifest.json` 的那一层目录**（不是仓库根目录）。
4. 加载成功后卡片出现在列表里；改代码后在该卡片点 **"重新加载"** 刷新。

命令行（固定 profile，方便自动化/多分支并行）：

```powershell
& "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" `
  --user-data-dir="$env:TEMP\bsr-profile" `
  --load-extension="D:\微信公众号\哔站搜索\dist" `
  --disable-extensions-except="D:\微信公众号\哔站搜索\dist"
```

- 用独立 `--user-data-dir`，否则会和你日常 Edge 的扩展/登录态互相干扰。
- **扩展 ID 由"未打包扩展的绝对路径"派生**，换目录/换机器 ID 就变 → `chrome.storage` 里的数据看起来"凭空消失"。开发期/多机协作建议在 manifest 里加固定的 `"key"`（公钥 Base64）把 ID 钉死。

### 5.2 热重载的现实情况

- Edge/Chrome **没有原生 HMR**。`edge://extensions` 的"重新加载"只重载扩展（SW + 扩展页面），**不会刷新已打开的 bilibili 标签页**；而 MAIN world 的补丁已经注入到旧文档里，**只能整页刷新才能彻底生效/撤销**。
- 现实中能接受的三种做法：
  1. **手动**：改代码 → 点扩展"重新加载" → `F5` 搜索页。最稳，适合调 MAIN world 逻辑。
  2. **半自动**：开发版里加一个 dev 钩子（`debug: true` 时）——ISOLATED 侧监听 `storage.onChanged` 或 `chrome.runtime.onMessage`，收到 `dev:reload` 就 `location.reload()`；再配一个 popup 按钮/快捷键。
  3. **框架自带**：WXT / CRXJS / Plasmo 的 dev 服务器 + WebSocket 自动重载。WXT 的行为是：manifest 变更 → `runtime.reload()`；HTML 变更 → `tabs.reload()`；内容脚本增删改 → 用 `scripting` 重新注册 `[文档]`。**注意**：它也无法清除"已注入旧文档的 MAIN world 补丁"，所以 MAIN world 脚本改动仍然要靠整页刷新。
- 调试：SW 在 `edge://extensions` 卡片点 "Service Worker" 打开 DevTools；内容脚本在页面 DevTools 的 Console 里选执行上下文（ISOLATED 会显示扩展名，MAIN 显示页面 origin），**两个上下文要分开看日志**。

---

## 6. 已知坑（按踩坑概率排序）

### 6.1 Service Worker 休眠

- 30 s 空闲终止、单事件 5 min、fetch 响应 30 s `[文档]`。别在 SW 里存状态；别用 `setInterval` 保活（会被判滥用）。
- 需要定时任务用 `chrome.alarms`，**最小周期 30 s 要 Chrome 120+**（更早版本最小 1 min）`[文档]`。
- 长连接保活：`chrome.runtime.connect` 端口（Chrome 114+ 持消息可续命）、WebSocket（Chrome 116+）`[文档]`。本项目其实不需要保活——重活都在页面里。

### 6.2 更新/重载后上下文失效

- 扩展更新或手动"重新加载"后，**已打开页面的旧内容脚本变成孤儿**：调 `chrome.runtime.sendMessage` 抛 `Extension context invalidated`，`chrome.storage` 调用直接抛错。
- 处理：所有 `chrome.*` 调用包 `try/catch`；入口先判 `chrome.runtime?.id`；捕获到失效就给页面挂一条"请刷新页面"的提示条；`port.onDisconnect` 时停止重试而不是死循环。
- SW 重启后端口全断：消息用 `sendMessage`（按需唤醒）优先，长连接只用于确实要持续的流。

### 6.3 外部请求被拒（Sentry 一类）

- MV3 **禁止远程代码**：不能从 CDN 引 Sentry，必须打包进产物；`<script src="https://...">` 会被商店判违规（`Blue Argon` 类拒绝）`[文档]`。
- 扩展页默认 CSP 是 `script-src 'self'; object-src 'self'`，**不限制 `connect-src`**；若你为了别的原因自定义 CSP，务必保留 `connect-src` 白名单，否则 Sentry 直接不通。
- Sentry ingest 的 CORS 实测 `access-control-allow-origin: *`（`[实测]` POST `o0.ingest.sentry.io` 带扩展 Origin 返回 200），因此**不需要**为 Sentry 加 `host_permissions`；但仍建议默认关闭遥测 + 明示开关（审核和隐私政策都要交代）。
- 内容脚本（尤其 MAIN world）里跑 Sentry SDK 会污染页面全局、且拿不到扩展上下文；只在 ISOLATED 与 SW 里上报，事件里手动带上 `contexts.extension = {version, tabId}`。
- 其他"外链被拒"的典型原因：没 host 权限又没 CORS 头；`http://` 混合内容；企业代理拦截。

### 6.4 商店审核对"修改第三方页面"的要求

Chrome Web Store（Edge Add-ons 基本同构）：

- **单一用途**：只能是"改善 B 站搜索结果"，不能顺带做别的事（去广告全家桶、下载器等）。
- **如实披露**：商品页 + 首次运行 UI 必须说明"会修改 bilibili.com 搜索页的展示内容"，不得伪装成 B 站官方。
- **最小权限**：`matches`/`host_permissions` 只到必要域名；过宽的 host 权限会进"权限深审"，审核时间从几天变几周。
- **用户数据**：读页面内容 + 上报遥测要写隐私政策，声明"不售卖、不用于广告、可随时关闭"；涉及把搜索词发到自有服务器时，必须单独取得同意。
- **禁止项**：植入/替换联盟（affiliate）链接与广告、混淆代码、把用户搜索词用于投放、使用 B 站商标/Logo 造成官方错觉。
- 现实风险：即使过审，B 站也可以向商店提投诉（商标/不正当竞争），所以产品文案里别出现"官方""去广告版 B 站"这类表述。

### 6.5 其它高频坑

| 坑 | 现象 | 处理 |
|---|---|---|
| 读了响应流没 clone | 页面列表空白、控制台 `body stream already read` | `res.clone()` |
| SPA 翻页不重新注入 | 第 2 页开始不生效 | 监 `popstate` + 包 `pushState` |
| 页面重渲染覆盖 DOM | 自己的结果区被清掉 | `MutationObserver` + 幂等重绘（记录自己的容器 id，别用 innerHTML 重建整块） |
| `run_at` 选晚 | 首屏拦不到 | MAIN 补丁必须 `document_start` |
| 在 MAIN world 用 `chrome.storage` | `chrome is not defined` | 走 `postMessage` 转 ISOLATED |
| `storage.sync` 写太频繁 | 报 `MAX_WRITE_OPERATIONS_PER_MINUTE` | 去抖 + 批量 |
| 无痕/隐私模式 | 扩展默认不在无痕下运行 | 不承诺无痕可用；`incognito` 不要开 |
| 扩展 ID 变化 | 设置"丢失" | manifest 加 `key` 固定 ID |
| `sync` 数据跨设备不一致 | 新设备读到空 | 默认值兜底 + schema 迁移 |

---

## 7. 版本差异与最低要求

| 特性 | 最低版本 | 说明 |
|---|---|---|
| `content_scripts.world: "MAIN"`（manifest） | **Chrome/Edge 111** | 本项目硬性下限。低于此版本需改 `scripting.executeScript({world:"MAIN"})` |
| `scripting.executeScript` + `ExecutionWorld` | Chrome 95/102（文档口径不一）`[未验证]` | 动态注入 MAIN world 的替代路径 |
| `chrome.storage.session` | Chrome 102 | 内存态，SW → 内容脚本传数据很方便 |
| `storage.local` 配额 5 MB → **10 MB** | Chrome 114 | 更早版本按 5 MB 规划 |
| SW 生命周期：API 调用重置计时器 | Chrome 110 | 更早版本只有"事件处理中"才续命 |
| SW 保活：`runtime.connect` 端口 | Chrome 114 | — |
| SW 保活：WebSocket | Chrome 116 | — |
| `chrome.alarms` 最小 30 s | Chrome 120 | 更早版本 1 min |
| DNR 安全动态规则上限 30 000 | Chrome 121 | 本项目不用 DNR |
| 阻塞式 `webRequest` | MV3 下对普通扩展不可用 | 只有企业策略/调试场景例外 |

> DNR / WebStore 政策到 2026 年仍在微调（如 2025 年的联盟链接政策），发布前以当时的官方政策页为准。

---

## 8. 待验证清单（谁验、怎么验）

1. **SW fetch 是否实际携带 `Origin: chrome-extension://<id>`** —— 装一个最小扩展，DevTools Network 看请求头。（本次只能证明"若带则 412"）
2. **DNR `modifyHeaders` 能否改写扩展自身请求的 `Origin`/`Referer`，改写后是否过风控** —— 决定"SW 直连"是否还有救。
3. **`SESSDATA` 的 `HttpOnly`/`SameSite` 实际值** —— 登录后看 DevTools Application → Cookies。（不影响页面上下文方案）
4. **搜索首屏数据来源**：纯客户端接口 vs 内联 JSON —— 与"页面结构"那一路对齐；本笔记只证明 HTML 里没有结果数据。
5. **页面用的是 `fetch` 还是 `XHR`** —— 决定补丁以哪个为主（两个都打最稳）。
6. **`storage.sync` 在 Edge 账户下的真实同步表现**。
7. **`minimum_chrome_version` 在 Edge 是否按 Chromium 版本号生效**。
8. **Sentry 在 MV3 SW 中的推荐初始化方式**（`@sentry/browser` vs `@sentry/core`）与体积影响。
9. **Edge Partner Center 是否强制填写权限用途说明**、当前审核时长。

---

## 9. 参考来源

- Chrome：Storage and cookies（扩展请求视为同站的条件、`document.cookie` 边界）—— https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies
- Chrome：Service Worker 生命周期（30 s / 5 min / 30 s fetch、各版本改进）—— https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle
- Chrome：`chrome.storage` 配额（sync 102400/8192/512/120/1800，local 10485760，session 10485760）—— https://developer.chrome.com/docs/extensions/reference/api/storage
- Chrome：`content_scripts` 清单（`run_at`、`world`）—— https://developer.chrome.com/docs/extensions/reference/manifest/content-scripts
- Chrome：`extensionTypes.ExecutionWorld`（Chrome 111+）—— https://developer.chrome.com/docs/extensions/reference/api/extensionTypes
- Chrome：`declarativeNetRequest`（改标头能力、规则上限）—— https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest
- Chromium：内容脚本跨域请求行为变更（Chrome 85 起失去 host 权限豁免）—— https://www.chromium.org/Home/chromium-security/extension-content-script-fetches/
- Microsoft Edge：CSP 与内容脚本（"页面 CSP 不作用于内容脚本"）—— https://learn.microsoft.com/en-us/microsoft-edge/extensions-chromium/store-policies/csp
- Microsoft Edge：旁加载扩展步骤 —— https://learn.microsoft.com/en-us/microsoft-edge/extensions/getting-started/extension-sideloading
- Microsoft Edge：开发者政策（单一用途、如实描述、权限最小化、用户数据）—— https://learn.microsoft.com/en-us/legal/microsoft-edge/extensions/developer-policies
- Chrome Web Store：MV3 远程代码违规排查 —— https://developer.chrome.com/docs/webstore/troubleshooting
- WXT：dev 模式的自动重载机制 —— https://wxt.dev/guide/resources/how-wxt-works
- 本次实测（2026-12-18）：`api.bilibili.com/x/web-interface/wbi/search/type` 在不同 `Origin` 下的 200/403/412；`search.bilibili.com` 的 `Content-Security-Policy-Report-Only` 头；Sentry ingest 的 `access-control-allow-origin: *`。
