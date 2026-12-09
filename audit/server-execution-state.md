# 服务端执行状态机审计

> **审计版本**：`HEAD 1f4aeb2`（"残留等待态不再静默拦截发送"；服务端源码未变）。客户端 `server/web-dist/linzhou-map/map.js`、`story-panel.js` 已包含 90f6903 / 6a16167 / 1f4aeb2 的改动（/view 1.5s 轮询、2.5s 防抖、去掉发送前拦截）。
> **版本漂移备注**：审计收尾时客户端工作树又被外部改动（`story-panel.js` 删除"残留 pending 20s 放行"、`map.css` 微调；`map.js` 未变）。文中 `story-panel.js` 行号以 `HEAD 1f4aeb2` 为准，相关漂移已在 F-01/F-06/存疑 6 单独标注；服务端文件（`server/src/**`、`server/plugins/**`）在全程未被改动。
> **运行实例**：`http://127.0.0.1:17836`，sqlite 后端、单进程 in-process session lock（`server/src/app.js:163-168`）。审计为只读：源码阅读 + `runtime/node.exe`（node:sqlite）只读查 `玩家数据/data/covel.db` + 只读 HTTP（`GET /view`、`GET /execution`、回放 `/api/events/stream` 内存 ring buffer）。未发送任何动作、未重启/杀进程、未写库。
> **证据约定**：`文件:行` 均为 `HEAD 1f4aeb2` 行号（服务端文件在审计期间未变）；标「实测」的为本次运行实例的真实输出，标「实测（repro-runner 提供）」的为 task-3 队友用真实 API 抓取的产物（脚本与原始 JSON 在 `audit/repro/`），标「推断」的为代码路径推导。

## 结论摘要（不超过 8 行）

1. `/view` 的 `execution` 只有 `running / completed / failed / interrupted / idle` 五个可达状态（`unknown` 仅 Postgres 锁池耗尽可出，`cancelled` 服务端永不产生），**没有"请求已被接受、回合尚未开始"的状态**；`registerActionRequest` 只把请求放进 `waitingRequests`，`/view` 完全不看它。
2. 从 POST 被接受到 `turn.started` 落库之间存在**无锁等待窗口**：空闲时实测仅 22ms（§7），但每回合结束后的 `memory/extract` settle job 会让下一个动作在拿到 sessionLock 之前等待——真实存档里"player 回合 commit → memory/extract commit"间隔实测 **1.7–5.5s（中位 ~3.4s，n=62）**，settle 预算上限 30s/120s；该窗口内 `/view` 返回上一回合的 `completed/failed`（实测 `/view` 在 09:53:56 对 e87f5071 返回 `state:"completed"`，其 `turnId` 是 09:53:05 那一回合）。**repro-runner 随后用 8 轮真实 POST 直接抓到 3 次「POST 已发出、`/view` 仍返回上一回合 failed + 旧 turnId/requestId」的样本**（短窗口 28–56ms 变体，§7）。
3. 客户端 `/view` 1.5s 轮询据此把 `generating` 复位成 `idle`；1f4aeb2 的 2.5s 防抖因 `composerSendAt` **只声明、从未赋值**（`map.js:185,267`）而恒为真；即使修好，1.7–5.5s 的实测窗口仍会击穿 2.5s。
4. `/api/events/stream` 上**没有任何 `execution.*`**：`execution.started/completed` 只由 `actions.js` 直接写 `POST /api/actions` 的响应流；失败/中止回合在总线上**完全静默**（`commit-execution.js:42-44` 未 committed 时直接 return，不发 `turn.completed`；`turn.failed`、`error.occurred` 从不进总线）。实测回放 1000 帧总线事件：`turn.started` 11 个，其中 5 个 player、6 个是 background job 回合，而这 6 个 background 回合没有任何 `turn.completed`。
5. `map.js` 订阅用的是 `EventSource` + `addEventListener("message")`，而服务端所有订阅帧都是 `event: <type>` 命名帧（`subscribe.js:60-62,146-155`）→ **SSE 分支一条也收不到**，`sse-started/sse-done` 是死代码；`/failed$/`、`/^error$/` 也与服务端真实类型对不上（会误吃 `runtime.failed`，而 `execution.*` 不存在）。
6. 服务端对 `requestId` **没有去重/幂等**（`actions.js:164` 只登记，`turn-control.js:4-23` 不查重；`api-contract.js:41` 只校验格式），而 `map.js` 直发不带 `inputMessageId`（`map.js:868-882`）→ 客户端一旦被上面第 3 条误复位而二次点击，就会真的开出第二个回合。
7. 锁忙时 `/view` 返回 `{state:"running"}` 且**不带 turnId/requestId**；任何 `sessionLock` 持有者（快照、session patch、background job commit 等）都会让它报 running，因此不能当作"本回合在跑"的证据。
8. 服务端根因占主导：`/view` 状态机缺 accepted/pending 态、订阅事件契约不覆盖失败/中止/拒收/后台 job 这些终止路径、以及"成功/失败共用一个 `execution.completed` 事件名"。

## 状态机事实（状态集合、转移、写入顺序，附 file:line）

### 1. `/view` 的 `execution` 状态集合与判定条件

入口：`server/src/routes/api/session/view-route.js:13-24`（先 `resolveSessionParam`、`eventBus.headCursor`，再 `getSessionExecutionStatus(store, id, c.get("sessionLock"))`，之后才 `buildSessionSnapshot`——状态与快照不是同一原子快照），字段写入 `view-route.js:63-69`。

实现：`server/src/routes/api/actions/execution-recovery.js:41-100`。

| state | 返回条件 | 携带字段 | 位置 |
|---|---|---|---|
| `running`（本进程有活动回合） | `getActiveTurn(sessionId)` 为真；`turnId/requestId/startedAt` 来自 `registerActionRequest`（**startedAt 是 HTTP 请求被接受的时间，不是回合真正开始的时间**） | turnId, requestId, startedAt | `execution-recovery.js:42-43`；`turn-control.js:4-9,90-97` |
| `running`（锁忙兜底） | `lock.tryWithLock` 未拿到（reason=`busy`），**不区分锁被谁持有，也不给 turnId** | 无 | `execution-recovery.js:44-50`；`lib/session-lock.js:26-32` |
| `running`（读后复查） | `readExecutionStatus` 查询期间发生了 `beginTurn`（`newlyActive`） | turnId, requestId, startedAt | `execution-recovery.js:53-54,66-67` |
| `completed` | 最新 `turn.started` 的 `turn.completed.payload.committed===true`；或该回合 `turn_results.commit_status==="committed"`；或"有 turn.completed 但无 artifact 且 committed!==false" | turnId, startedAt, origin?, requestId? | `execution-recovery.js:76-88` |
| `failed` | `turn.completed.payload.committed===false`，或 artifact `commit_status==="failed"`，或存在 `turn.failed` trace | + abortReason?, retry? | `execution-recovery.js:89-98` |
| `interrupted` | 有 `turn.started`，但既无 committed 证据也无 failed 证据（进程崩溃/重启留下的回合） | + abortReason?, retry? | `execution-recovery.js:94-98` |
| `idle` | 该会话**从未**有 `turn.started` trace | 无 | `execution-recovery.js:68` |
| `unknown` | `lock.tryWithLock` 返回的 reason ≠ `"busy"`（只有 Postgres 锁池耗尽会得到 `"unavailable"`） | 无 | `execution-recovery.js:50`；`lib/pg-session-lock.js:170-196` |
| `cancelled` | **服务端从不产生**；`map.js:263` 却在检查它 | — | 全仓无写入点 |

