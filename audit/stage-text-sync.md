# 舞台/文本状态同步审计

> 审计对象版本（快照冻结）：git HEAD `6a16167`（2026-12-09 18:00:23，提交说明含 17:54/17:56 工作树改动）。对应文件：
> - `server/web-dist/linzhou-map/map.js`：2212 行 / 80451 B / sha256 `787D22E8FF4E4C5E22F1E347365459E150B1B53B116E9DD196014D70F186D23F`
> - `server/web-dist/linzhou-map/story-panel.js`：363 行 / 13090 B / sha256 `372ACF899F5CFBC8BC47A9A10D71CD10ADBE8F509AC1FE8BCAC58D48CB7CB6D8`
> - `server/web-dist/linzhou-map/map.css`：1555 行 / 40082 B / sha256 `057D61B43E50A3EE72E181B22CB48B72FBC127147DE675418FCA482221A1AE8F`
> - 内置前端 bundle：`server/web-dist/assets/game-view-CesDEwBU.js`（304307 B，单行压缩；下文 `@数字` 为文件内 0 基字节偏移，用 `grep 关键词` 可复现）
>
> 说明：审计期间工作树被外部修改两次（map.js 17:54:47、17:56:52，随后 18:00 提交为 `6a16167`）；repro-runner 已在 `audit/repro/pinned/` 固定同一 sha256 快照（`audit/repro/pinned/version-info.json`），本报告行号/偏移均以该快照为准。若源码再被修改，行号可能漂移。

## 结论摘要

1. 舞台侧与文本侧并没有共享一套“执行状态机”：map.js 的 `composerState` 只靠 `/view` 轮询与 DOM 猜测，SSE 主链路因“命名 SSE 帧 + `_subType` 包装”双重不匹配而完全失效。
2. 舞台 `stage-decision-input` 在回合执行中**根本不在 DOM**（不是 disabled），文本 `game-composer-input` 在执行中**始终可输入**（应用设计用于“插话”）；`input.disabled` 作为忙判据只在“舞台输入框恰好存在且被禁用”这四个条件同时成立时才成立，实际几乎从不成立。
3. `hasAuthHeaders` 全文件未定义却在两处直发兜底分支被引用，实测抛 `ReferenceError`（repro-runner `audit/repro/logs/E1_missing-input.json`）；舞台右栏选项/场景热点在“输入框暂时不可用”这一最常见路径上静默失败。
4. 右栏 `storyPanel.update()` 在内容一提交（早于应用可发送约数秒）就无条件 `clearPending()` + `dispatch("wg:reset-generating")`，把“回合已提交”误当成“应用已可继续行动”，与 stage 打字机/阅读门槛、`execution.completed` 均不同步。
5. `/view` 的 `completed/failed/interrupted` 是“上一回合终态”，map.js 不校验 turnId 就解除 generating；本应防抖的 `composerSendAt` 从未赋值，`state!=="idle"` 时第一个轮询立即解除。
6. 结果：常见路径是“右栏先解锁、应用还在演/还没就绪 → 点选项 6s 拿不到输入框 → ReferenceError 静默失败”；另有“文本侧 4.5s 提前解锁”“刷新/切会话后 UI idle 而服务端 running”“执行中输入框不可见导致 watchdog 失效”等 7 条高危路径。
7. 内容侧：现有 DB 中 13 个有叙述的存档 `guide.__turnId` 与最后一条 assistant 消息 turnId 全部一致（现样本未观察到“选项落后一回合”），但若 guide 运行时失败/采纳分支变体/并发读取跨提交，则会出现“新叙述+旧选项”“右栏叙述与舞台变体稿不一致”等错配。
8. 工作树 17:54 改动（现 `6a16167`）自身有两个问题：`composerSendAt` 未赋值使 2.5s 防抖形同虚设；story-panel 去掉“输入框不存在/disabled 即拦截”后，把原来的优雅等待变成了崩溃/重复提交路径（详见专项评估）。

## 两侧状态机现状（两条链路的真实转移图，附 file:line）

### A. 先确认应用侧（内置前端）的权威事实

【已证实】内置前端渲染的是**二选一**的两套输入框（`tt = B==="stage" && H` 决定渲染舞台视图，否则渲染文本布局）：

- 文本视图：`[data-testid="game-composer"]`（`game-view-CesDEwBU.js` @278817，`data-executing` 直接暴露 executing）内有 `[data-testid="game-composer-input"]`（@281318）。
  - 输入框 `disabled:s||g`（@281933）：`s=composerDisabled`（仅“未完成交互草稿/等待开始”时为真）、`g=commandExecuting`（斜杠命令执行中）；**`executing` 不在其中**。
  - 执行中 placeholder 变为 `session.steerPlaceholder`“插话给正在进行的回合...”（@281776；zh 值见 `zh-CN-*.js`），发送键 `aria-label` 由“发送/发送”变成 `session.steerSend`“插话”（@282667）。`handleSubmit` 在 executing 时走 `POST /api/sessions/:id/steer`（`button--156iSXv.js`，`/steer` 调用点）。
  - 结论：**文本对话栏在回合执行中可输入、可提交，用途是中途插话（steer）**；应用侧把 interrupt 当成合法操作。
- 舞台视图：底层 `td` 组件（@208650）：
  - 顶部有硬门：`if(!n)return null;`（@208954），而 `visible:de`、`de=!i&&ue`（@216542/217374，`ue` 由“最后一条 story 消息的 turnId 已被读过”决定，见 @216526）。
  - 因此**执行中（i=true）以及“新叙述还没读完”时，`[data-testid="stage-decision-input"]`（@212541）整体不渲染**；只有“执行结束且玩家读完打字机（`onAllRead`）”后才出现。它出现时 `disabled:r`（r=executing）恒为 false（因为 executing 已 false）。
  - 结论：**舞台 `stage-decision-input` 的 disabled 名义上由 executing 决定，实际运行时该元素在执行中不存在，`input.disabled` 永不可能在执行中被观察到为 true**。
- 应用已经把权威状态写到 DOM：
  - `document.documentElement[data-turn] ∈ idle|executing|waiting|error`（`ld`/`ud`，@220090/220161/220336，来源 `executing/executionError/suspensions`）。
  - 文本视图 `[data-testid="game-composer"][data-executing]`（@278817）。
  - 舞台执行中 `[data-testid="stage-thinking"]`（@218591）或 `[data-testid="stage-execution-status"][data-turn-id]`（@213782）。
  - map.js 目前**一个都没用**，只用 `input.disabled` 猜。

### B. 链路 1：map.js `composerState`（全局；驱动 `html.wg-generating`）

状态：`idle` / `generating`（map.js:142）。`setComposerState` 在进入生成时记 `composerGeneratingSince`，切换 class，并在任何 `→idle` 时调用 `storyPanel.clearPending()`（map.js:192-200）。

**进入 generating 的入口（全部为“发送动作”）**

