# 雾港长夜 · 舞台侧 / 文本侧状态机同步 Bug 检查报告

> 审计对象：本地运行版本 `http://127.0.0.1:17836`（Covel 内核 v0.0.52 + 预构建 React 前端 + `server/plugins` 插件）
> 代码快照：**git HEAD `1f4aeb2`**（2026-12-09 18:04，"残留等待态不再静默拦截发送"）为行号基准，并按最新 **`1e5d9ec`**（18:08）复核关键结论（详见 §1 版本说明）
> 方法：静态阅读 + 内置前端 bundle 反查 DOM 语义 + 本机服务只读实测 + 只读 DB 查询 + 无头 Chrome 注入构造复现
> 详细分报告：`audit/server-execution-state.md`（服务端）、`audit/stage-text-sync.md`（舞台/文本）、`audit/repro-results.md`（实机复现）

---

## 0. 一句话结论

**舞台侧和文本侧并没有共享一套真正的"执行状态机"。**

- 文本侧的真实状态掌握在内置前端手里：执行中文本框**不禁用**（设计用于"插话/steer"），页面根节点已有权威状态 `html[data-turn] = idle|executing|waiting|error`；
- 舞台侧 `map.js` 却用三路不可靠信号自行推断"内核是否在生成"：一条**永远收不到消息**的 SSE、一个**语义正好相反**的 `input.disabled` 判据、一个会返回**上一回合终态**的 `/view` 轮询；再把推断结果通过 `html.wg-generating` 反过来锁文本侧和右栏，两套状态互相硬耦合。
- 结果就是用户看到的"侧与侧不同步"：该锁时解锁（重复发送/点了没反应）、该放时卡住（一直"内核正在生成剧情"），且新补丁（90f6903 / 6a16167 / 1f4aeb2）因为变量未赋值、提交信息与代码不符、回归测试只覆盖类名翻转，实际没有修掉根因。

最严重的两个直接故障：

1. **直发兜底必抛 `ReferenceError`**：`map.js:960`、`map.js:1048` 引用了全文件从未声明的 `hasAuthHeaders`（已在实机复现，栈：`ReferenceError: hasAuthHeaders is not defined at submitAction (map.js:960:5)`）。右栏选项/提示/自定义输入在"应用输入框暂时不可用"这一最常见路径上**静默失败**：等待提示消失，既不发送也不报错；地图/票据/比对按钮还会卡在 `disabled`。
2. **执行状态 SSE 主链路 100% 失效**：`map.js:217` 用 `EventSource.addEventListener("message", …)` 且只认 `execution.started/completed/*failed/^error$`；而服务端 `/api/events/stream` 发的是**命名帧** `event:<type>`（`subscribe.js:60-62,146-155`），且全局事件总线里**根本没有 `execution.*`**（只有 `turn.started` / 仅成功回合的 `turn.completed`）。这条"2→1 由 SSE 驱动"的设计自 `443bd90` 起就从未工作过。

> 上述两点已在审计期间最新提交 **`1e5d9ec`** 复核：`hasAuthHeaders` 仍未声明（读取点 `map.js:969/:1057`）、消息监听仍是 `"message"`（`map.js:217`）、只认 `execution.*`（`:229-233`）。见 §4.1 关于"直发绕过应用 DOM"的新风险。

---

## 1. 审计范围与版本

| 文件 | HEAD `1f4aeb2` 行数 | sha256（前 16 位） | 说明 |
|---|---|---|---|
| `server/web-dist/linzhou-map/map.js` | 2212 | `fe135d20c93b1882…` | 舞台/地图/右栏注入脚本，本报告行号基准 |
| `server/web-dist/linzhou-map/story-panel.js` | 372 | `c9135912dc005858…` | 右侧「现场记录」面板（第二套等待态） |
| `server/web-dist/linzhou-map/map.css` | 1554 | `3a8d560052be797a…` | `html.wg-generating` 双侧置灰规则（1498-1506） |
| `server/web-dist/assets/game-view-CesDEwBU.js` | 单行压缩 | — | 内置前端，用于确认 DOM 语义 |

**版本漂移说明（重要）**：审计期间，前端文件被外部进程连续修改并提交 **5 次**（`90f6903` → `6a16167` → `1f4aeb2` → `1e5d9ec`，其间还有未提交改动），脚本/日志/截图里已按版本分节标注。本报告默认行号以 **HEAD `1f4aeb2`** 基准填写（`map.js` 2212 行、`story-panel.js` 372 行），并在每节标注最新 `HEAD 1e5d9ec`（2026-12-09 18:08:40）的变化；写报告时（18:12+）工作树仍在变（`story-panel.js` 已移除 `wg:reset-generating` 派发、`map.css` 已去掉 `pointer-events:none`）。**若源码继续变动，按各条"位置"里的关键词复核即可，机制性结论不依赖行号。** 冻结副本：`audit/repro/pinned/`（含 `version-info-final.json`），快照基准：`玩家数据/tmp/head-snapshot/`。

