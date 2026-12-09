/**
 * E_hasAuthHeaders.mjs —— 复现 map.js 里未声明的标识符 hasAuthHeaders（行 960 / 1048）
 * 导致的 ReferenceError，以及 story-panel.js 的 send() try/catch 把它吞掉后的"静默失败"。
 *
 * 分四段（全部在真实页面 + 真实 UI 触发，注入部分明确标注）：
 *   E1 注入"应用输入框不存在"（从 DOM 移除 stage-decision-input，模拟回合收尾卸载）→
 *      点右栏 .wg-composer-send → submitAction 等 6s 后走行 960 → 期望 ReferenceError。
 *   E2 对照：先 window.hasAuthHeaders = false 再重复 E1 → 不抛异常，出现"应用对话栏还没出来"提示，
 *      证明该标识符是未声明的裸全局读取（不是模块内变量）。
 *   E3 注入"输入框存在但没有可用发送键"（插入无兄弟按钮的 textarea）→
 *      submitAction 等 1.5s 后走行 1048 → 期望 ReferenceError。
 *   E4 对照：window.hasAuthHeaders = true 后重复 E3 → 走 postActionDirect 直发兜底，
 *      应观察到"改为直接提交行动"提示与 /api/actions POST。
 *
 * 用法：runtime\node.exe audit\repro\E_hasAuthHeaders.mjs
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
  window.__repro = { errors: [], unhandled: [], actions: [], notFound: [] };
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : String(input?.url ?? input);
      if (/\\/api\\/actions/.test(url)) window.__repro.actions.push({ at: Date.now(), method: init?.method ?? "GET", body: String(init?.body ?? "").slice(0, 200) });
    } catch {}
    return nativeFetch(input, init);
  };
  window.addEventListener("error", (event) => window.__repro.errors.push({ at: Date.now(), message: String(event.message), filename: event.filename, lineno: event.lineno, stack: String(event.error?.stack ?? "").slice(0, 800) }));
  window.addEventListener("unhandledrejection", (event) => window.__repro.unhandled.push({ at: Date.now(), reason: String(event.reason?.stack ?? event.reason ?? "") .slice(0, 800) }));
})()`);
// 监听未捕获异常 + 被 catch 的异常（Debugger.paused）
await cdp.call("Debugger.enable");
await cdp.call("Debugger.setPauseOnExceptions", { state: "all" });
const pausedExceptions = [];
cdp.onMessage((message) => {
  if (message.method !== "Debugger.paused") return;
  const params = message.params ?? {};
  const description = params.data?.description ?? params.data?.value ?? "";
  const frame = params.callFrames?.[0];
  if (/hasAuthHeaders/.test(String(description))) {
    pausedExceptions.push({
      at: Date.now(),
      reason: params.reason,
      description: String(description).slice(0, 1200),
      functionName: frame?.functionName ?? null,
      url: frame?.url ?? null,
      lineNumber: frame?.location?.lineNumber ?? null,
      columnNumber: frame?.location?.columnNumber ?? null,
    });
  }
  void cdp.call("Debugger.resume").catch(() => {});
});
cdp.onMessage((message) => {
  if (message.method === "Log.entryAdded" && /hasAuthHeaders/.test(message.params?.entry?.text ?? "")) {
    pausedExceptions.push({ at: Date.now(), source: "Log.entryAdded", text: message.params.entry.text });
  }
});

await cdp.navigate(`http://127.0.0.1:17836/session?sid=${encodeURIComponent(sid)}`, 7000);

// 确保舞台视图
const toStage = await cdp.evaluate(`(() => {
  if (document.querySelector('[data-testid="stage-view"]')) return "already-stage";
  const buttons = [...document.querySelectorAll("button")];
  const stage = buttons.find((b) => b.textContent.trim() === "舞台");
  if (stage) { stage.click(); return "clicked"; }
  return "not-found";
})()`);
await sleep(2500);
const pageInfo = await cdp.evaluate(`(() => {
  const story = document.querySelector(".wg-story");
  const input = document.querySelector('[data-testid="stage-decision-input"]');
  return {
    toStage: ${JSON.stringify("placeholder")},
    stageView: !!document.querySelector('[data-testid="stage-view"]'),
    storyPanel: !!story,
    storyComposerInput: !!document.querySelector(".wg-composer-input"),
    storyComposerSend: !!document.querySelector(".wg-composer-send"),
    stageDecisionInput: input ? { disabled: input.disabled, tag: input.tagName } : null,
    wgGenerating: document.documentElement.classList.contains("wg-generating"),
    bodyText: document.body.innerText.slice(-500),
  };
})()`);
pageInfo.toStage = toStage;
console.log("页面状态:", JSON.stringify(pageInfo, null, 2));
saveJson("E_page-before.json", { sid, pageInfo });

/** 填右栏输入框并点右栏发送键（真实 UI 触发 submitAction） */
const triggerStorySend = async (text) => cdp.evaluate(`(async () => {
  const input = document.querySelector(".wg-composer-input");
  const send = document.querySelector(".wg-composer-send");
  if (!input || !send) return { error: "story composer missing" };
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  setter.call(input, ${JSON.stringify("__TEXT__")});
  input.dispatchEvent(new Event("input", { bubbles: true }));
  send.click();
  return { clicked: true, text: ${JSON.stringify("__TEXT__")} };
})()`.replace(JSON.stringify("__TEXT__"), JSON.stringify(text)));