| 入口 | 位置 | 备注 |
|---|---|---|
| 舞台右栏选项/提示/自定义输入 | story-panel.js:220 → onChoose → map.js:944 `submitAction` | 实际发送在 6s~8s 之后 |
| 舞台场景热点/地图前往/票据/比对 | map.js:1277/1167/1422/1464/1511 → `submitAction` | 无任何 `isGenerating()` 守卫 |
| 文本视图点应用发送键（capture click） | map.js:346-360（`button[aria-label="发送"/"Send"]` 且位于 game-composer） | 只覆盖“点击发送键”，Enter 发送不触发 |
| DOM 观察 | map.js:286-295 `syncComposerFromDom` | 仅当 `input.disabled` 且元素在 DOM 才成立 |
| SSE started | map.js:228-229 | **死分支，见 F-舞台-01** |

**解除 generating 的入口**

| 解除源 | 位置 | 真实可用性 |
|---|---|---|
| `execution.started/completed/*failed/^error$` | map.js:204-241（监听 “message”） | **永不触发**（F-01） |
| `/view` 的 `execution.state ∈ idle/completed/failed/interrupted/cancelled` | map.js:247-285 | 唯一“权威”完成信号，但会把上一回合终态当本回合（F-04） |
| DOM“输入框可用” | map.js:286-311：`sawBusy ? 1 tick : waited>4000 && 2 ticks` | 舞台执行中输入框不存在→不判定；文本视图输入框始终可用→发送后约 4.5s 即解除（F-07） |
| watchdog（120s） | map.js:313-326 | 要求 input 存在且 !disabled；舞台执行中 input 不存在→永不触发（F-05） |
| `wg:reset-generating` | map.js:328-330 ← story-panel.js:215/303 | 右栏自己主动解锁，与内容变化绑定 |
| 会话切换直接赋值 | map.js:2044-2045（`composerState.state="idle"`） | 绕过 setComposerState，残留计数不清理（F-15） |

### C. 链路 2：story-panel `pending`（右栏等待态）

进入：`setPending`（story-panel.js:107-120）：记 `pendingSignature=lastSignature`、`root.dataset.pending="1"`、禁用右栏发送键、启动 1s 计时与 **90s 兜底**（:119）。

解除（`clearPending`，:121-130）路径与副作用：

| 解除路径 | 位置 | 是否同时解除全局 composerState | 说明 |
|---|---|---|---|
| 右栏 `update()` 发现 signature 变化 | story-panel.js:298-303 | **是**（无条件 dispatch） | 内容提交即可触发，早于应用可发送 |
| `setComposerState("idle")` 的硬耦合 | map.js:197-199 | —（由全局触发） | 任何全局 idle 都清右栏 |
| `send()` 返回 false（含异常） | story-panel.js:227-229 | 否 | 例如 ReferenceError 被 `catch` 吞掉后清 pending |
| refresh 里的“应用输入框恢复可用/8s 兜底” | map.js:1985-2001 | **否**（只清右栏） | 可先于全局解绑 |
| 90s 定时器 | story-panel.js:119 | 否 | 只清右栏；若全局仍在 generating，发送键仍被 CSS 锁 |
| 会话切换重建面板 | map.js:2055-2069/2159 | — | 旧面板销毁 |

### D. 两条链路的耦合点（“一侧已解除、另一侧还在生成”从哪来）

- `setComposerState("idle") ⇒ storyPanel.clearPending()`（map.js:197-199）；`storyPanel.update()` 任何签名变化 ⇒ `dispatch wg:reset-generating` ⇒ 全局 idle（story-panel.js:303 ← map.js:328-330）。两者互相“拖”，任何一侧的错误信号会同时解锁另一侧——所以本项目的表现不是“一侧卡住”，而更常见的是**两侧一起提前解锁**、或**一侧局部先解锁**（90s 定时器、refresh 的 8s 兜底、pending 只清不置全局）。
- 由于 `storyPanel.update()` 的解除条件是“内容签名变化”而不是“应用可发送/`execution.completed`”，而提交（commit）发生在 `execution.completed` 之前且应用还要过“打字机 + 阅读门槛”，右栏天然比舞台/app 早数秒解锁（F-03）。

### E. 关键判据核对（对应任务里的“特别要弄清”）

1. **文本对话栏执行中 disabled 还是可输入？** → 【已证实】可输入。`disabled:s||g`（bundle @281933）不含 executing；执行中 placeholder 为“插话给正在进行的回合...”，发送键 aria-label 为“插话”（@281776/282667；zh-CN locale）。它是为 steer 设计的，不是忙碌禁用的。
2. **舞台 stage-decision-input 的 disabled 由什么决定？** → 代码上 `disabled:r`（r=executing，@212541），但该组件在 `visible=!executing&&allRead` 为假时 `return null`（@208954/216542），所以**执行中它不存在**；不存在时也就没有 disabled 可观察。只有“执行结束但玩家尚未读完打字机”时它仍不存在（不渲染），读完后出现且可用。
3. **map.js 用 `input.disabled` 当忙判据是否成立？** → 不成立。舞台：执行中输入框被卸载，`querySelector` 返回 null，函数直接 return（map.js:288-289），既不会进 generating 也不会解除；文本：输入框永不 disabled，`!disabled` 分支把“可插话”当“空闲”。因此 `syncComposerFromDom` 基本只在“文本视图/异常视图”里产生错误解除，在舞台里只起“读完后的兜底解除”。
4. **两种视图是否同时有输入框？** → 【已证实】不会。`tt = B==="stage" && H` 三目切换（@297226/303361）；舞台视图中不渲染 `Tf`（game-composer），文本视图中不渲染 `td`。`querySelector('[data-testid="stage-decision-input"], [data-testid="game-composer-input"]')` 的“文档顺序”问题不存在，但**同名启发式在两种语义完全相反的输入框上复用**才是问题。
5. **SSE 到底收到什么？** → 【已证实（代码）+ Lead 实测】`/api/events/stream` 写的是**命名帧**：`stream.writeSSE({event: deriveSseEventName(event), data})`，`deriveSseEventName = event.type`（`server/src/routes/api/subscribe.js:60-62/146-155`）；而 runtime 通过 `emitSubEvent` 发出的事件恒为 `{type:"event", topic, payload:{_subType:"turn.started"...}}`（`server/node_modules/@covel/runtime/src/turn-executor/turn-runtime-helpers.js` 开头 `emitSubEvent`；`turn-executor.js` 中 `emitSubEvent(deps.eventBus,"game","turn.started",...)`）。`execution.started/completed` 只在 `POST /api/actions` 的每回合流里由 `writeEvent` 直写（`server/src/routes/api/actions.js:191-207/462/836`），`COVEL_EVENT_META` 里它们 `forwardToActionStream:false`（`@covel/shared/src/types/protocol.js`）。因此 map.js 的 `addEventListener("message")`（map.js:217）收不到任何帧；即便改成 `addEventListener("event")`，`envelope.type` 也是 `"event"` 而不是 `execution.started`，仍不匹配。

## 缺陷清单

> 严重度顺序：致命 → 高 → 中 → 低。每条格式：`F-舞台-NN`｜标题｜严重度｜位置｜证据（标明已证实/推断）｜触发条件｜玩家可见影响｜建议修法。