**最新快照 `1e5d9ec` 的 3 个关键增量（已复核）**：
1. `submitAction()` 新增"已捕获鉴权头就一律直发 `/api/actions`"分支（`map.js:947-953`），不再点应用 DOM 发送键；
2. 该分支内补上了 `composerSendAt = Date.now()`（`map.js:949`）——但**仅直发分支**有，DOM 回退分支仍没有；
3. `hasAuthHeaders` **仍未声明**，只是读取点随改动移到 `map.js:969` / `:1057`（直发分支之前不可达时仍会执行到它们）。

---

## 2. 两侧状态机的真实拓扑

### 2.1 内置前端（权威事实，已在 bundle 中逐条核对）

- `document.documentElement[data-turn] ∈ idle | executing | waiting | error`：应用已经把**权威执行状态**写在 DOM 根节点上（来源：`executing / executionError / suspensions`）。
- **文本视图**（`viewMode !== 'stage'`）：`[data-testid="game-composer"]` 上有 `data-executing`；其中 `[data-testid="game-composer-input"]` 的 `disabled` **不包含 executing**（`disabled = composerDisabled || commandExecuting`）。执行中 placeholder 变"插话给正在进行的回合…"，发送键 aria-label 由"发送"变"插话"，提交走 steer 接口——**执行中文本侧本来就可写、可发**。
- **舞台视图**：执行中以及"叙述还没读完"时，整个舞台决策区 `td` 组件 `if (!visible) return null`，**`[data-testid="stage-decision-input"]` 根本不在 DOM 里**；`visible = !executing && allRead`（`allRead` 依赖舞台打字机播放完，默认不自动播放，需玩家点击推进）。读完后输入框出现，且出现时 `executing` 已为 false。
- **两种视图只渲染其中一个**输入框（`viewMode === 'stage' && phase playing` 三目切换），不存在"两个输入框同时命中"的问题。

### 2.2 `map.js` 的 `composerState`（全局 `idle / generating`，驱动 `html.wg-generating`）

| 进入 generating | 位置 | 可用性 |
|---|---|---|
| 右栏选项/提示/自定义输入 | `story-panel.js:220` → `map.js:943 submitAction` | 可用，但真正发送在 2.5~6s 之后 |
| 场景热点 / 地图前往 / 票据 / 比对 | `map.js:1167-1175 / 1277-1282 / 1422-1432 / 1464-1475 / 1511-1522` | **无任何忙闲守卫**，生成中也能闯进 `submitAction` |
| 文本视图点应用发送键（捕获阶段 click） | `map.js:346-359` | 只覆盖"点击"；Enter 提交不触发 |
| DOM 观察 `input.disabled` | `map.js:286-310` | 舞台：执行中元素不存在；文本：永不 disabled → 判据几乎永不成立 |
| SSE `execution.started` | `map.js:228-229` | **死代码**（见 BUG-02） |

| 解除 generating | 位置 | 真实可用性 |
|---|---|---|
| SSE `execution.completed / *failed / ^error$` | `map.js:204-241` | **永不触发** |
| `/view.execution.state ∈ idle/completed/failed/interrupted/cancelled` | `map.js:247-284` | 唯一"权威"完成信号，但会把**上一回合终态**当本回合（BUG-03） |
| DOM"输入框可用" | `map.js:286-310`（`sawBusy ? 1 tick : waited>4000 && 2 ticks`） | 舞台几乎不触发；文本视图发送后约 4.5s **误判空闲**（BUG-04） |
| watchdog 120s | `map.js:315-324` | 要求输入框存在且 `!disabled` → 舞台执行中输入框不存在，**永不触发** |
| 右栏 `wg:reset-generating` | `map.js:328-330` ← `story-panel.js:224/312` | 右栏内容变化即无条件解锁（BUG-05） |
| 切换会话直赋 idle | `map.js:2044` | 绕过 `setComposerState`，计数变量残留 |

### 2.3 `story-panel` 的第二套等待态（`root.dataset.pending`）

- 进入 `setPending`（`story-panel.js:107-120`）：禁用右栏发送键 + 90s 兜底。
- 解除路径：① `update()` 内容签名变化 → `clearPending()` 且**无条件** `dispatch("wg:reset-generating")`（`:311-312`）；② 任何全局 `setComposerState("idle")` → `storyPanel.clearPending()`（`map.js:197-199`）；③ 发送失败；④ refresh 里的"输入框恢复可用 / 8s"兜底（`map.js:1989-2000`）；⑤ 90s 定时器。
- 两套状态**双向硬耦合**：全局 idle 强清右栏；右栏内容变化又反向把全局置 idle。任何一侧的错误信号都会同时解锁另一侧——所以本项目的表现不是"一侧卡住"，而更常见的是**两侧一起提前解锁**，或一侧先解锁（90s/8s/20s 定时器）。

---

## 3. 缺陷清单