实测佐证（全库 27 个会话，按上述逻辑离线复算，见 `玩家数据/tmp/state-census.js`）：`completed` 13、`failed` 13、`idle` 1、`interrupted` 0；`unknown/cancelled` 0。`/view` 与 DB 对照（`玩家数据/tmp/view-vs-db.js`）：e87f5071 返回 `completed`+turnId `16e7bd53…`；9afbc759 返回 `failed`+`retry:{type:"send_message",payload:{content:"【复现A】…"}}`；19b3e19a 返回 `failed`+`retry:{type:"retry_turn"}`（continuation 回合失败）。

### 2. 一次动作的写入顺序（成功路径）

`server/src/routes/api/actions.js`：

| # | 步骤 | 位置 |
|---|---|---|
| 1 | body 解析/校验、`resolveSessionById`（`store.getSession`）、`preflightActionApprovals` | `97-134` |
| 2 | **`await ensureEmbeddingLock(sessionId)`**（首次可能含网络 embedding probe，无显式上界；失败仅 warn） | `135-144` |
| 3 | `turnId = crypto.randomUUID()` | `146` |
| 4 | `streamOwnedSSE` 打开响应流；`registerActionRequest(sessionId, turnId, requestId)` → 仅进 `waitingRequests`，**不进 `activeTurns`** | `159,164`；`turn-control.js:4-23` |
| 5 | `retryPendingDimensionSettlements(...)` → 内部先 `withSettledSessionLock`，**等待 settle 中的 runtime job，不持 sessionLock** | `805-810`；`dimension-settlement-retry.js:28-41` |
| 6 | `runTurnOnce` → `withSettledExecutionLock`：先在**不持 sessionLock** 的情况下轮询 settle job（最长 30s/120s），再拿 sessionLock 执行 `executeCapturedTurn` | `743-749,811-816`；`settled-request.js:52-105`；`settled-session-lock.js:50-130` |
| 7 | 锁内：`readLockedSession`、`prepareWugangGuidance`、`projectWugangMemory/Offline`、`assertRecoverableTurn`、输入消息去重检查、`getActiveRuntimes` | `274-324` |
| 8 | **`control.beginTurn(turnId)` → `activeTurns.set(sessionId, entry)`（从这一刻 `/view` 才会报 running）** | `349`；`turn-control.js:26-47` |
| 9 | **`trace.turnStarted(...)` 落库 `turn.started`**（submit_interaction 时与提交一起放在事务里） | `424-448` |
| 10 | `writeEvent("execution.started")`（**只写本请求的 action 流**） | `462-465` |
| 11 | `executeTurn(...)`；内核另发总线事件 `game/turn.started`（`turn-executor.js:117-129`） | `510-560` |
| 12 | `commitExecution(...)`；committed 时内核发总线 `game/turn.completed`（`commit-execution.js:102-117`） | `599-713` |
| 13 | `control.finish()`（仅 `!continues`）→ 公告 deferred/queued jobs → **`trace.turnCompleted` 落库 `turn.completed`** | `766-793` |
| 14 | `writeEvent("execution.completed")`（**只写 action 流**）；`resync:true`/`abortReason` 也在此 payload | `836-850` |
| 15 | `finally { control.release() }` → 从 `activeTurns` 移除 | `903-904`；`turn-control.js:58-63` |

关键：**第 8 步之前，服务端已经"接受"了这个动作（HTTP 流已打开、`waitingRequests` 已登记、`turnId` 已分配），但 `/view` 对此完全不可见**。而第 8 步发生在 sessionLock 之内，所以第 5–6 步的等待窗口完全暴露在"旧终态"上。

### 3. 失败/中止路径的写入顺序

- **回合开始后抛错**：catch 先 `setTurnResultCommitStatus(..., "failed")`，再写 `turn.failed` trace（`actions.js:851-869`），最后把 `error.occurred` 只写进 action 流（`actions.js:892-902`）。`turn.failed` 不进总线。`/view` → `failed`。
- **commit 失败（不抛错）**：`finalize-execution.js:522-541` 返回 `status:"failed"` 并 `settleTurnResults(...,"failed")`；`commit-execution.js:42-44` 因非 committed **直接 return，不发总线 `turn.completed`**。随后 `actions.js:781-793` 仍写 trace `turn.completed{committed:false}`，`:836-850` 写 action 流 `execution.completed{committed:false,error}`。`/view` → `failed`（无 `turn.failed` trace）。
- **玩家 abort（开始后）**：`finalize-execution.js:335-336` 抛 `Execution aborted` → 同上；`turn.completed{committed:false,abortReason}`、action 流 `execution.completed{committed:false,abortReason}`。`/view` → `failed`（`abortReason` 只是附加字段），并带 `retry`。
- **abort 在回合开始前**：`actions.js:259-270,750-754` 走 `stopBeforeStart`：**不写任何 trace**（只有 continuation 会写一条 stopped 记录 `actions.js:227-252`），只写 action 流 `execution.completed{abortReason,committed:false}`。`/view` → 上一回合状态或 `idle`。
- **回合开始前抛错**（`readLockedSession` 被拒、`prepareWugangGuidance` 异常、`assertRecoverableTurn` 抛 `ActionRejectedError`、锁超时等）：`hasStartedTurn=false`，不写 `turn.failed`、不写 trace，只写 action 流 `error.occurred`（`actions.js:851-902`）。`/view` → 上一回合状态或 `idle`。
- **continuation（开局 setup → playing）**：`actions.js:817-835` 顺序执行第二个 `runTurnOnce`，期间 `activeTurns` 一直保留（`finish()` 在两回合之后才调用），`/view` 保持 `running`；第二个回合的 `turn.started` 是新的 `turnId`。

### 4. `activeTurns` / `waitingRequests` 生命周期（`server/src/routes/api/turn-control.js`）

