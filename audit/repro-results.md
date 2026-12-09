# 实机复现结果

> 任务：共享任务板 task-3（实机复现/验证"舞台/文本发送状态机不同步"）
> 执行人：repro-runner；执行时间：2026-12-09 17:49–18:12（Asia/Shanghai）
> 服务：http://127.0.0.1:17836（Covel v0.0.52，bootId `1095fe03-c4a8-4690-ba70-4df6f0b9847e`），未重启/未杀进程，未改项目源码。

## 摘要（每项一行）

- **A（/view 轮询竞态）→ 实测复现**：上一回合 `failed` 终态后发送新消息，8 轮中有 3 轮在高频 `/view` 轮询里抓到了仍返回**上一回合终态**的样本；`t0→turn.started` 窗口 28–56ms（均值 41ms），样本携带上一回合 `turnId/requestId`。`map.js:254-264` 对 `completed/failed/idle/interrupted` 统一 `setComposerState("idle")`，因此该窗口内客户端 1.5s 轮询一旦命中就会误复位（E1 里额外实测到客户端 poll 把 generating 置回 idle，而发送仍在等待）。
- **B（文本模式执行中输入框可用）→ 实测 + 注入构造**：真实文本模式发送后 `game-composer-input.disabled` 全程 `false`、`game-composer[data-executing]` 也一直是 `false`，而发送键 `disabled=true`；即 `syncComposerFromDom` 用 `input.disabled` 判断忙闲在文本模式失效。注入构造 `/view` 持续返回 `running`、输入框保持 enabled 时，`wg-generating` 在发送后约 **5.5s** 被 `syncComposerFromDom`（waited>4000 && idleTicks>=2）翻回 idle；对照组把输入框 `disabled=true` 后 6.5s 内不再误置 idle。
- **C（sid 前缀门槛）→ SSE 门槛实测成立；/view 门槛未能运行时证伪，静态看无门槛**：非 `wugang-changye-` 前缀页面 `EventSource` 构造数 = 0，真实前缀会话页 = 2；但该实验页面被应用重定向回 `/session`（sid 丢失），`/view` 轮询 0 次，无法运行时确认"非前缀会话会不会轮询 /view"；读代码 `syncComposerFromServer` 无前缀判断、`mount()` 无条件写 `sceneState.session`，因此推断有真实非前缀会话时会轮询。
- **D（storyPanel.update 无条件 reset）→ 注入构造复现**：`/view` 冻结为 `running`、已轮询到 2 次 running 后，真实写入 guide/message（`__turnId/recap/prompt1Text`），约 1.5s 后 `wg:reset-generating` 触发、`wg-generating` 翻 false、选项渲染出来，而注入的 `/view` 仍是 `running` → 回合未结束就被解除。
- **E（hasAuthHeaders ReferenceError）→ 实测复现**：E1 自然缺失输入框时 `ReferenceError: hasAuthHeaders is not defined at submitAction (map.js:960:5)`；E3 注入"有输入框但无可用发送键"时同错 at `map.js:1048:5`；`story-panel.js` 的 `send()` catch 吞掉异常 → 无任何错误提示、`/api/actions` POST 数 0。E2/E4 用 `window.hasAuthHeaders=false/true` 对照证明它是未声明的裸全局读取。

## 环境与时间

- 主机/时区：本机 Windows，Asia/Shanghai；Node = `runtime\node.exe`（v26，含 `node:sqlite`/`fetch`/`WebSocket`）。
- Chrome：`C:\Program Files\Google\Chrome\Application\chrome.exe`，headless。
  - 端口 9333 / `玩家数据\tmp\chrome-profile-repro`（B 使用；该实例同时被外部实验使用过，存在被其它 ui-preview 流程抢占 target 的风险）。
  - 端口 9444 / `玩家数据\tmp\chrome-profile-repro2`、`chrome-profile-repro3`（E/C/D 复核使用，隔离）。
