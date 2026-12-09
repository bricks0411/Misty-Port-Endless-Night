/**
 * D_story-panel-reset.mjs —— 验证 story-panel.js 的 update() 在内容签名变化时会
 * 无条件 dispatch `wg:reset-generating`，从而在一回合真正结束前把 map.js 的 generating 置 idle。
 *
 * 构造（明确标注为注入构造）：
 *   1. 打开真实舞台视图会话页（stage-view + 现场记录面板存在）；
 *   2. 用 /view 拦截把服务端状态冻结为 running（模拟"回合仍在执行"）；
 *   3. 用合成发送键把 map.js 置 generating（不真正 POST /api/actions）；
 *   4. 通过真实插件数据 API 写入 guide/message 的新 __turnId + recap（真实的"回合中途数据更新"，
 *      面板 1.8s refresh 读到后 storyPanel.update() 签名变化）；
 *   5. 记录 wg:reset-generating 事件、wg-generating class 翻转、注入的 /view 响应，
 *      判断是否在 running 期间被置 idle。
 *
 * 用法：runtime\node.exe audit\repro\D_story-panel-reset.mjs
 */
import { CDP, cdpPort, createApi, postAction, saveJson, sleep } from "./lib.mjs";

const api = createApi();
const session = await api.createSession();
const sid = session.id;
console.log("临时会话:", sid);
await api.putMode(sid, "story").catch(() => {});
const startAction = await postAction(api, {
  requestId: crypto.randomUUID(), type: "start_session", sessionId: sid, payload: {},
}, { timeoutMs: 25000 });
for (let i = 0; i < 60; i += 1) {
  const v = await api.getView(sid);
  if (["failed", "completed", "idle"].includes(v.execution?.state)) break;
  await sleep(100);
}
console.log("起始 /view:", JSON.stringify((await api.getView(sid)).execution));

const cdp = await CDP.connect(cdpPort());
await cdp.setDeviceMetrics(1440, 960);
const [name, ...rest] = api.cookie.split("=");
await cdp.setCookie({ name, value: rest.join("="), url: "http://127.0.0.1:17836/api" });
await cdp.addInitScript(`(() => {
  window.__repro = { resets: [], classMutations: [], viewFetches: [], refreshedGuide: [] };
  document.addEventListener("wg:reset-generating", () => {
    window.__repro.resets.push({ at: Date.now(), generating: document.documentElement.classList.contains("wg-generating") });
  });
  new MutationObserver(() => {
    window.__repro.classMutations.push({ at: Date.now(), generating: document.documentElement.classList.contains("wg-generating") });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    if (/\\/guide\\/message/.test(url)) window.__repro.refreshedGuide.push({ at: Date.now(), url });
    return nativeFetch(input, init);
  };
})()`);
await cdp.navigate(`http://127.0.0.1:17836/session?sid=${encodeURIComponent(sid)}`, 7000);

const page = await cdp.evaluate(`(() => ({
  url: location.href,
  stageView: !!document.querySelector('[data-testid="stage-view"]'),
  storyPanel: !!document.querySelector(".wg-story"),
  storyTitle: document.querySelector(".wg-story-title")?.textContent ?? null,
  storyChoices: document.querySelectorAll(".wg-choice").length,
  bodyHead: document.body.innerText.slice(0, 400),
  viewTabs: [...document.querySelectorAll("button")].filter((b) => /^(文本|舞台)$/.test(b.textContent.trim())).map((b) => ({ text: b.textContent.trim(), pressed: b.getAttribute("aria-pressed") })),
}))()`);
console.log("页面:", JSON.stringify(page));
if (!page.stageView) {
  const switched = await cdp.evaluate(`(() => {
    const buttons = [...document.querySelectorAll("button")];
    const stage = buttons.find((b) => b.textContent.trim() === "舞台");
    if (stage) { stage.click(); return "clicked"; }
    return "not-found";
  })()`);
  console.log("切到舞台视图:", switched);
  await sleep(2800);
  Object.assign(page, await cdp.evaluate(`(() => ({
    stageView: !!document.querySelector('[data-testid="stage-view"]'),
    storyPanel: !!document.querySelector(".wg-story"),
    storyTitle: document.querySelector(".wg-story-title")?.textContent ?? null,
  }))()`));
  console.log("切后页面:", JSON.stringify(page));
}

// 注入构造：/view 冻结 running，合成发送键置 generating
const setup = await cdp.evaluate(`(async () => {
  const realFetch = window.fetch;
  window.__injectedViews = [];
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    if (/\\/view(\\?|$)/.test(url)) {
      window.__injectedViews.push({ at: Date.now(), state: "running" });
      return new Response(JSON.stringify({ session: { phase: "playing" }, execution: { state: "running", turnId: "injected-running-turn", requestId: "injected" } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(input, init);
  };
  if (document.documentElement.classList.contains("wg-generating")) {
    document.dispatchEvent(new CustomEvent("wg:reset-generating"));
    await new Promise((r) => setTimeout(r, 500));
  }
  const fakeComposer = document.createElement("div");
  fakeComposer.setAttribute("data-testid", "game-composer");
  const fakeSend = document.createElement("button");
  fakeSend.setAttribute("aria-label", "发送");
  fakeSend.textContent = "发送";
  fakeComposer.append(fakeSend);
  document.body.append(fakeComposer);
  window.__fakeSend = fakeSend;
  return { ready: true, generatingBefore: document.documentElement.classList.contains("wg-generating") };
})()`);
console.log("D 注入准备:", JSON.stringify(setup));