- `waitingRequests`：`registerActionRequest` 加入（`4-23`），`beginTurn` 时 `leaveWaiting()` 移出（`26-30`）；`finish()` 与 `release()` 也移出（`54-63`）。
- `activeTurns`：只在 `beginTurn` 写入（`30`），`release()` 删除（`58-63`）；`finish()` 只置 `entry.finished=true`，**不删 activeTurns**（`54-57`）：因此回合已完成、`turn.completed` 已落库之后，到 `finally release()` 之前，`/view` 仍报 `running`（窗口很短，属于"服务端已结束但状态机仍 running"）。
- `getActiveTurn(sessionId)` 返回 `{turnId, requestId, startedAt}`（`90-97`）；`startedAt` 取自请求接受时刻（`turn-control.js:8`），不是 `beginTurn` 时刻。
- `steerActiveTurn`/`abortActiveTurn`：无活动回合时 abort 会中止所有 `waitingRequests`（`76-86`）；`beginTurn` 不改 `entry.finished`，但由于 `finish()` 只在 `!continues` 时调用（`actions.js:765-766`），continuation 的第二回合里 `finished` 仍为 false，steering/abort 仍可用。

### 5. 锁的实际语义

- 生产 turn 走两级锁：`withSettledSessionLock`（`settled-request.js:52-87`）→ `createSettledSessionLock.withLock`（`settled-session-lock.js:50-130`）。它**先**在锁外轮询 settling job（`73-91`），**之后**才 `withAbortableLock(args.sessionLock, ...)` 持有普通 sessionLock 执行 fn（`92-127`）。
- 等待预算：默认每个 job 60s（`settled-session-lock.js:3,59-69`），上限 `MAX_SETTLE_WAIT_MS=120000`（`node_modules/@covel/shared/src/schemas/plugin-schemas.js:311`）；本产品的 `memory/extract` 是 post-turn detached job，声明 `settle: true, maxSettleWaitMs: 30000`（`server/plugins/memory/runtimes/extract/RUNTIME.md:4-12`）。
- `/view` 的 `getSessionExecutionStatus` 用的锁是 `c.get("sessionLock")`（`bootstrap.js:514`，sqlite 下为 in-process；`app.js:163-165`）。锁被任何写操作持有即返回 `running`。
- 只有 `beginTurn` 之后 `/view` 才有 turn 级 running 语义；`settle` 等待期间没有任何"本请求已排队"的可见性。

### 6. 订阅通道（`GET /api/events/stream`）的事件契约

- 帧格式：`subscribe.js:60-62` `deriveSseEventName(event) = event.type`；`subscribe.js:146-155` 写帧时显式设置 `event:` 字段；`event-bus.js:14-28` 里 `type = payload._subType ?? topic`。**所有业务帧都是命名 SSE 帧**（实测回放原文：`event:runtime.started`、`event:turn.started`、`event:job-status.updated`…）。
- topics 过滤：合法 topics = `runtime,state,game,plugin,session,store,system,trace,hooks,job`（`shared/src/types/subscription-events.js:1-12`）；`subscribe.js:94-107` 校验、`196` 过滤、`267` 回放过滤。
- 保留：`trace` topic 的事件**不进 ring buffer**（`event-bus.js:216-223`），但会实时广播给所有 `onEmit` 订阅者。
- 服务端会发到总线的事件类型（摘要）：
  - `game/turn.started`：`turn-executor.js:117-129`（**所有 executeTurn，包括 background job 回合**）；
  - `game/turn.completed`：`commit-execution.js:102-117`（**仅 committed**；background/detached 回合不发）；
  - `runtime/runtime.started|runtime.completed|runtime.failed`：`runtime-telemetry.js:22-28,58-64`；
  - `runtime/runtime.deferred`：`settled-request.js:128-158`；
  - `job/job-status.updated`：`runtime-job-worker.js:158-170`；
  - `plugin/ui.slot.preview|changed|cleared`、`plugin/plugin.activated|deactivated`：`ui-slots/host.js:58-68`、`plugin-loader/src/registry.js:100-111`；
  - `state/dimensions.settlement.changed`：`finalize-execution.js:385-397`；
  - `session/state.snapshot.created`：`snapshots.js:96-111`；`system/world.dimensions.changed`：`world-file-watcher.js:156-169`；`system/session.invalidated`：`session-events.js:33-42`。
- **从不上总线**：`execution.started`（`actions.js:462`）、`execution.completed`（`actions.js:836`）、`error.occurred`（`actions.js:892`）、`turn.failed`（`actions.js:858-869` 只写 trace）、`narrative.delta`、`interaction.submitted`、`proposal.failed`（均在 action 流）。`actions.js:209-218` 的转发器只把 `FORWARDED_EVENT_TYPES` 的**事件总线事件**抄一份到 action 流，方向是单向的。
- **类型表本身也印证这一点**：`node_modules/@covel/shared/src/types/protocol.js:10,18,38` 把 `execution.started`、`execution.completed`、`error.occurred` 标为 `forwardToActionStream: false`，并在 `:12-14,32-36` 注明"由 action 路由直接写入 / 该 flag 只管 eventBus→action-stream 的转发"。也就是说协议层就没有为这些状态机信号安排总线通道；问题不在 topics 过滤，而在**根本没有对应的总线事件**。
- **实测（repro-runner 提供）**：脚本 `audit/repro/SSE_named-events.mjs` 抓真实 `/api/events/stream` 得到 **31 帧全部是 `event:` 命名帧、0 个无名 message 帧**；命名集合 = `[system.connected, turn.started, runtime.started, runtime.completed, runtime.failed]`，`data.type` 同集合，**无 `execution.*`、无 `error.occurred`、无 `turn.failed`**（日志 `audit/repro/logs/SSE_named-events.json`）。同时运行期 `map.js` 的 `message` 事件计数为 **0**。
- 实测回放（e87f5071 的 1000 帧 ring buffer，脚本 `玩家数据/tmp/replay-events.js` + `玩家数据/tmp/analyze-replay2.js`）：
  `runtime.started 99, runtime.completed 111, plugin-data.changed 113, turn.completed 6, ui.slot.cleared 6, job-status.updated 30, runtime.deferred 6, turn.started 11, ui.slot.changed 22, ui.slot.preview 10, state.snapshot.created 2`；**无任何 `execution.*`、`error.occurred`、`turn.failed`**。
  11 个 `turn.started` 里 5 个是 player 回合、6 个是 background job 回合；5 个 player 回合都有 `turn.completed`，6 个 background 回合**全部没有**（与 `commit-execution.js:102` 的 detached 判定一致）。

### 7. 实测时序（2026-12-09 10:01:15–10:01:27，e87f5071，真实模型可用的回合）

用 `/execution` 200–440ms 轮询 + DB 对照（`玩家数据/tmp/execution-timeline2.log`、`玩家数据/tmp/db-probe12.js`、`玩家数据/tmp/watch-execution.log`）：