- 无 llm key/llm.toml：真实回合在 `execution.started` 后很快以失败终止（`error.occurred`/`turn.completed committed:false`），`/view.execution.state=failed`。本报告用该真实失败路径测量窗口与终止路径；`completed` 终态本机不可构造（见"未完成/受限"）。
- 会话：全部为临时会话（`POST /api/sessions` 建，完成后尽量保留供复核；未修改玩家已有存档）。
- **审计期间工作树被外部持续改动**（不是本任务改动）：
  - `90f6903` 2026-12-09 17:48:21 fix(ui): 用服务端 execution.state 兜底结算状态机…
  - `6a16167` 18:00:23 fix(ui): 舞台侧第二轮发送不再被状态机拦住…
  - `1f4aeb2` 18:04:09 fix(ui): 残留等待态不再静默拦截发送…
  - `1e5d9ec` 18:08:40 fix(ui): 捕获鉴权头后发送一律走 /api/actions…（当前 HEAD）
  - 另有未提交改动与 `map.css`(18:06:47) 等；**各实验结果对应的文件版本见下节**。

## 版本基线（必须以版本为锚）

本任务在被审计期间前端文件被外部改动 4 次，因此先固定版本、再对结论标注版本。完整数据见 `audit/repro/pinned/version-info.json` 与 `audit/repro/pinned/version-info-final.json`，固定的被测副本：

| 文件 | sha256 | 大小 | mtime | 对应提交/阶段 |
|---|---|---|---|---|
| `map.js`（pinned/map.js） | `787d22e8ff4e4c5e22f1e347365459e150b1b53b116e9dd196014d70f186d23f` | 80451 | 17:56:52 | `90f6903` + 未提交防抖改动；**A、B、E 首次、SSE 实验**期间 |
| `story-panel.js`（pinned/story-panel.js） | `372acf899f5cfbc8bc47a9a10d71cd10adbe8f509ac1fe8bcac58d48cb7cb6d8` | 13090 | 17:54:47 | `90f6903` + 未提交改动 |
| `map.js`（pinned/map-1e5d9ec.js） | `2a70a25d0bdca5a85ef2c5fed48fe39c02667c5184b5306e5ebb394c6281cb50` | 80957 | 18:07:54 | 当前 HEAD `1e5d9ec`；**C、D 最终运行**期间 |
| `story-panel.js`（pinned/story-panel-1e5d9ec.js） | `53876d082a367bd63d11ad5fffabe36e5c9ab8238d6dd260f6d5ca2ab53fc613` | 13005 | 18:06:36 | 当前 HEAD `1e5d9ec` |
| `map.css` | `b033e90c4455bdae8def21a49c1f49e74e4046c5f4e70c7d6ccd1ced5199452c` | 40146 | 18:06:47 | 当前 HEAD |

当前 HEAD：`1e5d9ec4283ed46b557e4d465cd6b420d92644b8`（18:08:40）。脚本文件名、命令与原始日志：
- 原始日志统一在 `audit/repro/logs/*.json`；截图在 `audit/repro/*.png`。
- 复现脚本在 `audit/repro/*.mjs`；公共库 `audit/repro/lib.mjs`（HTTP/SSE + CDP，`WG_CDP_PORT` 可指定端口）。

## A /view 轮询竞态（实测）

- 脚本：`audit/repro/A_view-race.mjs`
- 命令：`runtime\node.exe audit\repro\A_view-race.mjs`
- 方法：建临时会话 → 一次失败 `start_session` 得到稳定 `failed` 终态 → 每轮先起 3 路约 5ms 间隔的高频 `/view` 轮询，记 `t0` 后 `POST /api/actions`（`send_message`）→ 事后只读查 `trace_events` 取本轮 `turn.started.created_at`，统计 `issuedAt>=t0 且 response<=startedAt` 的 `/view` 是否仍返回上一回合终态。
- 原始输出摘录（`audit/repro/logs/A_view-race.json`）：

```json
A aggregate: {"rounds":8,"totalStaleHits":3,"roundsWithStale":3,
 "windowMs":{"min":28,"max":56,"avg":41},"pollIntervalMs":1500,"hitProbabilityPerSend":0.0373}
A rounds: [{round:1,window:37,stale:1,prev:"failed"},{round:2,window:28,stale:0},...,
           {round:4,window:56,stale:1},{round:7,window:50,stale:1},...]
stale 样例:
{"issuedAt":1796810337872,"at":1796810337887,"state":"failed",
 "turnId":"e7d85582-ff37-4693-b8cd-8377f5337fa6",
 "requestId":"e3c36131-3bd7-48de-9e88-821e471bdbb9"}
```