const snapshot = () => cdp.evaluate(`(() => {
  const story = document.querySelector(".wg-story");
  const input = document.querySelector('[data-testid="stage-decision-input"]');
  return {
    at: Date.now(),
    generating: document.documentElement.classList.contains("wg-generating"),
    storyPending: story ? story.dataset.pending === "1" : null,
    pendingText: document.querySelector(".wg-story-pending")?.textContent ?? "",
    notice: document.querySelector(".wg-map-tools output")?.textContent ?? "",
    stageDecisionInput: input ? { disabled: input.disabled, value: (input.value ?? "").slice(0, 30) } : null,
    actionPosts: window.__repro.actions.length,
    errors: window.__repro.errors,
    unhandled: window.__repro.unhandled,
    bodyTail: document.body.innerText.slice(-260),
  };
})()`);

// ── E1：注入"应用输入框不存在" → 行 960 分支 ──
const e1Prepare = await cdp.evaluate(`(() => {
  const removed = [];
  document.querySelectorAll('[data-testid="stage-decision-input"]').forEach((el) => {
    removed.push({ tag: el.tagName, disabled: el.disabled });
    el.remove();
  });
  return { removed, stillThere: !!document.querySelector('[data-testid="stage-decision-input"]') };
})()`);
await sleep(300);
const e1Trigger = await triggerStorySend("【E1】输入框被卸载后的右栏发送");
const e1Samples = [];
for (let i = 0; i < 16; i += 1) {
  await sleep(500);
  e1Samples.push(await snapshot());
}
const e1 = {
  prepare: e1Prepare,
  trigger: e1Trigger,
  samples: e1Samples,
  pausedExceptions: pausedExceptions.slice(),
};
saveJson("E1_missing-input.json", { sid, e1 });
console.log("\nE1 prepare:", JSON.stringify(e1Prepare));
console.log("E1 采样(每 4):", JSON.stringify(e1Samples.filter((_, i) => i % 4 === 0)));
console.log("E1 pausedExceptions:", JSON.stringify(pausedExceptions));
await cdp.screenshot("audit/repro/E1_missing-input.png");