- 请求被接受（`registerActionRequest` 写入 `startedAt`）：`10:01:15.583`（`running` 快照里的 `startedAt`）。
- `turn.started` trace 落库：`10:01:15.605` → **本回合 accepted→落库仅 22ms**（该会话上一回合在 8 分钟前，`memory/extract` 早已结束，没有 settle 等待）。10:03:22 的另一次实测同样只有 ~38ms（accepted 10:03:22.727 / trace 10:03:22.765）。
- `turn.completed` trace：`10:01:27.419`（durationMs 11679，committed true）；`turn_results.player` 行：`10:01:27.290`。
- 该回合的 `memory/extract` background 结果：`10:01:31.351` → **player commit 后 3.93s**。即若下一条动作在 `10:01:27.29`–`10:01:31.35` 之间到达，就会在拿到 sessionLock 之前等 ~4s，期间 `/view` 仍是上一回合的 `completed`（这就是 F-01 的实测下界来源）。
- 另一个细节：`running` 时 `/view` 的 `startedAt=10:01:15.583`（来自 `activeTurns`，请求接受时刻）；转为 `completed` 后同一字段变成 `10:01:15.605`（来自 trace `turn.started.createdAt`）。**同一个 `startedAt` 字段在两种状态下有两个来源**，客户端不能把它当作稳定的"开始时间"。
- continuation 双回合实测（`40d4fc96`）：player `turn.started 10:02:02.054` → `turn.completed 10:02:02.178` → continuation `turn.started 10:02:02.199` → `turn.completed 10:02:02.590`（committed:false）。两回合之间 `/view` 仍为 `running`（`activeTurns` 未释放），符合 §3。

**补充实测（repro-runner 提供，脚本 `audit/repro/A_view-race.mjs`，JSON `audit/repro/logs/A_view-race.json`；无模型 key 的临时会话，回合在 `execution.started` 后约 0.4s failed）：**

- 8 轮真实 POST 的「客户端 fetch 开始 t0 → DB `turn.started.created_at`」= `37/28/30/56/39/40/50/49` ms（均值 41ms）。窗口内未抓到 `running`（`beginTurn` 前 `getActiveTurn` 为空、sessionLock 基本空闲）。
- 同窗口内高频轮询 `GET /view`：**3/8 轮直接抓到"仍返回上一回合终态"**。样本（round 1）：`{"issuedAt":1796810337872,"at":1796810337887,"state":"failed","turnId":"e7d85582-ff37-4693-b8cd-8377f5337fa6","requestId":"e3c36131-3bd7-48de-9e88-821e471bdbb9"}`——该 `turnId/requestId` 就是本轮 POST 之前的上一回合（`previousTerminalState`），而新回合 `turn.started` 在 1796810337909 才落库。round 4/7 同型（见 JSON `rounds[].staleSamples`）。
- 该 JSON 的 `aggregate`：`windowMs {min:28, max:56, avg:41}`、`hitProbabilityPerSend: 0.0373`（按 1.5s 客户端轮询折算）。注意这是**无 background job 的短窗口变体**；若换成 F-01 的 settle 窗口（1.7–5.5s），按 1.5s 轮询基本每轮都会命中。
- 该环境的上一回合终态是 `failed`（无 key）；`map.js:258-273` 对 `completed/failed/interrupted/idle` 走同一个置 idle 分支，所以对状态机的影响与 `completed` 等价。
- action 流时序（**客户端观测**，服务端写入时刻无法从客户端区分）：`actionSSE` 的 `firstExecutionStartedAt - headersAt` ≈ 436–448ms（round 1：`headersAt=1796810337889`，`firstExecutionStartedAt=lastEventAt=1796810338325`），且该批事件到达时 `execution.completed` 已发生——即浏览器侧 `postAction` 观察到 `execution.started` 与终态"合帧/延迟"到达。因此 action 流上的"开始执行"信号不能当作实时的"开始生成"依据（按客户端观测表述，不代表服务端 `writeEvent` 的调用时刻）。

### 8. 服务端自身的其它状态机消费者

- 内置前端 bundle（`server/web-dist/assets/button-*.js`）用**自定义 SSE 解析器**（不是原生 EventSource）按 `event.type` 分发，并会带 `lastEventId` 回放、处理 `system.reset`/`system.connected`——即"命名帧 + 正确解析"是可用的，`map.js` 的 `EventSource + message` 是例外。
- 内置前端也会调 `GET /api/sessions/:id/execution`（bundle 内函数 `Dh`）与 `GET /view`（`Oh`），用 `/view.execution` 初始化 `SET_EXECUTION_RECOVERY`（bundle 中可见 `SET_EXECUTION_RECOVERY`/`checking:!r.execution`）。
- 服务端 `server/src/ui-slots/host.js:20-27` 的 `terminalEvents` 集合包含 `turn.completed/turn.failed/execution.completed/execution.aborted/execution.commit_failed/error.occurred`，实际总线只会出现 `turn.completed`（且仅 committed）——其余 4 个是死分支。

## 缺陷清单

> 严重度按"是否直接造成舞台/文本两侧状态机不同步"排序。每条给出 `F-服务端-N`、位置、事实证据、触发条件、影响、建议修法。

### F-服务端-01 ｜ `/view` 没有"已接受/排队中"状态：POST 已被接受但 `turn.started` 未落库的窗口里返回上一回合终态（致命）

- 位置：`server/src/routes/api/actions/execution-recovery.js:41-55`；`server/src/routes/api/turn-control.js:4-23,26-47`；`server/src/routes/api/actions.js:135-159,743-749,805-816,349,447`；`server/src/routes/api/plugin-rpc/settled-request.js:52-105`；`server/src/routes/api/plugin-rpc/settled-session-lock.js:50-130`。
- 事实证据（代码链）：
  - `registerActionRequest` 只写 `waitingRequests`（`turn-control.js:16-18`），`getSessionExecutionStatus` 只查 `getActiveTurn`（`activeTurns`）与锁（`execution-recovery.js:42-50`），**从不查 `waitingRequests`**。
  - `beginTurn` 在 `actions.js:349`，`turn.started` 在 `actions.js:447`，两者都在 `withSettledExecutionLock` 内部（`actions.js:743-749`）。
  - 进入锁之前要先经过 `ensureEmbeddingLock`（`actions.js:135-144`，首次会做网络 probing，无显式上界）和 `retryPendingDimensionSettlements`（`actions.js:805-810`）；后者与 `withSettledExecutionLock` 都会在**不持 sessionLock** 的情况下等待 settle 中的 runtime job（`settled-session-lock.js:73-91`）。
  - 本产品每回合后必有一个 `memory/extract` detached job（`server/plugins/memory/runtimes/extract/RUNTIME.md:4-12`，`settle:true, maxSettleWaitMs:30000`），因此下一个动作很容易撞上 settle 等待。