- 判定：**实测复现**。`/view` 在发送被接受后、新 `turn.started` 落库前，确实返回上一回合 `state=failed`（连同上一回合 `turnId`、`requestId`）。窗口本轮 28–56ms（均值 41ms；无 key、无 background job 时窗口短）。`map.js:254-264` 的 `syncComposerFromServer` 对 `completed/failed/idle/interrupted/cancelled` 一律 `setComposerState("idle","server-<state>")`，故该窗口内命中一次即误复位。
- 客户端复位的直接旁证（E1，见 E 节）：右栏发送进入 `submitAction` 生成等待后，因**根本没有发起** `/api/actions`，服务端保持上一回合 failed；约 1.5s 后 `wg-generating` 从 true 变 false（`E1_missing-input.json` 采样：`1796810533020 generating=true` → `1796810535049 generating=false`，而 submitAction 还卡在 6s 等待里），即 1.5s `/view` 轮询把客户端状态机置回 idle。
- 受限：无模型 key，无法构造上一回合 `completed`；本实验用 `failed`。客户端代码对两者同一分支（`map.js:255-263`）。另：代码上长窗口可来自 `withSettledExecutionLock` 等上一回合可运行 background job（`settled-session-lock.js:50-91`，默认 60s 上限），但本机无 key 时 job 均 `runnable=false` 被跳过，无法实测该长窗口；只读 DB 可见真实存档 `wugang-changye-e87f5071` 有 `memory/extract` 后台 job（queued→running→succeeded，09:50–09:53）作为机制旁证。

## B 文本模式执行中输入框与 4.5s 误判（实测 + 注入构造）

- 脚本：`audit/repro/B_dom-composer.mjs`
- 命令：`runtime\node.exe audit\repro\B_dom-composer.mjs`（Chrome 端口 9333）
- B1 实测（真实发送）：建会话→失败 `start_session`→打开真实会话页→切到文本模式→写入并点击应用自带发送键；80ms 采样 4.5s，同步记录 `input.disabled / composer[data-executing] / 发送键 disabled / wg-generating / /view 响应`。3 轮结果一致：

```json
B1 round1 关键采样（每 10 条取 1）:
[{d:0,g:false,disabled:false,composerDataExecuting:"false",sendDisabled:true},
 {d:810,g:true,disabled:false,composerDataExecuting:"false",sendDisabled:true},
 {d:1613,g:true,disabled:false,composerDataExecuting:"false",sendDisabled:true}, ...]
disabled=true 或 composerDataExecuting="true" 的采样数：0（3 轮合计）
发送请求：1 次 POST /api/actions（真实发出）
/view 响应：state="failed"（新回合快速失败）
```

判定：**实测**——文本模式真实执行期间，`game-composer-input.disabled` 始终 `false`（应用只在 setup 阶段 disabled）；`data-executing` 在**外层 `[data-testid="game-composer"]`** 上且本机快速失败窗口内未观察到 `true`。`map.js:273-298 syncComposerFromDom` 只看 `input.disabled`（且 querySelector 优先 `stage-decision-input`），文本模式下永远判"不忙"。

- B2 注入构造（服务端仍 running 但输入框 enabled）：`/view` 拦截为 `{state:"running"}`，合成发送键置 generating（不真正 POST）；250ms 采样：

```json
B2 timeline（相对 t0 ms / generating / 注入轮询次数）:
0/false/0 → 507/true/0 → 1007/true/1 → 2000/true/1 → 3002/true/2 →
4002/true/3 → 4507/true/3 → 5007/true/3 → 5507/false/3 → 6507/false/3
注入 /view 轮询全部返回 state="running"（3 次）
```

判定：**注入构造下复现**——`/view` 一直 running、输入框一直 enabled 时，`wg-generating` 在约 5.5s 被 `syncComposerFromDom` 的 `waited>4000 && idleTicks>=2` 置回 idle（4.5s 规则 + 1.5s tick 粒度）。这正是"服务端仍在跑、客户端已解除"。

- B3 对照：同样注入 running，但把输入框 `disabled=true`；6.3s 内 `wg-generating` 一直保持 true（`composerSawBusy` 分支），说明误判只发生在"应用不禁用输入框"的真实文本模式路径。

## C sid 前缀门槛（部分实测 + 静态 + 受限）

- 脚本：`audit/repro/C_sid-gate.mjs`
- 命令：`$env:WG_CDP_PORT='9444'; runtime\node.exe audit\repro\C_sid-gate.mjs`
- 原始输出（`audit/repro/logs/C_sid-gate.json`、`C_nonprefix.json`、`C_prefix.json`）：