### F-舞台-01｜执行状态 SSE 主链路完全失效（帧名与事件类型双重不匹配）｜致命

- 位置：`server/web-dist/linzhou-map/map.js:204-245`（`subscribeComposerState`，重点 `:217` `addEventListener("message")`、`:228-235` 事件类型判断）；服务端 `server/src/routes/api/subscribe.js:60-62,146-155`；`server/node_modules/@covel/runtime/src/turn-executor/turn-runtime-helpers.js`（`emitSubEvent`）；`server/src/routes/api/actions.js:191-207,462,836`。
- 事实证据【已证实】：
  - 服务端 SSE 用命名事件：`event: deriveSseEventName(event)`，`deriveSseEventName(event){return event.type}`（subscribe.js:60-62、150-155）；另会发 `system.connected/heartbeat/reset` 命名帧（:232-241/284-292/216-219）。
  - runtime 的回合事件 envelope 恒为 `type:"event"`，真实类型藏在 `payload._subType`（`emitSubEvent` 源码：`type:"event", topic:subTopic, payload:{...payload,_subTopic,_subType}`）。
  - `execution.started/completed/failed` 只由 `POST /api/actions` 的 `writeEvent` 写入该请求自己的流（actions.js:191-207 定义；:462 写 execution.started；:836 写 execution.completed），`COVEL_EVENT_META` 中 `forwardToActionStream:false`，持久化 EventBus 不会转发（`@covel/shared/src/types/protocol.js`）。Lead 另用真实 EventSource 抓包确认：收到的是 `ui.slot.changed` 等命名帧，无 `message` 帧；eventBus 只有 `turn.started/completed`，无 `execution.*`（与代码一致）。
  - 结果：`map.js:217` 的 `message` 监听器从不触发；即便触发，`envelope.type` 也只会是 `"event"`，`execution.started` 分支永不命中。
- 触发条件：所有会话、所有回合（100%）。
- 玩家可见影响：状态机的“开始/结束”主信号全灭，全部退化为轮询与 DOM 猜测；后续 F-03/04/05/07/08 均因失去权威信号而被放大。表现为“两边一起提前解除”“右栏先解锁”“卡生成后无法自愈”。
- 建议修法：
  1. 最小改动：改用应用已经暴露的权威 DOM——监听 `document.documentElement[data-turn]` 的 MutationObserver（或 1.5s 轮询读它），`executing/waiting/error/idle` 直接映射两态，删除对 `execution.*` 的假设。
  2. 若坚持服务端事件：改为命名事件监听 `source.addEventListener("event", ...)` 并读 `payload?._subType`，同时监听 `system.reset/connected/heartbeat`；并把 `execution.*` 换成 `turn.started/turn.completed`（或让服务端在 `subscribe` 流中转发 execution 事件）。
  3. 增加“事件源可用性”自检：若 60s 内未收到任何帧，降级并提示。

### F-舞台-02｜`hasAuthHeaders` 未定义，直发兜底/超时失败分支抛 ReferenceError，右栏选项与场景热点静默失效｜致命

- 位置：`server/web-dist/linzhou-map/map.js:960`、`:1048`（使用点）；全文件无声明（grep `hasAuthHeaders` 仅这两处 + `capturedAuthHeaders` 声明/写入 `:146-178`）。
- 事实证据【已证实】：
  - map.js 是 ES module（`<script type="module">` 加载），严格模式下读取未声明标识符抛 `ReferenceError`。
  - repro-runner 实机日志 `audit/repro/logs/E1_missing-input.json` 明确记录：`ReferenceError: hasAuthHeaders is not defined at submitAction (map.js:960:5) → onChoose (map.js:2162) → send (story-panel.js:223)`；随后 `generating` 由 true→false、`storyPending` false、`actionPosts=0`，即“点了没反应且没有报错提示”。
  - 异常的传播面：右栏 `send()` 有 `try/catch`（story-panel.js:222-226），被吞；场景热点/地图/票据/比对是无 `catch` 的 async 点击回调（map.js:1167-1175、1277-1282、1422-1432、1464-1475、1511-1522），成为 unhandled rejection。
- 触发条件：`submitAction` 在 6s 等待后仍没有可用的舞台输入框（`:951-958`），或找不到发送键（`:1048`）。而“输入框不可用”恰恰是最常见状态：执行中、打字机未读完、开场 continuation、切会话、刷新后。
- 玩家可见影响：
  - 右栏选项/提示/自定义输入：静默失败，pending 被清、停留原来的画面；玩家以为“内核没反应”。
  - 地图“前往”按钮：`control.disabled=true` 后异常跳过 `map.close()`，按钮保持禁用、对话框不关。
  - 登记桌“尝试收取副本”、旧船票“把船票给沈曼看”、比对“提交给顾行舟核对”：按钮 `disabled=true` 后异常跳过复位，关闭再打开对话框才恢复（`openPaper/openTicket/openComparison` 缓存 DOM）。
- 建议修法：把 `hasAuthHeaders` 定义为 `const hasAuthHeaders = () => Object.keys(capturedAuthHeaders).length > 0;`（或改用已有的 `window.__wgAuthCaptured()`），所有引用处改为调用；同时给 `submitAction` 加 `try/finally` 或统一错误提示，热点回调加 `try/catch` 与按钮复位。

### F-舞台-03｜内容一提交就“宣布可继续”：story-panel.update 无条件清等待 + dispatch reset，早于应用可发送｜高

- 位置：`server/web-dist/linzhou-map/story-panel.js:280-340`（`:298` 早退、`:302` `clearPending()`、`:303` `dispatch("wg:reset-generating")`）；`server/web-dist/linzhou-map/map.js:555-563/2004`（每 1.8s 刷新调用）；应用侧门槛 bundle `game-view-CesDEwBU.js` @208954/216526/216542/217374、打字机 `qu`/`Yu` @205002/205901。
- 事实证据【已证实·代码链路】：
  - 右栏每轮读完数据后若 signature 变化（叙述/guide/speakers/cast/hints/scene 任一）就 `clearPending()` 并无条件 `dispatch("wg:reset-generating")`；`wg:reset-generating` 监听器把全局置 idle（map.js:197-199、328-330）。
  - 服务端提交（commit）发生在 `execution.completed` 之前（actions.js:599 commit → :836 execution.completed；DB trace 实测 `proposal.committed` 09:53:14.535-543 早于 `turn.completed` 09:53:14.563，`execution.completed` 更在其后），因此右栏内容变化信号比“回合真正结束/应用解除执行”还早。
  - 应用舞台视图的输入框只在 `de=!executing && allRead` 时渲染（@216526/216542/208954），而 `allRead` 依赖舞台打字机 `onAllRead`（@205901 `Yu`；默认 `autoPlay=false`，需玩家点击推进），所以**提交后数秒内应用没有可写输入框**。
  - 右栏此时的按钮已经解除 CSS 封锁（`html.wg-generating .wg-choice/.wg-composer-send` 仅在全局 generating 时生效，map.css:1497-1507），即右栏先于应用“可发送”。