- 事实证据（实测）：
  - 真实存档 e87f5071 的 18 个 "player 回合 commit → background(memory/extract) commit" 间隔：`1882, 2477, 2604, 3001, 3059, 3179, 3285, 3298, 3323, 3365, 3366, 3381, 3430, 3452, 3525, 3598, 3885, 4073` ms；四个会话合计 n=62，min≈1738ms，median≈3.4s，max≈5.53s（`玩家数据/tmp/db-probe10.js` 输出）。这是"下一条动作在拿到锁之前要等"的实测下界；settle 预算上界为 30s（单 job）/120s（全局 cap）。
  - **直接样本（实测（repro-runner 提供），`audit/repro/logs/A_view-race.json`）**：8 轮真实 POST 里 3 轮抓到「POST 已发出、`/view` 仍返回上一回合终态」。round 1：`issuedAt=1796810337872`、`at=1796810337887` 的 `/view` 返回 `state:"failed"`、`turnId:"e7d85582…"`、`requestId:"e3c36131…"`，而它们正是本轮之前的那一回合（`previousTerminalState`），新回合的 `turn.started` 在 `1796810337909` 才落库。8 轮窗口 28–56ms（均值 41ms）、按 1.5s 轮询折算命中率 0.0373；该环境是"无 background job"的短窗口变体，settle 窗口（1.7–5.5s）下命中率会显著更高（推断）。
  - 无 settle 待办时窗口很小：实测 10:01:15 / 10:03:22 的回合 accepted→`turn.started` 落库仅 **22ms / 38ms**（§7）。因此该窗口是变量：**空闲时 ~20ms，上一回合结束后 ~30s 内发送则 1.7–5.5s（实测）到 30s（settle 预算）**。客户端 1.5s 轮询 + 2.5s 防抖只在"空闲时"安全。
  - `GET /view` 在 e87f5071 空闲时返回 `{"state":"completed","turnId":"16e7bd53…","startedAt":"2026-12-09T09:53:05.891Z"}`（`玩家数据/tmp/poll-view-e87f5071.log` 第 1 行，75s 内只有这一个状态）。即"上一条已完成的终态"会一直挂着，直到下一条 `turn.started` 落库。
  - `/view` 的 `running` 里 `startedAt` = HTTP 接受时刻（`turn-control.js:8`），`completed` 里 `startedAt` = trace 的 `turn.started.createdAt`（`execution-recovery.js:71`）；两者口径不同（实测相差 22ms，§7），该字段不能当"回合开始时间"用。
- 触发条件（按实际概率）：
  1. 上一回合刚结束、`memory/extract` 仍在 settle（commit 后 ~1.7–5.5s）时玩家再次发送——本作回合约 8–12s，快速玩家/连点"继续/选项"会命中；
  2. 玩家在上一回合仍 running 时通过舞台直发兜底（1f4aeb2 已去掉发送前拦截，`story-panel.js:203-226`；当前工作树同类代码在 `story-panel.js:203-216`）再发一次：第二请求排队，等第一回合释放 `activeTurns` 后、settle 期间 `/view` 变成上一回合 `completed`；
  3. 首次 `ensureEmbeddingLock` 网络 probe 期间。
- 对舞台/文本状态机的影响：`map.js:247-284` 的 1.5s 轮询拿到 `completed/failed` → `setComposerState("idle")`（`map.js:269-273`）→ 舞台解除等待（`wg-generating` 移除，`map.js:197`）→ `storyPanel.clearPending()`（`map.js:198-200`）→ 玩家可再次点发送/选项；服务端此时还在排队，随后才真正开始回合（而且排队的第二回合在 `/view` 变成 `running` 时，客户端已经在 idle 状态，没人再"等"它）。文本侧内置输入框的 disabled 由应用自己的 action 流驱动，通常仍 disabled；但舞台侧的"可发送"状态已错。
- 建议修法：`/view.execution` 增加显式 `queued`/`accepted` 态：把 `waitingRequests`（含 requestId、acceptedAt、turnId）暴露出来；`getSessionExecutionStatus` 的判定顺序改为 `accepted → running → terminal`；服务端在 accept 时写一条 `turn.accepted`（trace 或总线）事件；客户端轮询遇到 `queued/accepted` 不得复位，且应把 `execution.turnId/requestId` 与本次发送的 requestId 关联。

### F-服务端-02 ｜ 订阅通道不覆盖终止路径：失败/中止回合在总线上完全静默（致命）

- 位置：`server/node_modules/@covel/runtime/src/commit/commit-execution.js:42-44,102-117`；`server/src/routes/api/actions.js:836-850,851-902,858-869`；`server/node_modules/@covel/runtime/src/trace/session-trace-recorder.js:14-20`；`server/node_modules/@covel/runtime/src/trace/turn-emitter.js:43-58`。
- 事实证据：
  - committed 检查在发总线事件之前：`if (outcome.status !== "committed") return { ...outcome, snapshotFailed: false };`（`commit-execution.js:42-44`），因此失败/中止的回合**不会**发 `game/turn.completed`。
  - `committed:false` 的终态只以 trace `turn.completed` 存在（`actions.js:781-793`），而 trace 事件的 `topic="trace"` 被客户端 topics 排除，且 **trace 事件不进 ring buffer**（`event-bus.js:216-223`）。
  - `turn.failed` 由 `actions.js:858-869` 直接 `store.addTraceEvent` 写入，**不经过 eventBus**；`error.occurred`（`actions.js:892-902`）与 `execution.completed`（`actions.js:836-850`）只写当前 POST 的 action 流。
  - 实测回放：1000 帧里 `turn.started` 11、`turn.completed` 6，且 `turn.completed` 只对应 5 个 player 回合 + 上一边界回合；**没有任何 `turn.failed`/`error.occurred`**。会话 9afbc759/3b34cd1c 在 DB 中明确是 `commit_status=failed`，但总线上不会出现对应终态。
  - 实测（repro-runner 提供）：真实 `/api/events/stream` 31 帧的命名集合 = `[system.connected, turn.started, runtime.started, runtime.completed, runtime.failed]`，**无 `execution.*`、无 `error.occurred`、无 `turn.failed`**（`audit/repro/logs/SSE_named-events.json`）；失败回合只能从 `runtime.failed` 间接猜"某个 runtime 挂了"，而那不是回合终态。
- 触发条件：任何回合失败（模型未配置、story runtime failed、proposal commit 失败、form validator 失败、ActionRejected、锁超时、玩家 abort）以及 abort-before-start。
- 影响：只消费 `/api/events/stream` 的舞台侧（`map.js`）**没有任何服务端终止信号可等**：`error.occurred`、锁忙、`ActionRejected`、abort 全都不可达（详见 F-04 的"可依赖终止信号"清单）。它只能靠 `input.disabled`（DOM 反推）与 `/view` 轮询；一旦两者都失效（应用卸载输入框、轮询命中 stale 终态后不再轮询），状态机就没有"服务端已结束"的依据。反方向，若客户端改为监听 `turn.completed`，失败回合仍然静默。
- 建议修法：在 `sessionEventBus` 上对**每个**回合发统一的终态事件（如 `game/turn.ended`，payload `{turnId, committed, abortReason, error, requestId}`），成功/失败/中止都发；`turn.failed`、`error.occurred` 也进总线；为 0-output 的 abort-before-start 写一条带 `turnId` 的终态 trace，使 `/view` 与总线一致。

### F-服务端-03 ｜ 订阅帧全部是命名 SSE 帧，`map.js` 只监听 `message`：SSE 分支 0 覆盖（高）