```json
C1 非前缀页 /session?sid=other-world-repro-123:
  EventSource 构造次数 = 0；/view 请求 = 0；页面被应用重定向为 http://127.0.0.1:17836/session（sid 丢失）
C2 同上页面点击合成「发送」：generatingAfterClick=true，随后 /view 请求 = 0（页面已被重定向、sceneState.session 被清空）
C3 真实前缀会话页 wugang-changye-91826f10:
  EventSource = 2 个，URL 均为 /api/events/stream?sessionId=wugang-changye-91826f10&topics=plugin,system,game,runtime,job,state
  /view 请求 1 次，堆栈归属 map.js syncComposerFromServer（linzhou-map/map.js:250）
  stageView=true
```

- 判定：**SSE 门槛实测成立**（非前缀不订阅，前缀启动即订阅）；**"/view 完全不轮询" 运行时未证实**：非前缀实验用的是不存在的 sid，应用重定向后 sid 丢失导致 `/view` 也为 0，无法区分"门禁"与"页面没加载起来"。代码事实：`syncComposerFromServer` 无前缀判断，`mount()` 对 `/session` 路径无条件写 `sceneState.session`；只有启动期 SSE 订阅（`map.js:321-331`）与舞台 mount（`map.js:2007-2012`）带前缀门槛。因此：**非前缀会话在文本模式点发送后预计仍会轮询 `/view`（但无 SSE、无舞台）**，待有真实非前缀世界会话时补测（本机只装了 `wugang-changye` 一个世界，无法创建非前缀真实会话）。

## D storyPanel.update 的无条件 reset（注入构造复现）

- 脚本：`audit/repro/D_story-panel-reset.mjs`
- 命令：`$env:WG_CDP_PORT='9444'; runtime\node.exe audit\repro\D_story-panel-reset.mjs`
- 构造：真实舞台视图页（`stage-view`+`.wg-story` 存在）→ 拦截 `/view` 返回 `running` → 合成发送键置 generating → 等 2.6s 确认 map.js 已轮询到 2 次 `running` → 用真实插件数据 API 写 `guide/message/__turnId`、`recap`、`prompt1Text`（真实"回合中途数据更新"）→ 采样 `wg:reset-generating` 事件、class 翻转、选项渲染。
- 原始输出（`audit/repro/logs/D_story-panel-reset.json`、`D_console.txt`）：

```json
D 点击合成发送: {"t0":1796811069987,"generating":true}
D 写入前（已轮询 running）: {"at":1796811072594,"generating":true,"injectedViews":2,
  "injectedViewStates":["running","running"],"resets":0}
D 写入 guide: 3 个 PUT 全部 200（__turnId/recap/prompt1Text）
D 时间线: 1072951 g=true resets=0 views=2 choices=0
          1073479 g=true resets=0 views=2 choices=0
          1074005 g=true resets=0 views=3 choices=0
          1074531 g=false resets=1 views=3 choices=1   ← reset 已发生且选项已渲染
          1075059 g=false resets=1 views=3 choices=1
首个 reset: {"at":1796811074068}
注入 /view 轮询 3 次，全部 state="running"
```

- 判定：**注入构造复现**。`story-panel.js:298-303` 在内容签名变化时（无论是否回合结束）`document.dispatchEvent(new CustomEvent("wg:reset-generating"))`，`map.js:315-317` 收到即 `setComposerState("idle","manual-reset")`；本节 `/view` 被冻结 running，仍被 reset。说明"面板内容一变就解除生成态"与"回合真正结束"无因果关系。
- 备注：前两次运行出现过 `resetCount=0`（注入窗口内 refresh 恰好没跑或目标页被外部实验占用/`document.hidden` 导致 refresh 早退）；在隔离 Chrome + 新 profile 的最终一次运行稳定复现，原始日志见上。**"服务端仍 running" 是注入的（`/view` 拦截），guide 写入是真实 API。**

## E hasAuthHeaders ReferenceError（实测复现）

- 脚本：`audit/repro/E_hasAuthHeaders.mjs`
- 命令：`$env:WG_CDP_PORT='9444'; runtime\node.exe audit\repro\E_hasAuthHeaders.mjs`
- 触发路径：真实舞台视图页（`stage-view` + `.wg-story` 存在）；在右栏 `.wg-composer-input` 填字并点 `.wg-composer-send`（真实 UI，走 `story-panel.js send() → onChoose() → map.js submitAction()`）；用 CDP `Runtime.exceptionThrown` + `Debugger.setPauseOnExceptions(all)` + 页面 `error/unhandledrejection` 监听捕获异常。
- E1（自然条件：失败回合后应用输入框已被卸载，DOM 中本来就没有 `stage-decision-input`，非注入；仅尝试移除但 `removed:[]`）：