- 触发条件：任一回合提交后 ≤1.8s 内，玩家在右栏点选项/提示或输入发送，而尚未把舞台对话打字机点完（默认自动播放关闭）。
- 玩家可见影响：右栏显示“可继续行动”（pending 消失、选项亮起），但点击后 `submitAction` 等 6s 仍无输入框，最终撞 F-02 静默失败；玩家感知为“选项点了没反应”，或（若 F-02 修复）变成“回合结束后额外多跑一回合”的排队直发。
- 建议修法：
  1. `update()` 只负责渲染，不再 dispatch/clearPending；等待解除统一由“应用可发送”信号驱动（`html[data-turn]==="idle"` 或 `stage-decision-input` 出现且 enabled）。
  2. `wg:reset-generating` 的语义改为“右栏主动请求复核”，由 map.js 复核 `/view`（turnId 匹配）或 data-turn 后才真正解除。
  3. 如果产品希望“内容提交即可继续”，则右栏发送必须走与舞台解耦的直发通道，并保证不会与应用 side 的回合状态冲突（见 F-04/F-06 的排队语义）。

### F-舞台-04｜`/view` 的“上一回合终态”被当作“本回合完成”；防抖 `composerSendAt` 从未赋值｜高

- 位置：`server/web-dist/linzhou-map/map.js:247-285`（重点 `:257-276`）；变量 `:185` 声明（全文件仅 `:267` 读取，无赋值）；服务端 `server/src/routes/api/actions/execution-recovery.js:41-55,56-100`；`server/src/routes/api/actions.js:135-144,424-449`。
- 事实证据【已证实·代码】+【推断·窗口时长】：
  - `/view` 的 `execution.state` 取 `getSessionExecutionStatus`：无内存活动回合时读“最新 turn.started + 其终态”；上一回合 committed 后直到新回合 `turn.started` 落库前，它返回的仍是**上一回合的 `completed/failed/interrupted`**（execution-recovery.js:56-100）。
  - map.js 该逻辑接受 `completed/failed/interrupted/cancelled/idle`，且 `state !== "idle"` 时**第一次轮询立即**解除（`composerIdleFromServer>=2 || state!=="idle"` 条件，:268）。HEAD 提交宣称的 2.5s 防抖实际失效：`composerSendAt` 声明后从未被赋值（grep 仅 185/267），`Date.now()-0>2500` 恒真。
  - 危险窗口有两段且都真实存在：①客户端侧——`submitAction` 先 `setComposerState("generating")`，再最多 6s 等输入框（:944-958）+ 写值/点击/回退（:971-1085），这段时间 `/view` 必定是上一回合终态；②服务端侧——请求被接受但尚未 `turn.started` 的窗口（actions.js 在拿执行锁/`ensureEmbeddingLock`（:135-144）之后才写 `turn.started`（:424-449）），期间若执行锁未被持有，`/view` 也可能返回上一回合终态。
- 触发条件：发送后 1.5s 内命中一次 `/view` 轮询且此时上一回合为终态（发送动作前的任何正常局面都满足）。另：新会话尚未有 turn.started 时 `/view` 返回 `idle`，同样会被当作结束。
- 玩家可见影响：generating 提前消失、右栏 pending 被清、选项恢复可点；随后与 F-03/F-05/F-02 链式组合成“发了但没发出去/发了两遍”。
- 建议修法：记录发送时刻（`composerSendAt=Date.now()`）并把“本次 turnId/requestId”与 `/view.execution.turnId` 对齐：只有 `execution.turnId !== 本次发起时已知 turnId` 且为终态才接受；`idle` 需“发送后 ≥2.5s 且连续两次”才接受；更推荐直接改用 `html[data-turn]`（应用已经在 computed 里合并了 recovery/hydrating）。

### F-舞台-05｜舞台输入框在执行/阅读期整体卸载：DOM 忙判据不可用，watchdog 与 8s 兜底同时失效，可能永久卡 generating｜高

- 位置：`server/web-dist/linzhou-map/map.js:286-311`（`syncComposerFromDom`）、`:313-326`（watchdog 要求 input 存在）、`:1985-2001`（refresh 的 pending 兜底同样要求 `[data-testid="stage-decision-input"]` 存在）；应用侧 `game-view-CesDEwBU.js` @208954/216542/217374。
- 事实证据【已证实】：
  - 舞台 `td` 在 `visible=false` 时 `return null`；`visible=de=!executing&&allRead`。执行中与“叙述未读完”阶段，输入框不在 DOM。
  - `syncComposerFromDom` 找不到 input 时直接 `return`（:288-289）——既不能判忙也不能判闲；watchdog 的解除条件 `input && !input.disabled`（:320）在输入框不存在时永远不成立；refresh 的 pending 兜底 `if (appInput && !appInput.disabled && ...)`（:1994）同理不成立。
  - 反向证据：应用文档里“回合收尾时应用会短暂卸载输入框”的注释（map.js:948-949）说明作者知道会卸载，但 watchdog 仍按“存在且可用”写。
- 触发条件：服务端回合未正常收尾（僵尸 active turn、锁忙导致 `/view` 持续 running）、或生成中 stage 视图被卸载/切换、或提交后右栏 pending 等待中应用不渲染输入框。
- 玩家可见影响：`html.wg-generating` 可能长期不解除（超过注释承诺的 2 分钟上限），右栏选项被 CSS 永久置灰（pointer-events:none），自定义输入点击后走 F-02 静默失败，只能刷新页面。与注释“避免状态机卡死后整局都不能发送”相反。
- 建议修法：watchdog/兜底不再依赖输入框存在：用 `html[data-turn]`（idle/error→解除）、`/view`（非本回合终态→解除）；输入框只作为“可写”而非“忙闲”依据。

### F-舞台-06｜生成中场景热点/地图/票据/比对入口无守卫，直接闯 `submitAction`（并把状态机拖入 6s 等待）｜高

- 位置：`server/web-dist/linzhou-map/map.js:943-969`（`submitAction` 开头无条件 `setComposerState("generating")`，无 `isGenerating()` 检查）；调用点 `:1167-1175`（地图前往）、`:1277-1282`（`chooseFieldAction`）、`:1422-1432`（比对提交）、`:1464-1475`（收取副本）、`:1511-1522`（向沈曼出示船票）；CSS 仅锁三类元素：`map.css:1497-1507`。
- 事实证据【已证实·代码】：
  - `wg-generating` 只把 `.wg-composer-send`、`.wg-choice`、应用发送键置灰（map.css:1497-1507），场景热点按钮、地图/票据/比对对话框里的按钮都没有被锁。
  - `submitAction` 不做节流：即使已经在生成中，也会重置 `composerGeneratingSince` 并进入 6s 等输入框流程；`composerState` 已是 generating 时 `setComposerState` 直接返回（:192-193），但 `submitAction` 仍会继续。