> 严重度：P0 致命（直接导致玩家可感知的发送/同步故障）→ P1 高（可稳定触发或构成主要根因）→ P2 中 → P3 低。
> 证据标【实测】= 本机真实环境/无头浏览器复现；【代码】= 代码路径可证；【推断】= 机制清晰但未构造实机样本。

### P0-1 ｜直发兜底引用未声明变量 `hasAuthHeaders`，静默抛 ReferenceError ｜P0

- **位置**：`server/web-dist/linzhou-map/map.js:960`、`:1048`（HEAD `1f4aeb2`）；最新 `1e5d9ec` 中为 `:969`、`:1057`。读的是**从未声明的裸标识符** `hasAuthHeaders`（全文件/整个 `web-dist` 无任何声明；只有 `capturedAuthHeaders`，见 `:146-178`；最新提交另加调试钩子 `window.__wgAuthCaptured` 在 `:152`）。
- **最新版本可触发性**：`1e5d9ec` 的"已捕获鉴权头就直发"分支（`map.js:947-953`）会先短路，因此 `hasAuthHeaders` 只在 **尚未捕获到 `X-Provider-Keys` 等头**时才会被执行到（典型：进页面后第一次在舞台发送、或刚硬刷新还没发生过带鉴权头的应用请求、或应用写入走 DPoP/不同头名导致捕获失败）。此时仍是 6s 等待 → 空输入框/无发送键 → **抛 ReferenceError**。
- **证据**
  - 【实测·无头 Chrome】`audit/repro/logs/E1_missing-input.json`：
    `ReferenceError: hasAuthHeaders is not defined at submitAction (http://127.0.0.1:17836/linzhou-map/map.js:960:5) at async onChoose (map.js:2162:20) at async send (story-panel.js:223:16)`
  - 【实测】`audit/repro/logs/E3_no-send-button.json`：同样的错误，位置 `map.js:1048:5`（找不到发送键的分支）。
  - 【代码】`story-panel.js:221-226` 的 `try/catch { result = false }` 把异常吞掉 → 玩家看到"等待提示消失、没有发送、也没有任何报错"。场景热点/地图/票据/比对是无 `catch` 的 async 点击回调 → unhandled rejection，且按钮 `disabled=true` 后不会复位。
- **触发条件**：`submitAction` 等 6s 后仍没有可用的舞台输入框（`:949-959`），或 1.5s 内找不到应用发送键（`:1047`）。而"执行中 / 打字机未读完 / 回合收尾卸载输入框 / 刷新后"恰好是舞台侧最常见的状态。
- **玩家可见影响**：右栏点选项、场景热点、地图"前往"、票据/比对/收取副本——全部可能"点了没反应"；部分按钮卡灰。
- **修法**：`const hasAuthHeaders = Object.keys(capturedAuthHeaders).length > 0;`（或改调用 `window.__wgAuthCaptured()`），并把两处分支改成"无鉴权头时明确提示 + 复位状态"；`submitAction` 外层加统一错误提示；各热点回调加 `try/finally` 复位按钮；上线前移除调试钩子。

### P0-2 ｜执行状态 SSE 主链路 100% 失效（帧名 + 事件类型双重不匹配）｜P0

- **位置**：客户端 `map.js:204-241`（`:217` `addEventListener("message")`、`:228-235` 判 `execution.*`）；服务端 `server/src/routes/api/subscribe.js:60-62,146-155`；事件协议 `server/node_modules/@covel/runtime/src/turn-executor/turn-runtime-helpers.js`（`emitSubEvent`）、`server/node_modules/@covel/shared/src/types/protocol.js`（`COVEL_EVENT_META`）。
- **证据**
  - 【代码】服务端逐帧 `stream.writeSSE({ id, event: deriveSseEventName(event), data })`，`deriveSseEventName = event.type`；总线上业务事件形态为 `{type:"event", topic, payload:{_subType:"turn.started",…}}`，`buildSubscriptionEvent` 把 `_subType` 提升为帧名 → 浏览器只会派发**命名事件**（`turn.started`、`ui.slot.changed`、`system.connected`…），不会派发 `message`。
  - 【实测】`audit/repro/logs/SSE_named-events.json` + Lead 直接抓流：帧形如
    `event: ui.slot.changed` / `event: system.connected`，无任何 `message` 帧。
  - 【代码+实测】`execution.started/completed` 只由 `actions.js:191-207` 的 `writeEvent` 写进**该次 POST /api/actions 自己的响应流**（`:462`、`:836`），`COVEL_EVENT_META` 里 `forwardToActionStream:false`；全局总线实测 1000 帧里**没有任何 `execution.*`**。
