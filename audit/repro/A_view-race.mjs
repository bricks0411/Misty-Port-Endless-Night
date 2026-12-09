/**
 * A_view-race.mjs —— 验证 POST /api/actions 被接受后、新回合 turn.started 落库之前，
 * GET /api/sessions/:id/view 的 execution.state 是否仍是上一回合终态（completed/failed）。
 *
 * 方法（真实 API，不注入；仅并发高频只读轮询）：
 *   1. 新建临时会话；无模型 key 时 start_session 会失败，同一会话由此获得一个稳定的
 *      failed 终态（当作"上一回合"终态；completed 与 failed 在客户端 map.js:255-263 同一分支）。
 *   2. 每轮：先启动 3 路高频 /view 轮询（约 5ms/次），记下 t0 后 POST /api/actions，
 *      记录每个 /view 的发起时间、返回时间与 execution.state。
 *   3. 事后只读查询 trace_events，取本轮 send_message 的 turn.started 落库时间；
 *      统计 [t0, turn.started) 窗口内 /view 是否仍返回上一回合终态。
 *
 * 用法：runtime\node.exe audit\repro\A_view-race.mjs
 */
import { createApi, postAction, readTraceEvents, saveJson, sleep, finishVersion, versionPair } from "./lib.mjs";

const version = versionPair();
const api = createApi();
const session = await api.createSession();
const sid = session.id;
console.log("临时会话:", sid);
await api.putMode(sid, "story").catch(() => {});

async function waitTerminal(timeoutMs = 20000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    last = await api.getView(sid);
    if (["failed", "completed", "interrupted", "idle"].includes(last.execution?.state)) return last;
    await sleep(80);
  }
  return last;
}

// 第一步：用一次失败的 start_session 建立"上一回合终态"
const startAction = await postAction(api, {
  requestId: crypto.randomUUID(), type: "start_session", sessionId: sid, payload: {},
}, { timeoutMs: 25000 });
console.log("start_session SSE 事件数:", startAction.events.length, "末事件:", startAction.events.at(-1)?.type);
const firstTerminal = await waitTerminal();
console.log("上一回合终态:", JSON.stringify(firstTerminal.execution));
const firstPrev = firstTerminal.execution;

const rounds = [];
for (let round = 1; round <= 8; round += 1) {
  const baseline = await waitTerminal();
  const prev = baseline.execution;
  const polls = [];
  let keepPolling = true;
  const pollLoop = async () => {
    while (keepPolling) {
      const issuedAt = Date.now();
      try {
        const view = await api.getView(sid);
        polls.push({
          issuedAt, at: Date.now(), state: view.execution?.state, turnId: view.execution?.turnId,
          requestId: view.execution?.requestId,
        });
      } catch (error) {
        polls.push({ issuedAt, at: Date.now(), error: String(error.message ?? error) });
      }
      await sleep(5);
    }
  };
  const pollers = [pollLoop(), pollLoop(), pollLoop()];
  await sleep(20);
  const requestId = crypto.randomUUID();
  const t0 = Date.now();
  const action = await postAction(api, {
    requestId, type: "send_message", sessionId: sid,
    payload: { content: `【复现A】第 ${round} 轮：请把刚才看到的细节再说一遍。` },
  }, { timeoutMs: 30000 });
  keepPolling = false;
  await Promise.all(pollers);
  const terminal = await waitTerminal();

  // 用 requestId 找到本轮的 turn.started
  const trace = await readTraceEvents(sid, ["turn.started"]);
  const started = trace.filter((event) => event.payload?.requestId === requestId).at(-1);
  const startedAtMs = started ? Date.parse(started.created_at) : null;
  const stale = polls.filter((poll) =>
    poll.state && ["completed", "failed", "interrupted", "idle"].includes(poll.state) &&
    poll.turnId === prev.turnId &&
    poll.issuedAt >= t0 &&
    (startedAtMs === null || poll.at <= startedAtMs + 5),
  );
  const roundSummary = {
    round,
    t0,
    previousTerminalState: prev.state,
    previousTurnId: prev.turnId,
    actionTurnId: action.events[0]?.payload ? undefined : undefined,
    actionSSE: {
      status: action.status, headersAt: action.headersAt, eventCount: action.events.length,
      firstExecutionStartedAt: action.events.find((e) => e.type === "execution.started")?.at ?? null,
      lastEventAt: action.events.at(-1)?.at ?? null,
    },
    newTurnStartedAt: started?.created_at ?? null,
    newTurnStartedAtMs: startedAtMs,
    clientWindowMs: startedAtMs ? startedAtMs - t0 : null,
    pollCount: polls.length,
    staleHits: stale.length,
    staleSamples: stale.slice(0, 6),
    finalState: terminal.execution?.state,
    finalTurnId: terminal.execution?.turnId,
  };
  rounds.push(roundSummary);
  console.log(
    `round${round}: t0→turn.started=${roundSummary.clientWindowMs}ms, polls=${polls.length}, ` +
    `staleHits=${stale.length}, prev=${prev.state}, final=${terminal.execution?.state}`,
  );
  if (stale.length) console.log("   stale 样例:", JSON.stringify(stale.slice(0, 3)));
}

const totalStale = rounds.reduce((sum, round) => sum + round.staleHits, 0);
const windows = rounds.map((round) => round.clientWindowMs).filter((value) => typeof value === "number");
const summary = {
  sessionId: sid,
  version: finishVersion(version),
  previousTerminalState: firstPrev,
  rounds,
  aggregate: {
    rounds: rounds.length,
    totalStaleHits: totalStale,
    roundsWithStale: rounds.filter((round) => round.staleHits > 0).length,
    windowMs: { min: Math.min(...windows), max: Math.max(...windows), avg: Math.round(windows.reduce((a, b) => a + b, 0) / windows.length) },
    // 客户端 map.js 的 syncComposerFromServer 每 1500ms 一次；命中概率 ≈ 窗口/1500
    pollIntervalMs: 1500,
    hitProbabilityPerSend: Number((Math.max(...windows) / 1500).toFixed(4)),
  },
  verdict: {
    staleTerminalStateObserved: totalStale > 0,
    provesServerReturnsPreviousTurnStateBeforeNewTurnStarts: totalStale > 0,
    clientWouldResetGeneratingToIdle: totalStale > 0,
    note: "无模型 key，无法构造 completed 终态；本轮用 failed。map.js:255-263 对 completed/failed/interrupted/idle 走同一置 idle 分支。",
  },
};
const path = saveJson("A_view-race.json", summary);
console.log("\n=== 判定 ===");
console.log(JSON.stringify(summary.aggregate, null, 2));
console.log(JSON.stringify(summary.verdict, null, 2));
console.log("结果文件:", path);
console.log("SESSION_ID=" + sid);
console.log("COOKIE=" + api.cookie);