- 触发条件：生成中玩家点场景热点/地图前往/票据/比对/登记桌等（这些在舞台视图中始终可见）。
- 玩家可见影响：点击后界面无反馈（6s 后撞 F-02）；按钮保持 disabled（地图/票据/比对）。若 F-02 修好，则会在当前回合结束后“迟到地”执行第二个动作（服务端 settled lock 排队，actions.js:743-749 `withSettledExecutionLock`），玩家会看到多出一回合、剧情跳变。
- 建议修法：所有提交入口统一走一个 `sendAction(text)`，内部先检查权威忙状态（`html[data-turn]` 或 `composerState` 且已被权威信号确认），忙时给明确提示并拒绝；或在 `wg-generating` 时给 `.wg-field`/对话框按钮加 `pointer-events:none`（与现有 CSS 风格一致）。

### F-舞台-07｜文本视图“可插话”被当成“空闲”：约 4.5s 提前解除；map.css 想锁的应用发送键因 aria-label 变化永不匹配｜高

- 位置：`server/web-dist/linzhou-map/map.js:286-311`（`:304` `waited>4000 && idleTicks>=2`）；`server/web-dist/linzhou-map/map.css:1497-1507`（`button[aria-label="发送"]`）；bundle `game-view-CesDEwBU.js` @281318/281776/281933/282667 + `zh-CN-*.js` 中 `steerPlaceholder:"插话给正在进行的回合..."`、`steerSend:"插话"`。
- 事实证据【已证实】：
  - 文本视图输入框执行中不 disabled（`disabled:s||g`，@281933），执行中发送键 aria-label 变为“插话”（@282667），placeholder 变为“插话给正在进行的回合...”（@281776）。
  - 因此：a) map.css 的 `html.wg-generating ... button[aria-label="发送"]` 在执行中永不匹配 → “两侧发送键一起置灰”的设计在文本侧未实现；b) `syncComposerFromDom` 的 `!input.disabled` 分支在文本侧每 1.5s 计一次 idle，发送后约 3 次轮询（≈4.5s）即执行 `setComposerState("idle","dom-idle")`。
  - 实机 DB 中回合执行时长 `durationMs` 常见 8.5–16.8s（`turn_results`/`turn.completed` payload），即**绝大多数回合都会在生成中途被文本侧判空闲**。
- 触发条件：文本视图发送任一回合（点击发送键或 Enter 后切到文本等）；或文本视图期间 `/view` 轮询未及时解除时的兜底。
- 玩家可见影响：文本侧本来允许插话，但 map.js 的状态机在生成中途恢复正常，`wg-generating` 样式消失；此时切到舞台视图会得到“空闲”假象（右栏无等待、选项可点），叠加 F-03/F-02。若产品意图是“禁用插话”，则该锁在文本侧完全没实现；若意图是允许插话，则状态机不应在 generating 后 4.5s 自行解除。
- 建议修法：文本视图改用 `[data-testid="game-composer"][data-executing="true"]` 或 `html[data-turn]` 判断执行中；把 steer 建模为 generating 的子状态（“生成中·可插话”）而不是用输入框 enabled 反推；“置灰发送键”改用更稳的选择器（`[data-testid="game-composer"] .ui-composer-submit` 或 `form` 内 submit）。

### F-舞台-08｜首次加载/刷新/多标签/切换会话时从 idle 起步，检测不到“服务端正在执行的回合”｜高

- 位置：`server/web-dist/linzhou-map/map.js:245-247`（`syncComposerFromServer` 仅在 `isGenerating()` 时轮询）；`:2028-2058`（会话变化时 `composerState.state="idle"` 直赋、关闭 SSE、重置 sceneState）；`:335-344`（boot 只对前缀 sid 订阅，且订阅本身死链路）。
- 事实证据【已证实·代码】+【推断】：
  - 模块初始化 `composerState=idle`；`syncComposerFromServer` 的入口守卫是 `if (!isGenerating() ...) return`，因此 **UI idle 时永远不查 `/view`**；SSE 又失效（F-01）。
  - 舞台执行中 `stage-decision-input` 不存在（F-05），所以 `syncComposerFromDom` 也无法把状态切到 generating。应用自己的 `executionRecovery`（hydrating/checking）会让应用知道在恢复，但 map.js 拿不到。
  - 切换会话时直接 `composerState.state="idle"` 且不重置 `composerSawBusy/composerIdleTicks/composerIdleFromServer`（F-15）。
- 触发条件：生成中刷新页面；在另一标签页打开同一正在生成的会话；应用内切换到一个正在生成的会话（左栏会话列表）；文本视图 → 舞台视图切换发生在生成中。
- 玩家可见影响：“UI 显示 idle 但服务端 running”：右栏显示上一回合内容且可点，点击落到 F-02/F-06 的失败或排队；玩家感知“点了没反应，过一会又蹦出一段旧剧情”。
- 建议修法：启动/切会话/可见性恢复时**无条件**查一次 `/view`（或读 `html[data-turn]`）对齐；会话切换时走 `setComposerState` 并清空全部计数；把 `/view` 轮询改为常驻低频（如 3–5s）而非仅 generating 时。

### F-舞台-09｜内容多源非原子拼装 + signature 无条件解除：可渲染“新叙述+旧选项”，读取失败会置空并提前解锁｜中

- 位置：`server/web-dist/linzhou-map/map.js:1939-2014`（`:1945-1952` 6 个并行读取、`:1970-1977` 顺序补读 explore/guidance、`:2004` 渲染）；`:1915-1936` `readNarrative` 失败返回空串；`server/src/routes/api/messages.js:35-42`（直接返回库内消息）；`server/web-dist/linzhou-map/story-panel.js:283-303`（signature 与解除）。
- 事实证据【已证实·代码】+【推断·概率】：
  - 叙述（`/messages`）、guide（plugin-data guide/message）、scene-stage、quest、hints（`/investigation-guidance`）是 9 个独立 HTTP 请求/两次提交后读取，没有任何 turnId/游标一致性校验；若 commit 落在 `Promise.all` 的读取之间，本次签名可能是“新叙述 + 旧 guide/旧 cast”。
  - `readNarrative` 的 catch 返回 `""`（:1915-1936），一次网络抖动就会把 `narrative` 从有到无，signature 变化 → `update()` 走 `clearPending + dispatch`（story-panel.js:298-303）→ 提前解锁；下一轮再恢复。
  - `readPlugin` 对 404 返回 `null`（:1575-1588），同理会把 guide/cast 瞬时置空。
  - 现有 DB 样本未观察到“guide 落后一回合”的已提交状态（见下文“已证实的正例”），故“新叙述+旧选项”列为机制性/竞态风险。
- 触发条件：回合提交恰好落在 refresh 的读取窗口内；或 `/messages`、某个 plugin-data 请求瞬时失败。
- 玩家可见影响：打完一回合后 ≤1.8s 内右栏可能“叙述已更新、选项/决策/人物还是上一回合”，或叙述短暂空白（fallback 到 guide.recap）；同时等待态被提前解除。
- 建议修法：用单一快照源（例如 `GET /api/sessions/:id/view` 的 `eventCursor` + 一次性打包接口，或让服务端提供 turnId 一致的 `story-panel` 快照）；渲染前校验 `narrative.turnId === guide.__turnId`（allow 空）；读取失败保留旧值（不要置空）；把 signature 比较限定在“同一 turnId 的内容”。