- **影响**：`sse-started/sse-done` 是死代码；`map.js:141` 注释宣称的"2→1 由服务端 SSE 驱动"从未存在。所有完成/失败判定退化为 `/view` 轮询与 DOM 猜测，后续 BUG-03/04/05/08 都被放大。
- **修法（二选一）**
  1. **首选**：改用应用已经暴露的权威 DOM `html[data-turn]`（MutationObserver + 低频兜底轮询），`executing/waiting/error/idle` 直接映射两态，两视图通用；
  2. 若坚持服务端事件：命名事件监听 `turn.started` / **统一终态** `turn.ended`（需服务端补，见 P1-5），并过滤 `origin=background`、校验 `turnId/requestId`。

### P1-3 ｜`/view` 把"上一回合终态"当作"本回合已结束"；真实窗口 1.7–5.5s；防抖变量从未赋值 ｜P1

- **位置**：`map.js:247-284`（`:257-276`，`:267` 读 `composerSendAt`）；`map.js:185`（声明）；服务端 `server/src/routes/api/actions/execution-recovery.js:41-100`、`actions.js:135-144,349,447,743-749,805-816`。
- **证据**
  - 【代码】`/view.execution` 只根据"最新 `turn.started` trace + 终态"或内存 `activeTurns` 判定，**没有"请求已接受/排队中"状态**；`registerActionRequest` 只写 `waitingRequests`，`/view` 完全不看它。新动作被接受后到 `beginTurn`（`actions.js:349`）之间，`/view` 返回的仍是上一回合的 `completed/failed/interrupted`，新会话首次则返回 `idle`。
  - 【实测·服务端】空闲时该窗口仅 22–38ms；但每个玩家回合后都有 `memory/extract` detached job（`settle` 预算 30s），下一个动作要等它释放锁——真实存档实测 "player commit → memory/extract commit" 间隔 **min≈1.7s / 中位≈3.4s / max≈5.5s（n=62）**；期间 `/view` 持续返回上一回合 `completed`（`audit/server-execution-state.md` §7；`玩家数据/tmp/db-probe10.js`、`poll-view-e87f5071.log`）。
  - 【实测·客户端】`audit/repro/logs/A_view-race.json`：8 轮发送中 `staleHits=1/8`，命中样本带上一回合 `turnId`；判定 `clientWouldResetGeneratingToIdle=true`（本轮用 `failed` 构造，`completed/failed/interrupted/idle` 走同一复位分支）。
  - 【代码】`1f4aeb2` 声称"发送后 2.5s 内不采信 idle"的防抖**实际无效**：`composerSendAt` 只在 `map.js:185` 声明、`:267` 读取，**全仓从未赋值** → `Date.now()-0>2500` 恒真；且 `state !== "idle"`（即 `completed/failed/interrupted`）时**第一次轮询就立即复位**（`:268`），正好覆盖"多轮之后"的场景。
  - 【最新 `1e5d9ec` 复核】直发分支补了 `composerSendAt = Date.now()`（`map.js:949`）：直发路径的 2.5s 内不会被复位，**但 2.5s 之后**的轮询仍会把 stale `completed/failed` 当作本回合结束；DOM 回退分支未赋值，仍恒真；`state !== "idle" 首次命中即解除`逻辑未改。
- **影响**：发送后 0–1.5s 内状态机可能被错误解除（`wg-generating` 消失、右栏 pending 被清、选项可点），玩家可再次发送 → 与服务端锁排队叠加成"同一句话开两回合 / 发了没反应 / 剧情跳一下"。
- **修法**：`/view.execution` 增加 `accepted/queued` 态并暴露 `requestId/turnId`；客户端记录发送时刻与本次预期的 turnId/requestId，只有"非本回合的终态"且带 id 匹配才允许解除；`idle` 至少"发送后 ≥2.5s 且连续两次"；`unknown` 要有兜底。

### P1-4 ｜DOM 忙闲判据系统性失真：舞台输入框执行中"不存在"，文本输入框执行中"可插话"｜P1

- **位置**：`map.js:286-310`（`:304` `waited > 4000 && composerIdleTicks >= 2`）、`:315-324`（watchdog 要求 `input && !input.disabled`）、`:1989-2000`（refresh 的 8s 兜底同样要求舞台输入框存在）；bundle 内 `stage` 视图 `if(!visible) return null`、文本 `disabled:s||g`。
- **证据**
  - 【代码】舞台 `stage-decision-input` 执行中/未读完时**整体不渲染** → `querySelector` 返回 null，`syncComposerFromDom` 直接 `return`：既不判忙也不判闲；watchdog 与 8s 兜底条件永远不成立（**可能永久卡 generating**，与注释"最长 2 分钟自愈"相反）。
  - 【代码】文本 `game-composer-input` 执行中**不 disabled**；`!input.disabled` 分支每 1.5s 记一次 idle → 发送后约 **4.5s** 就 `setComposerState("idle")`，而真实回合时长常见 8–17s（DB `durationMs`）→ 绝大多数回合都会在生成中途被文本侧判空闲，且此后 `/view` 轮询因 `!isGenerating()` 停止，**不会再纠正回来**。
  - 【代码】`map.css:1498-1506` 想置灰文本发送键的选择器是 `button[aria-label="发送"]`，但执行中该按钮 aria-label 已变成"插话" → **永不匹配**，"两侧发送键一起置灰"在文本侧未实现。最新工作树更把 `pointer-events:none` 整个删掉、只保留透明度变化（`map.css:1499-1504`），等于**放弃用 CSS 阻止生成中提交**。