// ── E2：对照，定义 window.hasAuthHeaders=false 后重复 ──
pausedExceptions.length = 0;
const e2Setup = await cdp.evaluate(`(() => {
  window.hasAuthHeaders = false;
  document.querySelectorAll('[data-testid="stage-decision-input"]').forEach((el) => el.remove());
  if (document.documentElement.classList.contains("wg-generating")) {
    document.dispatchEvent(new CustomEvent("wg:reset-generating"));
  }
  return { hasAuthHeaders: window.hasAuthHeaders };
})()`);
await sleep(600);
const e2Trigger = await triggerStorySend("【E2】对照：声明全局后");
const e2Samples = [];
for (let i = 0; i < 18; i += 1) {
  await sleep(500);
  e2Samples.push(await snapshot());
}
const e2 = { setup: e2Setup, trigger: e2Trigger, samples: e2Samples, pausedExceptions: pausedExceptions.slice() };
saveJson("E2_global-false.json", { sid, e2 });
console.log("\nE2 采样(每 3):", JSON.stringify(e2Samples.filter((_, i) => i % 3 === 0)));
console.log("E2 pausedExceptions:", JSON.stringify(pausedExceptions));

// ── E3：注入"输入框存在、但无可用发送键" → 行 1048 分支 ──
pausedExceptions.length = 0;
await cdp.evaluate(`(() => {
  delete window.hasAuthHeaders;
  if (document.documentElement.classList.contains("wg-generating")) {
    document.dispatchEvent(new CustomEvent("wg:reset-generating"));
  }
  const old = document.querySelector('[data-testid="stage-decision-input"]');
  if (old) old.remove();
  const stage = document.querySelector('[data-testid="stage-view"]') ?? document.body;
  const wrap = document.createElement("div");
  wrap.id = "e3-input-wrap";
  const area = document.createElement("textarea");
  area.setAttribute("data-testid", "stage-decision-input");
  area.disabled = false;
  wrap.append(area);
  stage.append(wrap);
  return true;
})()`);
await sleep(500);
const e3Trigger = await triggerStorySend("【E3】有输入框但没有可用发送键");
const e3Samples = [];
for (let i = 0; i < 12; i += 1) {
  await sleep(300);
  e3Samples.push(await snapshot());
}
const e3 = { trigger: e3Trigger, samples: e3Samples, pausedExceptions: pausedExceptions.slice() };
saveJson("E3_no-send-button.json", { sid, e3 });
console.log("\nE3 采样(每 3):", JSON.stringify(e3Samples.filter((_, i) => i % 3 === 0)));
console.log("E3 pausedExceptions:", JSON.stringify(pausedExceptions));
await cdp.screenshot("audit/repro/E3_no-send-button.png");

// ── E4：对照，window.hasAuthHeaders=true 后重复 E3 → postActionDirect 直发 ──
pausedExceptions.length = 0;
await cdp.evaluate(`(() => {
  window.hasAuthHeaders = true;
  if (document.documentElement.classList.contains("wg-generating")) {
    document.dispatchEvent(new CustomEvent("wg:reset-generating"));
  }
  const old = document.querySelector('[data-testid="stage-decision-input"]');
  if (old) old.remove();
  const stage = document.querySelector('[data-testid="stage-view"]') ?? document.body;
  const wrap = document.createElement("div");
  wrap.id = "e4-input-wrap";
  const area = document.createElement("textarea");
  area.setAttribute("data-testid", "stage-decision-input");
  wrap.append(area);
  stage.append(wrap);
  return true;
})()`);
await sleep(500);
const e4Trigger = await triggerStorySend("【E4】对照：走直发兜底");
const e4Samples = [];
for (let i = 0; i < 12; i += 1) {
  await sleep(400);
  e4Samples.push(await snapshot());
}
const e4 = { trigger: e4Trigger, samples: e4Samples, pausedExceptions: pausedExceptions.slice() };
saveJson("E4_global-true.json", { sid, e4 });
console.log("\nE4 采样(每 3):", JSON.stringify(e4Samples.filter((_, i) => i % 3 === 0)));
console.log("E4 actionPosts:", e4Samples.at(-1)?.actionPosts);
console.log("E4 pausedExceptions:", JSON.stringify(pausedExceptions));

await cdp.call("Debugger.setPauseOnExceptions", { state: "none" }).catch(() => {});
await cdp.close();
console.log("\n结论素材: E1/E3 pausedExceptions 是否出现 hasAuthHeaders，E2/E4 对照行为差异。");
console.log("SESSION_ID=" + sid);
console.log("COOKIE=" + api.cookie);
