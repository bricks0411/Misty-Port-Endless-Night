/**
 * C_sid-gate.mjs —— 验证 map.js 对 sid 前缀 wugang-changye- 的订阅/轮询门槛。
 *
 * 真实页面运行时打点（不是静态推断）：
 *   C1 打开 /session?sid=other-world-repro-123（非 wugang-changye- 前缀、且会话不存在）：
 *      拦截 EventSource 构造与 fetch，确认 map.js 启动时是否订阅 SSE。
 *   C2 在 C1 页面里放一个合成「发送」键并点击（命中 map.js 全局 text-send 监听）：
 *      确认 generating 之后 syncComposerFromServer 是否仍会轮询 /view（用堆栈归属到 map.js）。
 *   C3 打开真实 wugang-changye- 会话页：确认 map.js 启动即建 EventSource，并观察 /view 轮询归属
 *      （区分 map.js 的 syncComposerFromServer 与应用自身轮询）。
 *
 * 用法：runtime\node.exe audit\repro\C_sid-gate.mjs
 */
import { CDP, cdpPort, createApi, postAction, saveJson, sleep } from "./lib.mjs";

const cdp = await CDP.connect(cdpPort());
await cdp.setDeviceMetrics(1440, 960);

// 自动打点：EventSource 构造 + fetch 调用及堆栈
await cdp.addInitScript(`(() => {
  window.__repro = { eventsources: [], fetches: [], classMutations: [] };
  const NativeES = window.EventSource;
  if (NativeES) {
    const wrapped = function (...args) {
      window.__repro.eventsources.push({ at: Date.now(), url: String(args[0]) });
      return new NativeES(...args);
    };
    wrapped.prototype = NativeES.prototype;
    wrapped.CONNECTING = NativeES.CONNECTING;
    wrapped.OPEN = NativeES.OPEN;
    wrapped.CLOSED = NativeES.CLOSED;
    window.EventSource = wrapped;
  }
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    window.__repro.fetches.push({ at: Date.now(), url, method: init?.method ?? "GET", stack: (new Error().stack || "").split("\\n").slice(1, 6).join(" | ") });
    return nativeFetch(input, init);
  };
  new MutationObserver(() => {
    window.__repro.classMutations.push({ at: Date.now(), generating: document.documentElement.classList.contains("wg-generating") });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
})()`);

// ── C1 + C2：非 wugang-changye- 前缀 sid（真实页面，注入点仅为合成发送键） ──
const NON_PREFIX = "other-world-repro-123";
await cdp.navigate("http://127.0.0.1:17836/session?sid=" + encodeURIComponent(NON_PREFIX), 6000);
const c1 = await cdp.evaluate(`(() => ({
  url: location.href,
  bodyHead: document.body.innerText.slice(0, 300),
  eventSources: window.__repro.eventsources,
  viewFetches: window.__repro.fetches.filter((f) => /\\/view(\\?|$)/.test(f.url)),
  eventsFetch: window.__repro.fetches.filter((f) => /\\/events\\/stream/.test(f.url)),
  allFetches: window.__repro.fetches.map((f) => f.url).slice(0, 20),
}))()`);
console.log("C1 非前缀页:", JSON.stringify({ eventSources: c1.eventSources, viewFetches: c1.viewFetches.length, allFetches: c1.allFetches.slice(0, 8) }, null, 2));

const beforeClick = await cdp.evaluate(`(() => window.__repro.fetches.length)()`);
const c2Click = await cdp.evaluate(`(async () => {
  const wrap = document.createElement("div");
  wrap.setAttribute("data-testid", "game-composer");
  const button = document.createElement("button");
  button.setAttribute("aria-label", "发送");
  button.textContent = "发送";
  wrap.append(button);
  document.body.append(wrap);
  const before = window.__repro.fetches.length;
  button.click();
  const generatingAfterClick = document.documentElement.classList.contains("wg-generating");
  await new Promise((r) => setTimeout(r, 2600));
  const fetches = window.__repro.fetches.slice(before);
  wrap.remove();
  return {
    generatingAfterClick,
    fetches,
    viewFetches: fetches.filter((f) => /\\/view(\\?|$)/.test(f.url)),
    generatingNow: document.documentElement.classList.contains("wg-generating"),
  };
})()`);
const c2 = { beforeClick, ...c2Click };
saveJson("C_nonprefix.json", { nonPrefix: NON_PREFIX, c1, c2 });
console.log("C2 合成发送后:", JSON.stringify({ generatingAfterClick: c2.generatingAfterClick, viewFetchCount: c2.viewFetches.length, viewFetches: c2.viewFetches.slice(0, 3), generatingNow: c2.generatingNow }, null, 2));
await cdp.screenshot("audit/repro/C_nonprefix.png");