- **影响**：舞台侧可能卡死；文本侧中途"假空闲"；切到舞台视图后显示可点选项（再叠加 BUG-01 静默失败或 BUG-03 重复发送）。
- **修法**：改用 `html[data-turn]` 或 `[data-testid="game-composer"][data-executing]`；把 steer 建模为 generating 的子状态；不把"输入框 enabled"当忙闲判据；看门狗不再依赖输入框存在。

### P1-5 ｜右栏"内容一提交就宣布可继续"，早于应用真正可发送 ｜P1

- **位置**：`story-panel.js:289-312`（`:311` `clearPending`、`:312` 无条件 `dispatch("wg:reset-generating")`）；`map.js:555-563`（`updateStoryPanel` 每 1.8s 调用）、`:328-330`。
- **证据**：【代码】服务端 commit 发生在 `execution.completed` 之前，而应用舞台输入框只在 `!executing && allRead` 时渲染，`allRead` 需玩家点完打字机（默认不自动播放）→ 右栏内容变化后数秒内应用仍不可写；右栏此时已 `clearPending` 并解除 CSS 封锁。玩家点选项 → `submitAction` 等 6s → 撞 BUG-01 → 静默失败（或修好 BUG-01 后变成排队重复提交）。
- **修法**：`update()` 只渲染，不 `dispatch/clearPending`；解锁条件统一为"应用可发送"（`data-turn=idle` 且输入框已出现/可用）。

### P1-6 ｜生成中仍有多个可提交入口，`submitAction` 无节流 ｜P1

- **位置**：`map.js:943-967`（入口无 `isGenerating()` 检查）；调用点 `:1167-1175 / 1277-1282 / 1422-1432 / 1464-1475 / 1511-1522`；CSS 只锁 `.wg-composer-send/.wg-choice/应用发送键`（`map.css:1498-1506`），场景热点、地图/票据/比对按钮均未锁。
- **证据**：【代码】【实测】生成中点场景热点/地图前往仍会进入 `submitAction`（等待 6s 后走 BUG-01）。写报告时最新工作树甚至把 `pointer-events:none` 也去掉了（只保留视觉变淡），使该路径更易触发。
- **修法**：所有提交入口收敛到一个 `sendAction()`，入口先检查权威忙状态并明确提示；或恢复生成期 `pointer-events:none`/`disabled`（不能只靠视觉变淡）。

### P1-7 ｜"UI idle 但服务端 running"：`/view` 只在 generating 时轮询，切会话不清计数 ｜P1

- **位置**：`map.js:247`（`if (!isGenerating() ...) return`）、`:2016-2069`（`mount` 切换会话，`:2044` 直赋 `composerState.state="idle"`）、`:331-343`（启动订阅只认 `wugang-changye-` 前缀）。
- **证据**：【代码】刷新页面/多标签打开同一正在生成的会话/应用内切到一个正在生成的会话/文本→舞台切换时，UI 从 idle 起步，SSE 死、`/view` 不查、DOM 又看不到输入框 → **无法发现服务端正在执行**；切换会话只清 `state`，`composerSawBusy/composerIdleTicks/composerIdleFromServer` 残留，下一轮可能用上一会话的证据立即判空闲。
- **修法**：启动/切会话/`visibilitychange` 恢复时**无条件**查一次权威状态；抽出 `resetComposerState()` 统一清零；`/view` 改为常驻低频轮询而非仅 generating。

### P1-8 ｜失败/中止回合没有任何终止信号；abort 被当 failed、abort-before-start 无记录 ｜P1

- **位置**：服务端 `server/node_modules/@covel/runtime/src/commit/commit-execution.js:42-44,102-117`（仅 committed 才发 `game/turn.completed`）；`server/src/routes/api/actions.js:781-793,836-902`（`turn.failed` 只写 trace、`error.occurred` 只写 action 流）；客户端 `map.js:228-236`。
- **证据**：【代码+实测回放】总线 1000 帧中 `turn.started 11、turn.completed 6`（5 个 player + 边界回合），**无 `turn.failed`、无 `error.occurred`**；而客户端认的 `/^error$/` 服务端根本不存在（实际叫 `error.occurred`），`/failed$/` 会错误命中 `runtime.failed`（单个 runtime 失败≠回合结束）。内置前端也调 `/view` 与之互补，但 `map.js` 拿不到 action 流（正常发送时读流的是内置前端）。
- **影响**：失败回合只能靠 DOM/`/view` 兜底；一旦两者失效就永久 generating；若改成监听总线，失败回合反而永远等不到终态。
- **修法**：服务端为**每个**回合发统一终态事件（`turn.ended`，含 `turnId/committed/abortReason/origin/requestId`），成功/失败/中止/abort-before-start 都发，并让 `/view` 与之一致。

