/**
 * SSE_named-events.mjs —— 验证 /api/events/stream 实际发送的 SSE 事件是「命名事件」
 * （event: execution.started），而 map.js 的 subscribeComposerState 只监听默认 "message" 事件。
 *
 * 方法（真实 API，不注入）：
 *   1. 建会话并跑一次 start_session（无 key → failed），使会话可继续发送；
 *   2. 用带 cookie 的 fetch 打开 /api/events/stream，原始读取 SSE 文本；
 *   3. 同时 POST 一条 send_message，抓取期间到达的原始帧；
 *   4. 统计帧里的 `event:` 字段与 data 里的 type，确认事件名。
 *
 * 用法：runtime\node.exe audit\repro\SSE_named-events.mjs
 */
import { BASE, createApi, postAction, saveJson, sleep } from "./lib.mjs";

const api = createApi();
const session = await api.createSession();
const sid = session.id;
console.log("临时会话:", sid);
await api.putMode(sid, "story").catch(() => {});
const start = await postAction(api, {
  requestId: crypto.randomUUID(), type: "start_session", sessionId: sid, payload: {},
}, { timeoutMs: 25000 });
console.log("start_session 事件数:", start.events.length);

// 打开原始 SSE 流
const controller = new AbortController();
const topics = "plugin,system,game,runtime,job,state";
const response = await fetch(
  `${BASE}/api/events/stream?sessionId=${encodeURIComponent(sid)}&topics=${encodeURIComponent(topics)}`,
  { headers: { cookie: api.cookie, accept: "text/event-stream" }, signal: controller.signal },
);
console.log("SSE 响应:", response.status, response.headers.get("content-type"));

const frames = [];
const rawChunks = [];
const decoder = new TextDecoder();
let buffer = "";
const reader = response.body.getReader();
(async () => {
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      rawChunks.push({ at: Date.now(), length: chunk.length, preview: chunk.slice(0, 400) });
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const named = /(?:^|\n)event: ([^\n]+)/.exec(frame)?.[1] ?? null;
        const dataLine = /(?:^|\n)data: (.*)/.exec(frame)?.[1] ?? null;
        let type = null;
        try { type = JSON.parse(dataLine)?.type ?? null; } catch { /* ignore */ }
        frames.push({ at: Date.now(), named, type, frame: frame.slice(0, 300) });
      }
    }
  } catch (error) {
    if (error.name !== "AbortError") console.log("SSE 读取错误:", error.message);
  }
})();

await sleep(1200); // 等连接建立
const action = await postAction(api, {
  requestId: crypto.randomUUID(), type: "send_message", sessionId: sid,
  payload: { content: "【复现SSE】测试事件命名。" },
}, { timeoutMs: 20000 });
console.log("send_message 事件数:", action.events.length);
await sleep(1500);
controller.abort();

const namedFrames = frames.filter((f) => f.named);
const unnamedFrames = frames.filter((f) => !f.named);
const summary = {
  sessionId: sid,
  status: response.status,
  frameCount: frames.length,
  namedCount: namedFrames.length,
  unnamedCount: unnamedFrames.length,
  namedEventNames: [...new Set(namedFrames.map((f) => f.named))],
  frameTypes: [...new Set(frames.map((f) => f.type).filter(Boolean))],
  samples: frames.slice(0, 60),
  rawChunks: rawChunks.slice(0, 8),
  mapJsListener: 'server/web-dist/linzhou-map/map.js:214 source.addEventListener("message", ...) —— 只监听默认 message 事件',
  verdict: {
    serverUsesNamedEvents: namedFrames.length > 0,
    anyUnnamedMessageFrame: unnamedFrames.length > 0,
    mapJsMessageListenerWouldFire: unnamedFrames.length > 0,
  },
};
const path = saveJson("SSE_named-events.json", summary);
console.log("\n=== 原始帧样例 ===");
for (const frame of frames.slice(0, 12)) console.log(JSON.stringify({ named: frame.named, type: frame.type }));
console.log("raw chunk 样例:", JSON.stringify(rawChunks.slice(0, 3)));
console.log("\n=== 判定 ===");
console.log(JSON.stringify(summary.verdict, null, 2));
console.log("结果文件:", path);
console.log("SESSION_ID=" + sid);
console.log("COOKIE=" + api.cookie);