### F-舞台-10｜右栏标题/“场景”与舞台场景名不同源（地点名 vs 模型场景短语）｜中

- 位置：`server/web-dist/linzhou-map/map.js:555-563`（`scene: sceneState.location`）与 `:1946/1954`（location 来自 `scene-stage/stage/current.name`）；`server/web-dist/linzhou-map/story-panel.js:326-327`（`title = data.scene`）；应用侧用 `guide.scene` 渲染舞台选项区（bundle `Mu(E,j)` 在 stage 视图）。
- 事实证据【已证实】：DB `wugang-changye-e87f5071` 中 `plugin_data['scene-stage']['stage']['current'].name = "百乐门后台"`，而 `plugin_data['guide']['message']['scene'] = "后台廊门将锁"`；右栏标题取前者，应用舞台/选项区取后者（`game-view-CesDEwBU.js` @216xxx 一带 `se=Mu(E,j)`，`ce={scene:se.scene,...}`）。两者是不同粒度/不同来源的“场景名”。
- 触发条件：所有回合（每个存档都可能同时存在两个不同的场景名）。
- 玩家可见影响：同一时刻舞台（应用的场景标题/选项区）与右栏“现场记录”标题显示不同地名/场景名，玩家会误以为走错场景或产生两个场景的疑惑。
- 建议修法：右栏标题优先用“与本回合 turnId 一致”的 `guide.scene`，`stage/current.name` 作为副标题/地点标签；或者反过来统一以地点名为唯一标题。

### F-舞台-11｜右栏叙述不跟随“分支变体采纳”（branch-reply accepted），显示的是原稿｜中

- 位置：`server/web-dist/linzhou-map/map.js:1915-1936`（`readNarrative` 读 `/messages`）；`server/src/routes/api/messages.js:35-42`（原样返回 messages 表）；`server/plugins/branch-reply/PLUGIN.md`（Behavior 2：accepted 文本存 `plugin_data[branch-reply][accepted][turnId]`，历史变换读取它）。
- 事实证据【已证实·代码】+【推断·实机未触发】：`/messages` 返回库内原始 assistant 消息；branch-reply 采纳变体只写插件数据并影响模型历史，不更新 messages 表；map.js 的叙述读取只认 messages。
- 触发条件：玩家在文本视图使用“重新生成/采纳变体”（branch-reply acceptCandidate）。
- 玩家可见影响：立刻切到舞台视图时，右栏叙述与舞台/app 当前展示的变体文不一致（右栏是原稿），直到下一回合。
- 建议修法：读叙述时叠加 `branch-reply/accepted/<turnId>`（若存在则用它覆盖），或由服务端提供“显示用消息”接口统一处理。

### F-舞台-12｜人物卡只取 active-cast 第一个 speaker，忽略 direction.active/焦点与多人｜中

- 位置：`server/web-dist/linzhou-map/story-panel.js:159-176`（`renderCast` 只 `find(s=>s.name)` 取第一个）；`server/web-dist/linzhou-map/map.js:1966`（cast=active-cast.speakers）；`server/plugins/scene-stage/runtimes/cast/handler.js:60-68,93-109`（按 score 排序、最多 4 人）；`server/plugins/scene-stage/runtimes/direction/handler.js:99-110`（active 焦点写 direction/current）。
- 事实证据【已证实·代码】纯逻辑可推：active-cast 的 spearkers 顺序是评分/字节序（cast/handler.js:60-63），不代表当前说话人；direction/current 的 `active`/`position` 才代表舞台焦点，但右栏不读它。
- 触发条件：在场多人物、或评分排序第一的人不是当前焦点/说话人。
- 玩家可见影响：右栏“现场记录”的人物卡显示的角色与舞台当前聚焦/开口的人不一致；多人场景只显示一人，信息缺失。
- 建议修法：合并 `direction/current.actors`（active/position）与 `dialogue/current.paragraphSpeakers` 的最后说话人；人物卡显示 active 者，并列出其他在场者。

### F-舞台-13｜guide prompts 不校验 `__turnId`，与服务器 hints 的校验口径不一致（旧选项风险）｜低

- 位置：`server/web-dist/linzhou-map/story-panel.js:305-317`（直接渲染 guide prompts，未比较 turnId）；`server/src/wugang-guidance.js:87-100,157-169`（`currentGuideChoices` 要求 `data.__turnId === 最新已提交 turn`，否则返回 []）。
- 事实证据【已证实·代码】+【未观察到实际样本】：同一右栏里，`hints` 会因 turnId 不符被服务端清空，而 `prompts/recap/decision` 仍会渲染。若某回合 narrative 提交但 guide 运行时失败（turn 仍可 committed、只是 guide 提案缺失/被丢弃）或处于读取竞态，则右栏显示**过期但可点**的选项。审计时 DB 13 个有叙述的存档 `guide.__turnId` 与末条 assistant turnId 全部一致，因此目前没有“已证实发生”的样本，列为机制性风险。
- 触发条件：guide runtime 失败/提案未提交而本回合仍 committed；或读取竞态（F-09）。
- 玩家可见影响：右栏出现上一回合的决策/选项，点下去可能执行已完成/不成立的行动；服务端 hints 区却为空，信息自相矛盾。
- 建议修法：渲染前比对 `guide.__turnId === narrative.turnId`，不一致时提示“选项生成失败，请用输入框”，或直接隐藏选项；与 `currentGuideChoices` 保持同一口径。

### F-舞台-14｜两个 FSM 单向硬耦合 + 单边定时器，造成瞬时/长期状态矛盾｜低

- 位置：`server/web-dist/linzhou-map/map.js:192-200`（idle→clearPending）、`:1985-2001`（只清右栏不置全局）；`server/web-dist/linzhou-map/story-panel.js:119`（90s 兜底）；`server/web-dist/linzhou-map/map.css:1497-1507`（生成中锁 CSS）。
- 事实证据【已证实·代码】：右栏 90s 或 refresh 8s 兜底可以先清 pending（右栏发送键恢复 enabled），但全局 `wg-generating` 未解除时 `.wg-composer-send` 仍 `pointer-events:none`（map.css:1497-1502），出现“工具栏说已完成/按钮却还是灰的”；反过来，任何全局解除又会强清右栏，使“还在真实等待的右栏”被误解除。
- 触发条件：长回合（>90s）或应用输入框在某次 refresh 时呈现可用（如刚读完/流中断）但服务端仍在执行。
- 玩家可见影响：UI 提示与实际可操作性不一致（灰着却不能点、提示已完成却无反应），加重“卡住/没发出去”的困惑。
- 建议修法：只保留单一权威状态源（服务端 turnId 或 `html[data-turn]`），两套 UI 均从它派生，删除相互 dispatch/clear 的双向耦合与各定时器。

### F-舞台-15｜会话切换重置不完整：composerState 直赋 idle，计数/防抖变量残留｜低