### P1-9 ｜无 `requestId` 幂等：重复发送会真的开出两个回合 ｜P1

- **位置**：服务端 `actions.js:112,164,304-313`（`requestId` 只校验格式，`inputMessageId` 只对"已提交"消息去重）；`turn-control.js:4-23` 无查重；客户端直发 `map.js:868-882` 不带 `inputMessageId`。
- **证据**：【代码】并发 POST 不拒绝而是被 settled 锁**排队**（`settled-session-lock.js:92-128`，HTTP 200 + SSE 已开，客户端看不出被排队）；重复点击/防抖失效（BUG-03）/多标签/残留等待态放行（`story-panel.js` 1f4aeb2 的 20s 逻辑）任一命中 → 两个回合、两次扣费、玩家消息重复。
- **修法**：服务端按 `(sessionId, requestId)` 幂等窗口去重（重复返回 409/已有回合状态）；直发补 `inputMessageId`；`/view` 暴露排队信息。

### P2-10 ｜两套 FSM 双向硬耦合 + 4 个单边定时器（90s/8s/2min/20s），状态互相拖拽 ｜P2

- **位置**：`map.js:197-199,328-330,1989-2000,315-324`；`story-panel.js:119,311-312`；1f4aeb2 的 20s 残留等待放行（工作树中已被外部进程删除，方向仍在摇摆）。
- **证据**：【代码】全局 idle 强清右栏、右栏内容变化强清全局；90s/8s/20s/2min 四个定时器各管一段，出现"提示已完成但按钮仍灰/能点却失败"等矛盾。20s 自愈在长回合（>20s）下会鼓励重复提交（与 P1-9 叠加）。
- **最新工作树注记**：写报告时外部进程已把 `story-panel.js` 的 `wg:reset-generating` 派发删除、把 CSS 的 `pointer-events:none` 删除（`map.css:1499-1504`）。这去掉了"右栏内容一变就解锁全局"的路径（P1-5 的一部分），但**没有替代的权威解锁条件**——状态机仍只看 `/view` 与 DOM 猜测；同时"生成中点击不再被拦"让 P1-6/P1-9 的重复提交面更大。最终方案仍需统一权威状态源。
- **修法**：只保留**一个**权威状态源（`html[data-turn]` 或服务端 `turn.ended` + turnId），两套 UI 都从它派生；删除相互 dispatch/clear 与各自定时器。

### P2-11 ｜锁忙时 `/view` 返回 `running` 语义过宽、无 identity ｜P2

- **位置**：`server/src/routes/api/actions/execution-recovery.js:44-51`；`server/src/lib/session-lock.js:26-32`。
- **证据**：【代码】任何 sessionLock 持有者（session patch、事件 emit、快照、runtime job commit…）都会让 `/view` 报 `running` 且不带 `turnId`；客户端无法区分"我的回合在跑"和"别的写操作占锁"；Postgres 部署下锁池耗尽返回 `unknown`，客户端不处理 → 永远不复位。
- **修法**：锁忙返回 `{state:"running", kind:"lock", holder?}` 或 `unknown` 并给原因；`running` 优先取 `activeTurn`（带 turnId）。

### P2-12 ｜提交说明与实现不符 + 回归测试"假绿"，掩盖了本次缺陷 ｜P2（过程问题，但直接影响修 bug 效率）

- 证据（逐条对照）：
  - `6a16167` 称"有鉴权头时舞台发送最多等 2.5s 输入框，等不到立刻直发" → 代码 `map.js:951` 仍是 `Date.now()+6000`，**未改等待时长**。
  - `1f4aeb2` 称"无鉴权头时等待输入框 45s→6s" → 本来就是 6000，**无实质改动**；`b5b6025` 声称的"45s"从未实现。
  - `6a16167`/`1f4aeb2` 都称直发带鉴权头可用 → 实际两处引用**未定义变量**，直发路径不可达（P0-1）。
  - 提交里"p0-verify 88 passed / mock-* 通过"只覆盖类名翻转、点击计数等表面断言：`--mock-view-poll` 移除输入框后靠 `/view` 轮询把类名清掉即算通过，**并未断言 `submitAction` 是否抛错、是否真的发出请求**（本次 ReferenceError 正是被它掩盖）；`p0-verify` 没有任何 UI 状态机用例。
- **修法**：把本报告的复现路径纳入自动化：断言"SSE 分支能收到帧""无输入框时不会抛 ReferenceError""防止重复发送=1 个 `/api/actions`""断线/刷新后能对齐服务端状态"；修正提交说明。

### P2-13 ｜内容侧时序/来源错配（右栏与舞台"内容"不同步）｜P2