// 置 generating（命中 map.js 全局 text-send 监听）
const t0 = await cdp.evaluate(`(async () => {
  const t = Date.now();
  window.__repro.resets.length = 0;
  window.__repro.classMutations.length = 0;
  window.__injectedViews.length = 0;
  window.__fakeSend.click();
  return { t0: t, generating: document.documentElement.classList.contains("wg-generating") };
})()`);
console.log("D 点击合成发送:", JSON.stringify(t0));

// 先让 map.js 的 syncComposerFromServer 轮询几轮注入的 running（证明"服务端仍在执行"信号在起作用）
await sleep(2600);
const beforeWrite = await cdp.evaluate(`(() => ({
  at: Date.now(),
  generating: document.documentElement.classList.contains("wg-generating"),
  injectedViews: window.__injectedViews.length,
  injectedViewStates: window.__injectedViews.map((v) => v.state),
  resets: window.__repro.resets.length,
}))()`);
console.log("D 写入前（已轮询 running）:", JSON.stringify(beforeWrite));

// 回合"仍在执行"时，真实写入新的 guide 签名（模拟回合中途插件数据更新）
const writeAt = Date.now();
const turnIdValue = "d-repro-turn-" + Date.now();
const writes = [];
for (const [path, value] of [
  ["guide/message/__turnId", turnIdValue],
  ["guide/message/recap", "（D 注入构造）回合仍在执行时面板读到的新叙述。"],
  ["guide/message/prompt1Text", "（D）中途出现的选项。"],
]) {
  const response = await api.putPluginData(sid, path, value);
  writes.push({ path, status: response.status });
}
console.log("D 写入 guide:", JSON.stringify(writes));

// 采样 6s
const sample = async () => cdp.evaluate(`(() => ({
  at: Date.now(),
  generating: document.documentElement.classList.contains("wg-generating"),
  resets: window.__repro.resets,
  classMutations: window.__repro.classMutations.slice(-8),
  injectedViews: window.__injectedViews.length,
  storyChoices: document.querySelectorAll(".wg-choice").length,
  storyTitle: document.querySelector(".wg-story-title")?.textContent ?? null,
  guideFetches: window.__repro.refreshedGuide.slice(-4),
  injectedViewStates: window.__injectedViews.map((v) => v.state),
}))()`);
const samples = [];
for (let i = 0; i < 24; i += 1) {
  await sleep(250);
  samples.push(await sample());
}
const firstReset = samples.flatMap((s) => s.resets).filter((r) => r.at >= t0.t0).sort((a, b) => a.at - b.at)[0] ?? null;
const firstIdle = samples.flatMap((s) => s.classMutations).filter((m) => !m.generating && m.at >= t0.t0).sort((a, b) => a.at - b.at)[0] ?? null;
const firstGuideFetch = samples.flatMap((s) => s.guideFetches).sort((a, b) => a.at - b.at)[0] ?? null;
const summary = {
  sid,
  injected: true,
  writeAt,
  t0,
  beforeWrite: beforeWrite ?? null,
  guideTurnValue: turnIdValue,
  writes,
  page,
  firstGuideFetchAt: firstGuideFetch,
  firstResetAt: firstReset,
  firstIdleMutationAt: firstIdle,
  injectedViewPolls: samples.at(-1)?.injectedViews ?? 0,
  resetCount: samples.at(-1)?.resets.length ?? 0,
  timeline: samples.filter((_, i) => i % 2 === 0).map((s) => ({ at: s.at, generating: s.generating, resets: s.resets.length, views: s.injectedViews, choices: s.storyChoices })),
  verdict: {
    resetFiredWhileServerRunning: Boolean(firstReset) && (samples.at(-1)?.injectedViewStates ?? []).includes("running"),
    idleWhileServerRunning: Boolean(firstIdle) && (samples.at(-1)?.injectedViewStates ?? []).includes("running"),
    delayFromWriteToResetMs: firstReset && firstGuideFetch ? firstReset.at - writeAt : null,
    note: "/view 被注入冻结为 running；guide 写入是真实插件数据 API。reset 由 story-panel.js:303 无条件 dispatch 触发。",
  },
};
const path = saveJson("D_story-panel-reset.json", summary);
console.log("\n=== D 时间线 ===");
console.log(JSON.stringify(summary.timeline, null, 2));
console.log("首个 reset:", JSON.stringify(firstReset));
console.log("首个 idle class 变更:", JSON.stringify(firstIdle));
console.log("注入 /view 次数:", summary.injectedViewPolls, "状态:", samples.at(-1)?.injectedViewStates);
console.log("=== D 判定 ===");
console.log(JSON.stringify(summary.verdict, null, 2));
console.log("结果文件:", path);
await cdp.screenshot("audit/repro/D_story-panel-reset.png");
await cdp.close();
console.log("SESSION_ID=" + sid);
console.log("COOKIE=" + api.cookie);