- 位置：`server/src/routes/api/subscribe.js:60-62,146-155`；`server/web-dist/linzhou-map/map.js:204-241`（当前 `map.js:209,217`）。
- 事实证据：
  - 服务端写帧：`stream.writeSSE({ id, event: deriveSseEventName(event), data })`（`subscribe.js:150-154`），`deriveSseEventName(event) = event.type`（`subscribe.js:60-62`）；`event.type` 来自 `buildSubscriptionEvent` 的 `_subType ?? topic`（`event-bus.js:14-28`）。实测回放帧名见 §6（`event:runtime.started` 等），`system.connected`/`system.heartbeat` 也是命名帧（`subscribe.js:230-241,284-292`）。
  - 客户端：`source.addEventListener("message", …)`（`map.js:217`）。按 EventSource 语义，只有**没有** `event:` 字段的帧才派发给 `message`；服务端不存在这种业务帧 → `sse-started`/`sse-done` 永不执行。
  - 参照：内置前端 bundle 用自定义流解析器并按 `event.type` 分发、还处理 `system.reset`/`system.connected`（`server/web-dist/assets/button-*.js` 内 `function dh(...)`），说明服务端契约本身可用，`map.js` 是唯一用错监听方式的客户端。
  - 实测（repro-runner 提供）：真实流 31 帧全部是 `event:` 命名帧、0 个无名帧；运行期在 `map.js` 上观察到的 `message` 事件计数为 **0**（`audit/repro/logs/SSE_named-events.json`）。即 `subscribeComposerState` 的事件回调在任何情况下都不会被调用。
- 触发条件：恒常（任何环境）。
- 影响：`map.js:141` 注释宣称"2→1：服务端 SSE 的 execution.completed / *.failed"驱动状态机——该路径不存在；舞台侧只剩 1.5s 的 DOM/轮询兜底（`map.js:331-332`），这也解释了为什么每次都要靠补丁"兜底"。
- 建议修法：客户端改为 `source.addEventListener("game", …)` 逐类型监听，或统一走 `message`（服务端把 `event:` 去掉改为 `data:` + `type` 字段）。同时按 F-04 修正类型集合。

### F-服务端-04 ｜ 客户端认的事件类型与服务端真实类型不匹配；失败/中止/拒收/锁忙之后没有任何可依赖的终止信号（高）

- 位置：`server/web-dist/linzhou-map/map.js:224-237`；服务端真实类型见 §6。
- 事实证据：
  - 客户端只认 `type === "execution.started"`、`type === "execution.completed"`、`/failed$/i`、`/^error$/i`。服务端订阅通道从不发送 `execution.*`（F-服务端-02），`error.occurred` 也不在总线。
  - `/failed$/i` 会命中 `runtime.failed`（单 runtime 失败，不代表回合结束）与 `proposal.failed`（提案失败，回合仍可能 commit）；`/^error$/i` 在服务端没有对应类型（实际叫 `error.occurred`）。repro-runner 抓到的真实帧集合里就包含 `runtime.failed`（`audit/repro/logs/SSE_named-events.json`）——一旦把 `message` 监听修成按类型监听，单 runtime 失败会在回合仍进行时被当成"回合失败"提前置 idle。
  - **"error.occurred / 锁忙 / ActionRejected / abort 之后客户端到底能依赖什么"**：
    - `/api/events/stream`：**什么都不发**（本页 F-02/F-05）。流本身只会在 `system.reset`（epoch 变化/回放 gap）或 `session.invalidated` 时关闭/重置；正常失败回合没有帧。
    - `GET /view`：下一次轮询才会反映（`failed`/`idle`/上一回合终态），且有 F-01 的 stale 窗口。
    - `POST /api/actions` 的响应流：有 `error.occurred` / `execution.completed{committed:false}`——但只有"发起该 POST 并自己读流"的客户端拿得到；舞台写入内置输入框的常规发送路径里，读流的是内置前端，`map.js` 拿不到。`map.js` 的直发兜底 `postActionDirect` 才会自己读（`map.js:868-950`），且它把 `execution.completed{committed:false}` 当成功（F-11）。
  - 即使把监听修好（F-03），失败回合也不会被 `turn.completed` 覆盖，`runtime.failed` 反而会在回合进行中提前置 idle。
- 触发条件：修正 F-03 之后立即暴露；当前是死代码。
- 影响：错误的"终止信号集合"会导致两类反向不同步——回合仍在跑时 UI 已 idle（`runtime.failed`）与回合已失败时 UI 一直 generating（无终态）。
- 建议修法：以 F-02 的统一 `turn.ended` 为唯一终态依据；客户端类型集合改为 `turn.started`/`turn.ended`（+ `turnId` 关联），并显式忽略 `manualTrigger`/background 回合（F-05）。

### F-服务端-05 ｜ background/detached job 回合在总线上只发 `turn.started`、不发 `turn.completed`，且外观与玩家回合相同（高）

- 位置：`server/node_modules/@covel/runtime/src/turn-executor/turn-executor.js:117-129`；`server/node_modules/@covel/runtime/src/commit/commit-execution.js:102-117`；`server/src/routes/api/plugin-rpc/runtime-turn.js`（background turn 走 `executeTurn`，无 trace `turn.started`）。
- 事实证据（实测回放）：
  - e87f5071 的 ring buffer 中 11 个 `turn.started`：5 个 player、6 个 background（DB `turn_results.origin=background`）；6 个 background **全部没有** `turn.completed`。
  - 例：总线 `turn.started turnId=f0376f0e… @09:50:04.108`（player 回合完成 41ms 后），DB 中该 turn 是 `origin=background, commit_status=committed, created_at=09:50:07.305`；该 turnId 无 trace `turn.started`（`玩家数据/tmp/db-probe11.js`：只有 function/gateway/hook/proposal 类 trace）。
  - `turn.started` payload 只有 `{turnId, sessionId, manualTrigger?}`（`turn-executor.js:117-129`），**没有 origin/requestId**；continuation 回合连 `manualTrigger` 都没有，与玩家回合不可区分。
- 触发条件：每回合后的 memory/extract、图片/维度等 detached job。
- 影响：任何"看到 `turn.started` 就置 generating"的修法都会因为 background 回合永久卡住（没有对应 completed）；或把后台任务误当玩家回合。这也是 `/view` 不能直接用总线事件替代的原因之一（`/view` 只锚定有 trace 的回合，恰好规避了 background 回合，但代价是 F-01/F-08）。
- 建议修法：总线回合事件带显式 `origin`（player/continuation/background/manual）与 `requestId`；只为 client-facing（player/continuation）回合发 `turn.started`；或让 `turn.ended` 覆盖 detached 回合并让客户端按 origin 过滤。

### F-服务端-06 ｜ 无 `requestId` 去重/幂等：重复发送会产生两个回合（高）