// ── C3：真实 wugang-changye- 会话页 ──
const api = createApi();
const session = await api.createSession();
const sid = session.id;
await api.putMode(sid, "story").catch(() => {});
const startAction = await postAction(api, {
  requestId: crypto.randomUUID(), type: "start_session", sessionId: sid, payload: {},
}, { timeoutMs: 25000 });
console.log("C3 会话:", sid, "start 事件数:", startAction.events.length);
const [name, ...rest] = api.cookie.split("=");
await cdp.setCookie({ name, value: rest.join("="), url: "http://127.0.0.1:17836/api" });

const cdp2 = await CDP.connect(cdpPort());
await cdp2.setDeviceMetrics(1440, 960);
await cdp2.setCookie({ name, value: rest.join("="), url: "http://127.0.0.1:17836/api" });
await cdp2.addInitScript(`(() => {
  window.__repro = { eventsources: [], fetches: [], classMutations: [] };
  const NativeES = window.EventSource;
  if (NativeES) {
    const wrapped = function (...args) {
      window.__repro.eventsources.push({ at: Date.now(), url: String(args[0]) });
      return new NativeES(...args);
    };
    wrapped.prototype = NativeES.prototype;
    wrapped.CONNECTING = NativeES.CONNECTING;
    wrapped.OPEN = NativeES.OPEN;
    wrapped.CLOSED = NativeES.CLOSED;
    window.EventSource = wrapped;
  }
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    window.__repro.fetches.push({ at: Date.now(), url, method: init?.method ?? "GET", stack: (new Error().stack || "").split("\\n").slice(1, 6).join(" | ") });
    return nativeFetch(input, init);
  };
})()`);
await cdp2.navigate(`http://127.0.0.1:17836/session?sid=${encodeURIComponent(sid)}`, 7000);
const c3 = await cdp2.evaluate(`(() => ({
  eventSources: window.__repro.eventsources,
  viewFetches: window.__repro.fetches.filter((f) => /\\/view(\\?|$)/.test(f.url)).slice(-10),
  eventsFetches: window.__repro.fetches.filter((f) => /\\/events\\/stream/.test(f.url)),
  stageView: !!document.querySelector('[data-testid="stage-view"]'),
}))()`);
const viewByMap = (c3.viewFetches ?? []).filter((f) => /linzhou-map\/map\.js/.test(f.stack ?? ""));
const viewByApp = (c3.viewFetches ?? []).filter((f) => !/linzhou-map\/map\.js/.test(f.stack ?? ""));
saveJson("C_prefix.json", { sid, c3 });
console.log("C3 前缀会话页:", JSON.stringify({
  eventSources: c3.eventSources,
  viewFetchCount: c3.viewFetches?.length,
  viewByMap: viewByMap.length,
  viewByApp: viewByApp.length,
  viewStackSample: c3.viewFetches?.[0]?.stack ?? null,
  stageView: c3.stageView,
}, null, 2));
await cdp2.screenshot("audit/repro/C_prefix.png");

const summary = {
  nonPrefix: {
    eventSourceCount: c1.eventSources.length,
    mapSubscribeComposerState: c1.eventSources.some((e) => /events\/stream/.test(e.url)) ? "yes" : "no",
    viewFetchBeforeSend: c1.viewFetches.length,
    viewFetchAfterSyntheticSend: c2.viewFetches.length,
    viewFetchStacks: c2.viewFetches.map((f) => f.stack).slice(0, 3),
    generatingAfterClick: c2.generatingAfterClick,
  },
  prefix: {
    eventSourceCount: c3.eventSources.length,
    eventSourceUrls: c3.eventSources.map((e) => e.url),
    viewFetchByMapJs: viewByMap.length,
    viewFetchByApp: viewByApp.length,
    appPollsView: viewByApp.length > 0,
  },
  verdict: {
    sseGatedByPrefix: c1.eventSources.length === 0 && c3.eventSources.length > 0,
    viewPollingNotFullyGated: c2.viewFetches.length > 0,
    note: "非前缀 sid 页面里 map.js 启动时不建 EventSource；但点击发送把 composerState 置 generating 后，syncComposerFromServer 仍会轮询该 sid 的 /view（sceneState.session 被 mount() 无条件写成 URL sid）。",
  },
};
const path = saveJson("C_sid-gate.json", summary);
console.log("\n=== C 判定 ===");
console.log(JSON.stringify(summary.verdict, null, 2));
console.log("结果文件:", path);
console.log("SESSION_ID=" + sid);
console.log("COOKIE=" + api.cookie);
await cdp.close();
await cdp2.close();