- 位置：`server/web-dist/linzhou-map/map.js:2028-2058`（`:2044` `composerState.state="idle"`、`:2042-2043` 关 SSE）；`:181-185`（计数变量）；`:2028` 条件 `session !== sceneState.session`。
- 事实证据【已证实·代码】：切换会话只直赋 state 并移除 class，未清 `composerSawBusy/composerIdleTicks/composerBusyTicks/composerGeneratingSince/composerIdleFromServer`；后续 `syncComposerFromDom` 可能因为上一会话的 `composerSawBusy=true` 把新会话第一次 DOM 空闲当成“看到过忙→恢复”，立即解除（:303-304）。
- 触发条件：一个会话内发生过“观察到忙”后切换到另一个会话并发送。
- 玩家可见影响：新会话第一次发送后的状态机可能比正常更快解除（与 F-07 叠加）。
- 建议修法：抽出 `resetComposerState()` 统一清零所有计数并走 `setComposerState("idle")`。

### F-舞台-16｜`wugang-changye-` 前缀门槛 + 文本模式不重订阅：SSE 覆盖不完整（F-01 修复后会立即暴露）｜低（潜在回归）

- 位置：`server/web-dist/linzhou-map/map.js:335-344`（boot：只有 `bootSession.startsWith("wugang-changye-")` 才订阅）；`:2016-2022`（mount：只有前缀 sid 才找舞台）；`:2042-2043` + `:2059` + `:2125`（切换会话后只有重新 mount 舞台才会重订阅；文本视图在 `:2059` 提前 return，不重订阅）；`:245-247`（`/view` 轮询依赖 `sceneState.session`，mount 会对任意 sid 赋值，因此轮询反而在非前缀会话可用）。
- 事实证据【已证实·代码】：当前产品会话 id 均为 `wugang-changye-<8hex>`（DB 17 个会话全部匹配），因此当前实际影响被 F-01（SSE 整体失效）掩盖；但一旦 F-01 修复，非前缀会话（导入/派生/竞品世界/测试存档）与“文本视图切会话”路径将失去实时事件，只剩 1.8s 轮询。
- 触发条件：非前缀 sid；或文本视图切换会话。
- 玩家可见影响（修复 F-01 后）：这些视图的发送/完成状态最多滞后 1.8s，且失去 execution 事件自愈；当前阶段表现为“SSE 订阅根本没意义”。
- 建议修法：去掉硬编码前缀，改由 `/api/sessions/:id` 或 `worldId` 判断是否为舞台存档；在任何 `sceneState.session` 变更处统一（重）订阅，并区分文本/舞台两视图共用一份订阅。

### F-舞台-17｜“UI idle 但服务端仍持锁”：后台回合（background）在玩家回合结束后仍占用执行锁数秒｜低（推断）

- 位置：`server/src/routes/api/plugin-rpc/runtime-turn.js:356`（runtime job 用 `withSettledLock`/会话锁执行）；`server/src/routes/api/plugin-rpc/settled-request.js:52-87`（等待 settled 锁）；`server/src/routes/api/actions.js:743-749`（下一次 action 走同一把锁）。
- 事实证据【推断·DB 时间戳】：DB 中每次玩家回合后 0.1–3.4s 会出现 `turn_results.origin="background"` 的提交（例：`e87f5071` 玩家回合 `turn.completed` 09:53:14.563 → background `c30a8c62` 09:53:17.905 提交；期间有 `gateway.calling` 3.2s），这些 background runtime（如 memory/extract）在 `runtime-turn.js` 上持有会话锁。玩家回合结束后 map.js/右栏立即回到 idle，但下一次 `POST /api/actions` 可能被 settled 锁排队；map.js 没有“服务端还在收尾”的 UI 状态。
- 触发条件：玩家在回合结束提示出现后立即发送（0–3s 内）。
- 玩家可见影响：发送后短时间内 UI 无“生成中”反馈（因为锁还没拿到），或出现明显延迟；若客户端超时/取消，表现为“发了没反应”。（未实测延迟，列入存疑。）
- 建议修法：把“后台收尾”纳入 `data-turn`/`/view` 的 waiting 状态展示，或让 action 接口在排队时立即返回 202 并回传 pending 状态。

## 专项评估：HEAD `6a16167`（即 17:54/17:56 工作树改动）自身的缺陷与回归风险

这两处改动原本是为了修“舞台连续第二轮发不出去”，但提交信息与代码不一致，且引入/保留了新的严重问题。审计对象即该提交版本。

### G-1｜`composerSendAt` 从未赋值，“2.5s 防抖”完全无效；提交说明与代码不符｜回归（高）

- 位置：`map.js:185`（`let composerSendAt = 0;`）、`:267`（唯一读取）；`:951`（`readyDeadline = Date.now()+6000`）；提交信息称“有鉴权头时舞台发送最多等 2.5s 输入框，等不到立刻直发”。
- 证据【已证实】：grep 全文件 `composerSendAt` 只有声明（185）与读取（267），无任何赋值；`Date.now() - 0 > 2500` 恒真，因此“发送后 2.5s 内不采信 idle”的设计意图不成立。唯一残留作用是对 `state==="idle"` 的“连续两次 idle”延迟（约 1.5s）；对 `state==="completed"`（上一回合终态）没有任何防护（F-04），而这正是“多轮后不同步”的主要竞态。
- 影响：提交信息宣称修复的竞态仍在；`composerIdleFromServer` 在 `state!=="idle"` 分支被清零（:274-276），导致“上一回合 completed”永远只走“一次命中立即解除”路径。
- 建议：在真正的发送时刻（`submitAction` 的 `setComposerState("generating")` 后、`onChoose` 的发送前）赋 `composerSendAt=Date.now()`，且把解除条件改为“非本回合 turnId 的终态”；或整体改用 `html[data-turn]`。

### G-2｜story-panel 移除“输入框不存在/disabled 即拦截”，把优雅等待换成 ReferenceError/重复提交路径｜回归（高）

- 位置：`story-panel.js:204-233`（工作树改动后 :207-217 只做“若输入框可用则顺手 reset”，不再 return false）。
- 证据【已证实·代码 + repro 实测】：旧逻辑在 `wg-generating` 且应用输入框不存在/disabled 时直接提示并拒绝，这是当时唯一能阻止“生成中重复提交”的客户端拦截；新逻辑无条件进入 `setPending→onChoose→submitAction`，在输入框不存在时 6s 后撞 F-02 的 `ReferenceError`（repro-runner `audit/repro/logs/E1_missing-input.json`）。若 F-02 修复（hasAuthHeaders 有定义且捕获到鉴权头），则会在回合仍执行/锁未释放时 `postActionDirect` 直发第二条 `/api/actions`，被 settled 锁排队到当前回合结束后执行，产生“额外一回合”。
- 影响：把“点了会被拦下并提示”降级为“静默失败/排队重复”；与 map.js 侧 `wg:reset-generating` 的抢跑（F-03）叠加后触发面更大。
- 建议：保留“应用输入框不存在或 disabled 时拒绝并提示”的守卫（产品或调试可用开关），或让 `submitAction` 在无权直发时快速失败并给出明确提示；直发必须携带 `requestId` 并与当前 turnId 做幂等。