- 位置：`server/src/routes/api/actions.js:112,164`；`server/src/routes/api/turn-control.js:4-23`；`node_modules/@covel/shared/src/schemas/api-contract.js:41`；`server/src/routes/api/actions.js:304-313`；`server/web-dist/linzhou-map/map.js:868-882`。
- 事实证据：
  - `requestId` 只做格式校验（`api-contract.js:41`），`registerActionRequest` 不做任何查重（`turn-control.js:4-23`），全仓无按 requestId 的幂等表/唯一约束。
  - 唯一的去重是 `payload.inputMessageId`：仅当该消息已提交且 `metadata.turnId` 非空时拒绝（`actions.js:304-313`），**对运行中/未提交的重复请求无效**；且 `map.js` 直发 body 只有 `requestId/type/sessionId/payload.content`（`map.js:868-882`），**不带 `inputMessageId`**，所以直发路径连这个弱去重也没有。
  - `POST /api/actions` 对并发动作不是拒绝而是**排队**：两级 settled lock 会让第二个 POST 等第一个回合结束（`settled-session-lock.js:92-128`），HTTP 200 + SSE 已开，客户端看不出"被排队"。
  - `story-panel.js:207-215`（1f4aeb2 时）允许残留 pending 在 20s 后直接再次发送——这是对"卡死"的合理自救，但会把 F-01 诱发的重复发送从"被拦截"变成"真的再开一回合"。**该逻辑在审计收尾时已被外部删除**（当前工作树 `story-panel.js:203-228` 直接 `setPending`），所以这一条联动条件已消失；但只要 F-01 的误复位仍在，重复发送依然可能发生。
- 触发条件：客户端因 F-01 误复位后玩家再点一次；双击；SSE 断线后重试；多标签页；残留 pending 超 20s 后被再次点击。
- 影响：同一句话开出两个回合、玩家消息重复、两次消耗模型；`/view` 的 `requestId` 只能显示最新回合的，旧请求不可见。这正是"舞台/文本两侧都以为可以发，于是都发"的服务端放大器。
- 建议修法：服务端维护 `(sessionId, requestId)` 幂等窗口（如最近 10 分钟，随 trace/DB 持久化），重复请求返回 409 `duplicate_request` 或直接返回已有回合状态；`/view` 暴露 `queued` 队列；`map.js` 直发补 `inputMessageId`。

### F-服务端-07 ｜ 锁忙返回 `running` 语义过宽、无 identity；2.5s 客户端防抖因 `composerSendAt` 未赋值而无效（中高）

- 位置：`server/src/routes/api/actions/execution-recovery.js:44-51`；`server/src/lib/session-lock.js:26-32`；`server/src/routes/api/bootstrap.js:514`；`server/web-dist/linzhou-map/map.js:185,267-274`。
- 事实证据：
  - `lock.tryWithLock` 失败即 `{state: result2.reason === "busy" ? "running" : "unknown"}`（`execution-recovery.js:50`），不给 `turnId`；而 sessionLock 的持有者远不止玩家回合：session patch、事件 emit、快照、runtime job commit（`settled-session-lock.js:92-127`、`event-dispatch.js:134`、`runtime-turn.js:222-235` 等）都会让 `/view` 报 running。
  - 客户端只做布尔判断（`map.js:269-273`），无法区分"我的回合在跑"与"别的写操作占了锁"；`unknown` 不在客户端的状态集合里（`map.js:258-264`），Postgres 部署下锁池耗尽会让它永远不复位。
  - 1f4aeb2 的 2.5s 防抖：`let composerSendAt = 0;`（`map.js:185`）**全仓没有任何赋值**（`Select-String composerSendAt` 只有声明与读取），因此 `Date.now() - composerSendAt > 2500`（`map.js:267`）恒为真——防抖完全没生效；即使赋值，实测 settle 窗口 1.7–5.5s（F-01）仍会击穿 2.5s。
- 触发条件：任意写操作占锁期间轮询；pg 部署的锁池耗尽；客户端"假 idle"窗口内。
- 影响：一方面可能让 UI 在不该复位时保持 generating（锁被后台写持有），另一方面（更常见）防抖失效导致 F-01 立即生效。
- 建议修法：锁忙时返回 `{state:"running", kind:"lock", holder?}` 或 `unknown` 并带原因；`/view` 的 running 优选 activeTurn（有 turnId）；客户端改为"必须有 turnId 且与本次 requestId 匹配才认为是自己的回合"，并为 `unknown` 提供兜底。

### F-服务端-08 ｜ `/view` 以"最新 trace `turn.started`"为锚，无法关联"玩家本次发送"，且 origin 标注有误（中）

- 位置：`server/src/routes/api/actions/execution-recovery.js:56-77`；`server/src/routes/api/actions.js:424-434,489`。
- 事实证据：
  - `readExecutionStatus` 取"该会话最新一条 `turn.started`"（`execution-recovery.js:57-61`），没有"最近一次被接受的请求"概念；`requestId` 只从 trace payload 里带出（`:74`），因此 stale 窗口里客户端拿到的是**上一回合**的 `turnId/requestId`（实测见 F-01）。
  - background 回合不写 trace `turn.started`（实测：`f0376f0e` 无 turn.started trace），`runtime retry` 却写 trace `turn.started` 且 `origin` 错误地记为 `player`（`turnStarted.origin = turnOrigin`，`actions.js:427`，而 `turnInput.origin = isRuntimeRetry ? "manual" : turnOrigin`，`actions.js:489`）。
- 触发条件：任何"用 /view 的 turnId/requestId 判定这是不是我刚发的回合"的客户端逻辑。
- 影响：客户端无法把 `/view` 状态与自己的请求对齐；`origin` 误导"本回合是不是玩家回合"的统计/恢复逻辑。
- 建议修法：/view 返回最近一次被接受请求的 `requestId`（含排队态）；trace 统一记录 `origin=manual` 的 runtime 重试；为 background 回合写独立的 trace 类别或显式标注，不混入 player 回合语义。

### F-服务端-09 ｜ abort 被呈现为 `failed` 且可重试；abort-before-start 没有任何记录（中）

- 位置：`server/src/routes/api/actions/execution-recovery.js:89-98,101-111`；`server/src/routes/api/actions.js:259-270,727,784-793,836-850`；`server/node_modules/@covel/runtime/src/commit/finalize-execution.js:335-336,522-541`。
- 事实证据：
  - `finalize-execution.js:335-336` 对 `abortReason` 直接抛错 → `commit_status=failed`（`:522-541`）；`actions.js:784-793` 写 `turn.completed{committed:false,abortReason}`；`readExecutionStatus` 只要看到 `committed===false` 就判 `failed`（`execution-recovery.js:96`），`abortReason` 只是附加字段。
  - `assertRecoverableTurn`（`execution-recovery.js:101-111`）允许 `failed` 且 `retry` 存在时重试；玩家主动 abort 的回合带着 `turn.started.recoveryAction`（`actions.js:430-433`）→ 会被当成"可恢复失败"提供重试，可能重新发送玩家消息。
  - abort-before-start：`stopBeforeStart`（`actions.js:259-270`）对非 continuation 不写任何 trace，只在 action 流写 `execution.completed{abortReason}`；`/view` 返回上一回合状态或 idle，与"玩家刚中止了一个动作"的事实不符。