- `map.js:1939-2014` 用 6–9 个独立 HTTP（messages / guide / scene-stage×3 / quest / hints / explore）非原子拼装 `sceneState`，无 turnId 一致性校验；`readNarrative` 失败返回空串、`readPlugin` 404 返回 null → 签名瞬时变化会触发右栏解锁（P1-5），也可能渲染"新叙述+旧选项"。
- 右栏标题取 `scene-stage/stage/current.name`（地点名），应用舞台选项区取 `guide.scene`（模型场景短语）→ 同一时刻两个不同"场景名"（DB 实测"百乐门后台" vs "后台廊门将锁"）。
- 分支变体（branch-reply accepted）只写插件数据、不改 messages 表 → 右栏叙述可能仍是原稿；人物卡只取 `active-cast` 第一个 speaker，忽略 `direction.active` 焦点；`guide.prompts` 渲染不校验 `__turnId`，与服务端 hints 的校验口径不一致（旧选项风险）。【代码，机制清楚；DB 13/13 样本目前正常，未观察到实际错配】

### P3 低优先

1. **非前缀 sid 无 SSE**：`map.js:335-343` 启动订阅、`mount` 舞台判定都要求 `wugang-changye-` 前缀；实测非前缀页面 `EventSource` 数量 0（`audit/repro/logs/C_sid-gate.json`）。当前产品会话全部匹配前缀，属潜在回归（修好 P0-2 后影响会显现）。
2. **文本侧 Enter 提交不置 generating**（`map.js:346-359` 只捕获 click）；且执行中 CSS 选择器因 aria-label 由"发送"变"插话"不匹配（P1-4 已含）。
3. `cancelled` 状态服务端永不产生（`map.js:262` 白检查）；`unknown` 客户端不处理。
4. 调试钩子 `window.__wgAuthCaptured` 进入生产前端（`map.js:152`）。
5. 性能：生成期每 1.5s 调 `/view`（会 `buildSessionSnapshot` + `createExecution` + characterSchema，不轻），与每 1.8s 的 `refresh()`（约 9 个请求，其中 `/messages` 全量）叠加。
6. background/detached 回合在总线只发 `turn.started`、不发 `turn.completed`（实测 11 个 `turn.started` 中 6 个 background，全部无 completed）且 `turn.started` 不带 `origin/requestId` → 未来任何"监听 turn.started 置 generating"的修法都会永久卡住，必须先修服务端语义。

---

## 4. 复现证据索引（本机实测）

| 编号 | 复现内容 | 结果 | 证据文件 |
|---|---|---|---|
| E1 | 舞台视图下移除 `stage-decision-input` 后点右栏发送 | **实测抛 `ReferenceError: hasAuthHeaders is not defined` @ map.js:960**，被 `send()` 吞掉，无提示、无 `/api/actions` | `audit/repro/logs/E1_missing-input.json` |
| E3 | 保留输入框但移除其发送按钮后点右栏发送 | **实测同样 ReferenceError @ map.js:1048** | `audit/repro/logs/E3_no-send-button.json` |
| E2/E4 | 对照实验（挂/不挂同名全局 `hasAuthHeaders`） | 定义同名全局后行为改变 → 证明是**未声明裸全局** | `audit/repro/logs/E2_global-false.json`、`E4_global-true.json` |
| SSE | 直连 `/api/events/stream` 抓原始帧 | 实测 **31/31 命名帧、0 个 `message` 帧**；帧名如 `event: ui.slot.changed`；`execution.*` 不在转发白名单 | `audit/repro/logs/SSE_named-events.json` |
| A | 连续 8 轮发送，高频轮询 `/view` 记录状态 | **实测复现**：`staleHits=3/8`，命中时 `/view` 仍返回上一回合 `failed`（带上一回合 `turnId/requestId`），`t0→turn.started` 窗口 28–56ms（均值 41ms）；`map.js:254-264` 命中即置 idle | `audit/repro/logs/A_view-race.json` |
| B | 文本模式真实发送后观察输入框 disabled + 注入 `/view` 持续 running | **实测**：`game-composer-input.disabled` 全程 false，`game-composer[data-executing]` 快速失败窗口内为 false（发送键 disabled=true）；**注入构造**：输入框 enabled + `/view` 持续 running 时，约 **5.5s** 被 `waited>4000 && idleTicks>=2` 置回 idle；对照组 `disabled=true` 则 6.5s 内不误置 | `audit/repro/logs/B_dom-real-send.json`、`B_dom-injected-running.json`、`B_dom-injected-busy.json` |
| C | 非前缀 sid vs 正常 sid 页面 | **SSE 门槛实测成立**：非前缀 `EventSource`=0，正常=2；`/view` 门槛未运行时证实（伪造 sid 被应用重定向丢 sid），但代码上 `syncComposerFromServer` 无前缀判断、`mount()` 无条件写 session → 推断非前缀会话仍轮询 `/view` | `audit/repro/logs/C_sid-gate.json`、`C_prefix.json`、`C_nonprefix.json` |
| D | 冻结 `/view` 为 running 后真实写 `guide/message`，观察 `wg:reset-generating` | **注入构造复现**：写 guide 数据约 1.5s 后 `wg:reset-generating` 触发、`wg-generating` 翻 false、选项渲染，而 `/view` 仍 running → 回合未结束即被解除 | `audit/repro/logs/D_story-panel-reset.json`、`D_console.txt` |
| 服务端 | `/view` 状态集合、stale 窗口、settle 1.7–5.5s、总线帧统计 | 见分报告 §6/§7 | `audit/server-execution-state.md`、`玩家数据/tmp/db-probe10.js` 等 |