### G-3｜`window.__wgAuthCaptured` 调试钩子进入生产前端｜轻微（低）

- 位置：`map.js:152`。
- 影响：无功能危害（只暴露“是否捕获到鉴权头”的布尔值）；但它表明“鉴权头捕获/直发”链路仍在调试期，与 F-02/G-1 的未完成状态一致。建议在修复直发逻辑后移除或加 dev 开关。

## 存疑/未验证项

1. **`/view` 假 idle 窗口的精确时长**：本报告用代码证明窗口存在（actions.js 在 `ensureEmbeddingLock`/执行锁等待之后才写 `turn.started`），但具体时长取决于 `ensureEmbeddingLock`（模型/embedding 初始化）与锁等待；任务三（repro-runner）的 A_view-race 已在测，本文不重复给数值。
2. **“应用侧 execution 提前 false”路径**：应用在 action 流结束的 finally 里 `SET_EXECUTING false`（`button--156iSXv.js` @489022 一带 `ax`），若客户端流被中断/中止而服务端仍在执行，应用可能先解锁输入框；届时 `/view` 仍 running，但舞台输入框会重新出现 → map.js 可能判 idle。未实机构造，列为推断。
3. **guide 运行时失败但回合仍 committed 的真实概率**：DB 中未观察到 `guide.__turnId` 与 narrative turnId 不一致的已提交回合（13/13 一致），因此 F-舞台-13 的“旧选项”目前只是机制风险，非已复现。
4. **branch-reply 变体采纳是否真的会改变 app 的舞台显示**：客户端 store 以 `accepted` 覆盖显示（history-transform），但未实机触发 acceptCandidate；F-舞台-11 为代码路径推断。
5. **“preview-turn” 遗留数据**：DB 有 2 个存档（`wugang-changye-afd5849c`、`0cabca5f`）的 guide/dialogue 带 `turnId:"preview-turn"` 且 messages 为空、phase=playing；当前源码中找不到写入点（应为历史测试数据）。这类存档会让右栏用 `guide.recap` 顶替叙述（story-panel.js:318-323）并显示选项，而应用没有故事消息，属潜在内容错配，但未确认是否仍在游玩流程中产生。
6. **sid 前缀门槛的真实影响面**：当前产品会话全部匹配前缀（DB 17 个会话），非前缀场景（导入/派生/其他世界/测试）未验证；本文按“F-01 修复后会暴露”的潜在回归处理。
7. **background 回合持锁导致的发送排队**（F-舞台-17）：仅由 DB 时间戳 + 代码路径推断，尚未实测“结束提示出现后立即发送”的端到端延迟。
8. **`refresh()` 的请求开销**：每 1.8s 发起约 9 个 HTTP（其中 `/messages` 全量），`reading` 互斥期间会跳拍；慢网络下轮询间隔可能 >1.8s，进一步放大 F-09 的读取跨提交窗口。未量化。
9. **审计期间工作树持续变动**：本报告基于上列 sha256 快照（HEAD `6a16167`）。若后续再改 map.js/story-panel.js，行号会偏移，结论需按新 diff 复核；`audit/repro/pinned/` 中的副本可用于对照。
10. **正例（已验证不构成缺陷）**：`guide.__turnId` 与最后一条 assistant 消息 turnId 在 13 个有叙述的存档中全部一致（截止审计时的只读查询），说明“正常提交路径下选项与叙述同源对齐”；问题集中在失败/竞态/变体/跨视图解锁路径上。

## 附：证据索引

- 代码：`server/web-dist/linzhou-map/map.js`、`story-panel.js`、`map.css`、`server/web-dist/assets/game-view-CesDEwBU.js`（@偏移见正文）。
- 服务端：`server/src/routes/api/subscribe.js`、`server/src/routes/api/actions.js`、`server/src/routes/api/actions/execution-recovery.js`、`server/src/routes/api/session/view-route.js`、`server/src/routes/api/messages.js`、`server/src/routes/api/plugin-rpc/runtime-turn.js`、`server/src/wugang-guidance.js`。
- 运行时/事件协议：`server/node_modules/@covel/runtime/src/turn-executor/turn-runtime-helpers.js`（`emitSubEvent`）、`server/node_modules/@covel/shared/src/types/protocol.js`（`COVEL_EVENT_META`）。
- 插件：`server/plugins/scene-stage/server/index.js`、`.../runtimes/cast/handler.js`、`.../runtimes/direction/handler.js`、`server/plugins/guide/tools/generate-guide.js`、`server/plugins/guide/PLUGIN.md`、`server/plugins/branch-reply/PLUGIN.md`。
- DB（只读）：`玩家数据/data/covel.db`（sessions/plugin_data/messages/trace_events/turn_results 的查询见正文；查询时间 2026-12-09 17:53–17:58 +08）。
- 队友实测（交叉引用，非本报告独立复现）：`audit/repro/logs/E1_missing-input.json`（hasAuthHeaders ReferenceError）、`audit/repro/logs/SSE_named-events.json`（命名 SSE 帧）、`audit/repro/pinned/version-info.json`（快照 sha256）。

## 附录 A：审计后版本漂移（写报告后工作树又变）

报告主体基于上文冻结快照（map.js `787D22E8…` / story-panel.js `372ACF89…`，HEAD `6a16167`）。写完后工作树又出现未提交改动（2026-12-09 18:0x 之后，疑似其他成员在迭代修复）：

- 当前工作树：map.js sha256 `FE135D20C93B1882C5E5CED96F6ADB2EFD8B71974B0B2C78276C0E2977B41444`（仅 1 行变化）；story-panel.js sha256 `C9135912DC005858D9D881D4916223980CDF032E03FEB7EAEAE06112F098A5F6`（363→372 行）。
- map.js 的 1 行改动只是把 `:961` 的提示文案改掉（在 `if (!hasAuthHeaders)` **之后**才执行），**F-舞台-02 的 ReferenceError 不受影响**；`hasAuthHeaders` 仍未定义（`:960/:1048`）、`composerSendAt` 仍未赋值（`:185/:267`）、`readyDeadline` 仍 6000ms（`:951`），F-舞台-04/G-1 结论不变。
- story-panel 新增“pending 超过 20s 视为残留、允许再次发送”的自愈（新行号：send `:204`、`clearPending` `:237`、`setPending` `:229`、update 解除 `:311/:312`）。它缓解了 F-舞台-14 中“右栏 pending 永久卡死”的一面，但：①不解决 F-02 的崩溃路径（去掉输入框守卫后仍是 6s 等待→ReferenceError）；②若第一回合确实仍在执行（长回合 >20s），允许再次发送会进入重复提交/排队路径（G-2）。
- 若后续再改，行号请按 `audit/repro/pinned/` 与新 diff 复核；本文的机制性结论（F-01/02/03/04）不依赖行号，可直接对照代码关键词复现。