```json
E1 prepare: {"removed":[],"stillThere":false}
E1 pausedExceptions: [{
 "reason":"promiseRejection",
 "description":"ReferenceError: hasAuthHeaders is not defined\n    at submitAction (http://127.0.0.1:17836/linzhou-map/map.js:960:5)\n    at async onChoose (http://127.0.0.1:17836/linzhou-map/map.js:2162:20)\n    at async send (http://127.0.0.1:17836/linzhou-map/story-panel.js:223:16)\n    at async HTMLFormElement.<anonymous> (http://127.0.0.1:17836/linzhou-map/story-panel.js:138:7)",
 "lineNumber":959 }]
E1 末尾采样: {"notice":"本存档为剧情模式：保留选项与输入框。","generating":false,"actionPosts":0,"storyPending":false}
```

E2 对照（`window.hasAuthHeaders = false` 后重复）：无异常；6s 后出现提示 `"应用对话栏还没出来，请稍等再点一次发送。"`，`actionPosts=0`（`E2_global-false.json`）。
E3（注入：插入一个无兄弟按钮的 `stage-decision-input` textarea，使 `pickSend()` 找不到发送键，走行 1048）：

```json
E3 pausedExceptions: [{"reason":"promiseRejection",
 "description":"ReferenceError: hasAuthHeaders is not defined\n    at submitAction (http://127.0.0.1:17836/linzhou-map/map.js:1048:5)\n    at async onChoose (http://127.0.0.1:17836/linzhou-map/map.js:2162:20)\n    at async send (.../story-panel.js:223:16) ...","lineNumber":1047}]
E3 末尾采样: {"notice":"应用对话栏还没出来，请稍等再点一次发送。","actionPosts":0}
```

E4 对照（`window.hasAuthHeaders = true` 后重复 E3，走 `postActionDirect`）：无异常，`actionPosts=1`（真实 POST /api/actions），提示先 `"已发送：…"`、随后 `"回应已完成，可以继续行动。"`（`E4_global-true.json`）。
- 判定：**实测复现**（E1/E3 动态抛出并带完整调用栈；E2/E4 通过定义同名全局变量即可改变行为，证明 `hasAuthHeaders` 是**未声明的裸全局读取**而非模块内遗漏赋值）。后果与静态推断一致：`story-panel.js send()` 的 `try/catch { result=false }` 吞掉异常 → 无错误提示、无 POST、等待提示被清掉（"点了没反应"）。**当前 HEAD `1e5d9ec` 中该标识符仍未声明**（仅新增 `window.__wgAuthCaptured`，读取点因外部改动移到 `map.js:969/1057`，未定义状态不变）。

## 其他发现

1. **map.js 的 SSE 订阅实际是死代码（实测 + 静态）**：`audit/repro/SSE_named-events.mjs` 原始 SSE 抓帧 31/31 都是命名帧（`event: system.connected / turn.started / runtime.started / runtime.completed / runtime.failed`），**0 个默认 message 帧**；而 `map.js:214` 只 `addEventListener("message", ...)` → 监听器永不触发。进一步：`execution.started/execution.completed` 在 `@covel/shared` 的 `FORWARDED_EVENT_TYPES` 中 `forwardToActionStream:false`（`protocol.js:10,18`），eventBus 根本没有这两个事件；map.js 即便按命名事件监听也收不到 `execution.*`。B1 运行期也观察到 map.js 的 EventSource `message` 事件 0 条。
2. **`setComposerState("idle")` 会顺带 `storyPanel.clearPending()`（`map.js:195-197`）**：E1 中 submitAction 还在 6s 等待、没有发任何请求，1.5s 的 `/view` 轮询（上一回合 failed）把客户端置 idle 的同时清掉了右栏"等待回应"（`storyPending:false`），而 `submitAction` 之后仍抛错；这属于"一侧已解除、另一侧仍在等待"的耦合缺陷。
3. **应用自身也会轮询 `/view`**：B1 的 `/view` 响应堆栈中有来自 `assets/button-*.js`（应用）的调用，与 map.js 的 `syncComposerFromServer` 并存；因此"状态机不同步"时两套消费者可能对同一 `/view` 结果做不同处理（本任务只验证了数据面）。
4. **现有验证脚本结果**（离线，不写库、不调模型）：
   - `runtime\node.exe tools\p0-verify.mjs` → `全部通过：88 passed, 0 failed`（EXIT=0）。
   - `runtime\node.exe tools\pacing-verify.mjs` → `tests 30 / pass 30 / fail 0`（EXIT=0）。
   - `runtime\node.exe tools\guidance-verify.mjs` → **1 failed**：`✖ 设置较大上限或无效值回退默认值时，不提前提示`（AssertionError actual 0 expected 2，EXIT=1）。该脚本为离线测试，失败与本次前端改动无直接关系，属既有回归，建议另行修。
   - `tools/ui-preview.mjs` 的 mock 状态机模式未直接运行：它会直写本地 DB 的 sessions 行且需要共享 Chrome target，与本任务"只读 DB/不重启服务"的约束及并行实验冲突；其 `--mock-state/--mock-view-poll/--mock-stage-stuck` 覆盖的场景已由 B2/B3/D 用更隔离的方式覆盖。