- 触发条件：玩家点停止；回合开始前被 abort/被请求信号中止。
- 影响：舞台/文本恢复 UI 无法区分"失败"与"玩家主动中止"；abort 后 `/view` 可能显示上一回合的 `completed`（客户端误认为尚未开始）。`map.js:263` 已在检查 `cancelled`，但服务端永不返回该状态。
- 建议修法：增加 `aborted` 终态（或 `failed` + `kind:"aborted"`），abort 后不提供 retry；abort-before-start 也写一条带 turnId 的 `turn.started{abortedBeforeStart}`+`turn.completed{committed:false,abortReason}`（或 `turn.aborted`）以让 `/view` 有记录。

### F-服务端-10 ｜ 服务端自己的 ui-slots 消费者依赖 4 个永不出现的事件类型，失败回合的 WIP 槽不会被清理（中）

- 位置：`server/src/ui-slots/host.js:20-27,185-221`；对照 `commit-execution.js:42-44,102-117` 与 `actions.js:836-902`。
- 事实证据：`terminalEvents = {turn.completed, turn.failed, execution.completed, execution.aborted, execution.commit_failed, error.occurred}`（`host.js:20-27`），但总线只会出现 `turn.completed`（且仅 committed）；`turn.failed`/`error.occurred` 由 actions 只写 trace/action 流，`execution.*` 从不进总线。`host.js:208-220` 依赖该集合清理 `ui.slot.preview`。
- 触发条件：回合失败/中止（尤其舞台 `ui.slot.preview` 已发出的情况）。
- 影响：失败回合后舞台预览槽可能残留上一回合的"执行中"内容（本项目的 stage.direction 预览），与"服务端已结束但 UI 仍显示执行中"直接相关；下一成功回合才会覆盖。
- 建议修法：随 F-02 补齐总线终态事件；`terminalEvents` 增加 `turn.ended`。

### F-服务端-11 ｜ `execution.completed` 一事件两义（成功/失败），`resync` 无强制，直发路径把失败提示成"已完成"（中）

- 位置：`server/src/routes/api/actions.js:836-850`；`server/src/lib/model-failure-hint.js:51-65`；`server/web-dist/linzhou-map/map.js:918-930`。
- 事实证据：失败回合同样以 `execution.completed` 收尾，payload 用 `committed:false`、`error`、`errorCode`（`decorateCompletion` 在模型未配置时替换文案，`model-failure-hint.js:51-65`）；`map.js:921-922` 只要 `type==="execution.completed"` 就 `settlePending("回应已完成，可以继续行动。")`，不看 `committed`/`error`；`resync:true`（`fanOutFailed`，`actions.js:844`）也没有任何客户端处理。
- 触发条件：commit 失败、模型未配置、fan-out 失败。
- 影响：直发路径把回滚的回合当成功；`resync` 场景下客户端可能永久缺失被丢弃的提交事件，而 `/view` 是唯一真相（`map.js` 的 `refresh()` 不读 `/view`，只读 plugin data，见 `map.js:1939-2014`）。
- 建议修法：拆分 `turn.succeeded`/`turn.failed` 事件；或客户端在 `committed:false` 时按失败处理、`resync:true` 时强制拉 `/view` 重建。

### F-服务端-12 ｜ continuation 期间 `running` 的 `turnId` 落后一回合（低）

- 位置：`server/src/routes/api/turn-control.js:26-47,90-97`；`server/src/routes/api/actions.js:817-835`。
- 事实证据：`entry.turnId` 只在 `beginTurn` 时更新；continuation 的第一回合结束后到第二回合 `beginTurn` 之前，`getActiveTurn` 返回第一回合的 `turnId`，而 `turn.started` trace 最新也可能是第一回合（其 `turn.completed` 已存在）→ `/view` 短暂出现"running 的 turnId 已有 completed"。
- 触发条件：setup→playing 的开局 continuation 间隙（毫秒级）。
- 影响：若客户端用 turnId 关联终态，可能把第一回合的 completed 当成当前回合结束。
- 建议修法：在 continuation 预处理阶段就更新 activeTurn 的 turnId（或暴露 `phase:"continuation"`）。

## 存疑/未验证项

1. **"accepted 之后仍返回旧终态"已获直接样本（短窗口变体），但 settle 拉长版窗口仍未直接抓到**：repro-runner 的 `audit/repro/logs/A_view-race.json` 在 8 轮真实 POST 中 3 轮抓到 `/view` 返回上一回合 `failed` + 旧 turnId/requestId（窗口 28–56ms，均值 41ms；按 1.5s 轮询命中率 0.0373）。该环境无 background job（`job_status` 0 行），所以没测到 1.7–5.5s 的 settle 变体；该变体由「player 回合 commit → memory/extract commit 间隔实测 n=62」+「settle 等待发生在 sessionLock 之外」两条证据支撑，属机制推断。另注：repro 的上一回合终态是 `failed`（无模型 key），`map.js` 对 `failed` 与 `completed` 走同一置 idle 分支，因此等价。
2. **EventSource 命名帧行为**：按 WHATWG 规范（只有无 `event:` 的帧派发给 `message`）推导；repro-runner 已在运行期佐证 `map.js` 的 `message` 事件计数为 0（`audit/repro/logs/SSE_named-events.json`），但未在 headless Chrome 里做"按类型监听会收到"的正向对照。
3. **Postgres 部署**：`unknown` 状态、跨 pod transport 下 `turn.completed` 的顺序/重复、锁池耗尽时的 `/view` 语义均未实测；本次运行实例是 sqlite + in-process lock。
4. **失败回合 `ui.slot.preview` 的实际残留**：F-10 是静态推导（总线无终态事件），未实机观察失败回合后舞台预览槽的具体残留时长/内容。
5. **`/view` 与快照的非原子性**：`view-route.js:19-24` 先算 execution 再 buildSnapshot，快照中的消息/状态与 execution 字段可能来自不同瞬间；未构造并发场景实测其可见影响。
6. **客户端仍在变动**：审计期间客户端文件被外部提交到 `1f4aeb2`，收尾时 `story-panel.js` 又被外部删除"20s 残留等待放行"、`map.css` 微调（`map.js` 未变；见开头版本漂移备注，已把受影响引用改为双版本标注）。`composerSendAt` 未赋值、`hasAuthHeaders` 仍未定义等已按当前版本记录；若后续提交修掉这些，F-01/F-06/F-07 的"客户端补偿无效/重复发送"结论需按新版本复核（服务端结论不受影响）。
7. **`traces.js` 侧**：`/api/traces` 的 turn 汇总（`traces.js:12-39`）与服务端 `readExecutionStatus` 是两套独立推导；本次未审计二者在边界数据（无 turnResults 的失败回合）上的口径差异。