**正常项（已验证不构成缺陷）**：两视图只渲染一个输入框；`guide.__turnId` 与最后一条 assistant 消息 turnId 在 13 个有叙述的存档中全部一致；服务端成功路径 `turn.started` 顺序正确（问题在"接受→开始"窗口与失败终态）。

### 4.1 最新提交 `1e5d9ec` 带来的新风险（值得单独盯）

`1e5d9ec` 把发送改成"捕获到鉴权头就一律直发 `POST /api/actions`，不再写应用输入框/点应用发送键"。它绕开了 P0-1 的 DOM 分支，但也**绕开了内置前端自己的回合状态机**：

- 应用的 `executing`、舞台打字机推进、`stage-decision-input` 的出现时机、插话（steer）能力，原本由应用自己的 action 请求流驱动；
- 直发后应用只能通过它自己的 `/view` 初始化 + 总线事件（应用用自定义 SSE 解析器，能收 `ui.slot.changed`/`turn.*`）间接得知结果，**玩家消息也不再经过应用输入框提交**；
- 需要验证：直发后应用是否仍把 `executing` 置真、舞台是否照常弹出新叙述/选项/打字机；若应用不进入执行态，则"文本/舞台不一致"会换一种形式出现（舞台侧认为在生成、应用侧认为空闲），而且服务端 `requestId` 无幂等（P1-9）时更容易重复。
- 另外，直发分支只覆盖到"已捕获鉴权头"；第 1 次发送/捕获失败时仍走 DOM 分支，命中 `hasAuthHeaders`（P0-1）。

---

## 5. 建议修复顺序（最小可用 → 彻底）

1. **先止血 P0-1**：定义 `hasAuthHeaders`、修复两处分支、统一错误提示与按钮复位；移除调试钩子。这一步能让"点了没反应"立刻变成"有明确反馈"。
2. **状态机换权威源**：删除 `input.disabled` 推断与死 SSE 分支，统一读 `html[data-turn]`（MutationObserver + 1.5s 兜底），或按 `turn.started`/统一 `turn.ended` 的事件方案。两视图共用一份订阅，不再用前缀门槛。
3. **消除假 idle**：`/view` 增加 `accepted/queued`；客户端校验 turnId/requestId；`composerSendAt` 真正赋值；终态判定加"非本回合 + id 不匹配"过滤。
4. **右栏解耦**：`story-panel.update()` 只渲染；解锁条件与全局状态机统一；删除 90s/8s/20s 各自为政的定时器。
5. **入口收敛与幂等**：`submitAction/sendAction` 统一忙闲守卫；服务端 `(sessionId, requestId)` 幂等；直发补 `inputMessageId`；恢复生成期点击锁（disabled 或 pointer-events，不能只做视觉变淡）。
6. **服务端终态语义**：每回合统一 `turn.ended`（成功/失败/中止/abort-before-start，带 origin/requestId）；background 回合不发或带 origin；`/view` 与总线口径一致。
7. **回归测试**：把 E1/E3、SSE 命名帧、A 竞态、C 前缀、"防重复=1 请求"写进 `ui-preview`/`p0-verify` 的自动断言，避免"类名翻转即通过"。

---

## 6. 说明

- 本报告只做审计，未修改任何项目源码；`audit/repro/` 与 `audit/*.md` 为审计产物。
- 审计期间外部进程在持续改动并提交同一批文件（`90f6903`→`6a16167`→`1f4aeb2`→`1e5d9ec`，收尾时又有未提交改动），`audit/repro/**` 的一部分被外部提交一并扫入 `6a16167`/`1f4aeb2`；如需保持仓库干净，可在确认后把 `audit/` 移出或加入 `.gitignore`。
- 现有验证脚本结果（repro-runner 运行时）：`p0-verify` 88 pass、`pacing-verify` 30 pass、`guidance-verify` **1 fail**（既有回归："设置较大上限或无效值回退默认值时，不提前提示"，与本主题无关，但值得顺手修）。
- 分报告有更完整的状态机事实、行号与证据（含存在版本漂移的双版本标注），本报告为汇总与去重：
  - `audit/server-execution-state.md`（服务端执行状态机 / `/view` / SSE 契约，F-服务端-01..12）
  - `audit/stage-text-sync.md`（舞台/文本两侧状态与内容同步，F-舞台-01..17 + 工作树专项 G-1..3）
  - `audit/repro-results.md`（A–E 实机复现，脚本/日志/截图/固定版本快照）