## 未完成/受限说明

1. **`completed` 终态不可构造**：本机无 llm key/llm.toml，真实回合只有 failed；`/view` 竞态用 failed 验证（客户端 `map.js:255-263` 对 completed/failed/interrupted/idle 同分支），但未实测 completed。
2. **长 settle 窗口未实测**：`withSettledExecutionLock` + `settled-session-lock.js` 理论上可把 `POST→turn.started` 拉长到 background job 结束（默认 60s 上限）；无 key 时 pending job `runnable=false` 被跳过，窗口只剩 28–56ms。只读 DB 找到真实存档 `wugang-changye-e87f5071`（17 个已完成玩家回合 + `memory/extract` 后台 job）作为机制旁证，但未对该玩家存档做任何写操作/发送动作。
3. **非前缀真实会话无法创建**：本机仅安装 `wugang-changye` 一个世界，`POST /api/sessions` 的 id 必然带该前缀；用伪造 sid 时应用重定向丢失 sid，`/view` 门槛未能运行时确认（结论按"SSE 有门槛、`/view` 代码上无门槛"表述）。
4. **B 的"执行中"窗口很短**：无 key 回合约 0.4s 失败，B1 只观察到 `disabled=false`，未观察到 `data-executing=true` 的完整执行中区间；"文本模式执行中不 disabled" 与 Lead 的独立实测一致，且 B2 已证明其后果。
5. **Chrome 实例共享**：首次 E 跑在端口 9333 时，页面被并行 ui-preview 实验导航走（页面出现 `西埠三号仓/第一轮测试行动` 等其它会话内容，`sceneState.session` 变成别的 sid）；已在隔离的 9444 + 新 profile 复跑 E/C/D，报告只采用复跑数据。
6. **D 的两次失败重跑**：因外部改动/同 Chrome 多 target/`document.hidden` 让 refresh 早退，出现过 resetCount=0；最终隔离运行复现（日志见 `D_console.txt`）。"服务端 running" 为注入，guide 写入为真实 API，已在节内标注。
7. `tools/ui-preview.mjs` 本身在审计期间被外部修改（+44 行），未作为被测对象。

## 证据文件索引

- 脚本：`audit/repro/lib.mjs`、`A_view-race.mjs`、`B_dom-composer.mjs`、`C_sid-gate.mjs`、`D_story-panel-reset.mjs`、`E_hasAuthHeaders.mjs`、`SSE_named-events.mjs`、`00-dom-probe.mjs`、`01-dom-probe-playing.mjs`
- 固定版本：`audit/repro/pinned/{map.js,story-panel.js,map-1e5d9ec.js,story-panel-1e5d9ec.js,version-info.json,version-info-final.json}`
- 原始日志：`audit/repro/logs/{A_view-race,B_dom-real-send,B_dom-injected-running,B_dom-injected-busy,C_sid-gate,C_nonprefix,C_prefix,D_story-panel-reset,D_console,SSE_named-events,E1_missing-input,E2_global-false,E3_no-send-button,E4_global-true,E_page-before}.json|txt`
- 截图：`audit/repro/{B_dom-real-send,B_dom-injected-running,00-dom-probe,01-dom-probe-playing,C_nonprefix,C_prefix,D_story-panel-reset,E1_missing-input,E3_no-send-button}.png`
