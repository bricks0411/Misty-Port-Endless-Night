/**
 * B_dom-composer.mjs —— 真实页面「文本模式」发送后观察输入框忙闲语义，并验证
 * syncComposerFromDom 的 waited>4000 && idleTicks>=2 会在服务端仍 running 时置 idle。
 *
 * 结论依赖三条链：
 *   B1 实测：无模型 key，真实点击发送 → 应用 composer 的 data-executing 是否变化、
 *            game-composer-input.disabled 是否变化、map.js 的 wg-generating 什么时候翻转。
 *   B2 注入构造：/view 冻结为 running（模拟服务端仍在跑），真实 game-composer-input 保持
 *            enabled（应用没把它 disabled），合成发送键把 map.js 置 generating。
 *            观察 ~4.5s 后 wg-generating 是否被 syncComposerFromDom 翻回 idle。
 *   B3 对照：同样的注入 running，但让输入框 disabled=true，验证 composerSawBusy 分支不会误置 idle。
 *
 * 用法：runtime\node.exe audit\repro\B_dom-composer.mjs
 */
import { CDP, createApi, postAction, saveJson, sleep } from "./lib.mjs";

const api = createApi();
const session = await api.createSession();
const sid = session.id;
console.log("临时会话:", sid);
await api.putMode(sid, "story").catch(() => {});

// 用一次失败的 start_session 把会话推进到 playing（无 key 会失败，这是真实环境行为）
const startAction = await postAction(api, {
  requestId: crypto.randomUUID(), type: "start_session", sessionId: sid, payload: {},
}, { timeoutMs: 25000 });
console.log("start_session 事件数:", startAction.events.length, "末事件:", startAction.events.at(-1)?.type);
for (let i = 0; i < 60; i += 1) {
  const v = await api.getView(sid);
  if (v.execution?.state === "failed" || v.execution?.state === "completed") break;
  await sleep(100);
}
console.log("起始 /view:", JSON.stringify((await api.getView(sid)).execution));

const cdp = await CDP.connect(9333);
await cdp.setDeviceMetrics(1440, 960);
const [name, ...rest] = api.cookie.split("=");
await cdp.setCookie({ name, value: rest.join("="), url: "http://127.0.0.1:17836/api" });
await cdp.addInitScript(`(() => {
  window.__repro = { fetches: [], viewResponses: [], es: [], esEvents: [], classMutations: [], resets: [], sends: [] };
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    const record = { at: Date.now(), url, method: init?.method ?? "GET", stack: (new Error().stack || "").split("\\n").slice(1, 6).join(" | ") };
    window.__repro.fetches.push(record);
    if (/\\/api\\/actions/.test(url)) window.__repro.sends.push({ at: Date.now(), body: String(init?.body ?? "").slice(0, 300) });
    const response = await nativeFetch(input, init);
    if (/\\/view(\\?|$)/.test(url)) {
      try {
        const clone = response.clone();
        const data = await clone.json();
        window.__repro.viewResponses.push({ at: Date.now(), issuedAt: record.at, state: data?.execution?.state, turnId: data?.execution?.turnId, requestId: data?.execution?.requestId, stack: record.stack });
      } catch (error) {
        window.__repro.viewResponses.push({ at: Date.now(), issuedAt: record.at, error: String(error?.message ?? error), stack: record.stack });
      }
    }
    return response;
  };
  const NativeES = window.EventSource;
  if (NativeES) {
    const wrapped = function (...args) {
      const inner = new NativeES(...args);
      window.__repro.es.push({ at: Date.now(), url: String(args[0]) });
      const nativeAdd = inner.addEventListener.bind(inner);
      inner.addEventListener = function (type, listener, options) {
        if (type === "message") {
          return nativeAdd(type, (event) => {
            let parsed = null;
            try { parsed = JSON.parse(event.data); } catch {}
            window.__repro.esEvents.push({ at: Date.now(), type: parsed?.type ?? null });
            return listener.call(this, event);
          }, options);
        }
        // 同时观察命名事件（服务端用 event: <type> 发送）
        if (type !== "open" && type !== "error") {
          return nativeAdd(type, (event) => {
            window.__repro.esEvents.push({ at: Date.now(), named: type, data: String(event.data ?? "").slice(0, 120) });
            return listener.call(this, event);
          }, options);
        }
        return nativeAdd(type, listener, options);
      };
      return inner;
    };
    wrapped.prototype = NativeES.prototype;
    wrapped.CONNECTING = NativeES.CONNECTING;
    wrapped.OPEN = NativeES.OPEN;
    wrapped.CLOSED = NativeES.CLOSED;
    window.EventSource = wrapped;
  }
  document.addEventListener("wg:reset-generating", () => {
    window.__repro.resets.push({ at: Date.now(), generatingBefore: true });
  });
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      window.__repro.classMutations.push({ at: Date.now(), generating: document.documentElement.classList.contains("wg-generating") });
    }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
})()`);
await cdp.navigate(`http://127.0.0.1:17836/session?sid=${encodeURIComponent(sid)}`, 7000);

const switched = await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll("button")];
  const text = buttons.find((b) => b.textContent.trim() === "文本");
  if (text) { text.click(); return "clicked"; }
  return "not-found";
})()`);
console.log("切换文本模式:", switched);
await sleep(1500);

const before = await cdp.evaluate(`(() => {
  const input = document.querySelector('[data-testid="game-composer-input"]');
  const composer = document.querySelector('[data-testid="game-composer"]');
  return {
    stageView: !!document.querySelector('[data-testid="stage-view"]'),
    input: input ? { disabled: input.disabled, dataExecuting: input.getAttribute("data-executing"), placeholder: input.placeholder } : null,
    composer: composer ? { dataExecuting: composer.getAttribute("data-executing"), dataBlocked: composer.getAttribute("data-blocked") } : null,
  };
})()`);
console.log("切换后 DOM:", JSON.stringify(before));
saveJson("B_dom-before.json", { sid, before });

// B1 实测：真实文本模式发送 3 轮，80ms 采样 4s
const b1Rounds = [];
for (let round = 1; round <= 3; round += 1) {
  // 等上回合彻底终态、map 状态机回 idle
  for (let i = 0; i < 40; i += 1) {
    const v = await api.getView(sid);
    if (["failed", "completed", "idle"].includes(v.execution?.state)) break;
    await sleep(100);
  }
  await sleep(800);
  const roundResult = await cdp.evaluate(`(async () => {
    const log = [];
    const input = document.querySelector('[data-testid="game-composer-input"]');
    const composer = document.querySelector('[data-testid="game-composer"]');
    if (!input || !composer) return { error: "composer missing" };
    const sendBtn = [...composer.querySelectorAll('button')].find((b) => /发送|send/i.test((b.getAttribute("aria-label") ?? "") + b.textContent))
      ?? [...document.querySelectorAll('button')].find((b) => /发送|send/i.test((b.getAttribute("aria-label") ?? "") + b.textContent));
    if (!sendBtn) return { error: "send button missing" };
    const sample = () => {
      const el = document.querySelector('[data-testid="game-composer-input"]');
      const wrap = document.querySelector('[data-testid="game-composer"]');
      return {
        at: Date.now(),
        generating: document.documentElement.classList.contains("wg-generating"),
        exists: !!el,
        disabled: el ? el.disabled : null,
        inputDataExecuting: el ? el.getAttribute("data-executing") : null,
        composerDataExecuting: wrap ? wrap.getAttribute("data-executing") : null,
        composerBlocked: wrap ? wrap.getAttribute("data-blocked") : null,
        sendDisabled: (() => { const b = document.querySelector('[data-testid="game-composer"] button[aria-label="发送"]'); return b ? b.disabled : null; })(),
      };
    };
    log.push(sample());
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, ${JSON.stringify("【复现B】我检查一下化妆镜边的抽屉。")});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const timer = setInterval(() => log.push(sample()), 80);
    sendBtn.click();
    await new Promise((r) => setTimeout(r, 4500));
    clearInterval(timer);
    log.push(sample());
    const repro = window.__repro;
    return {
      log,
      viewResponses: repro.viewResponses.slice(-20),
      esEvents: repro.esEvents.slice(-40),
      sends: repro.sends.slice(-3),
      classMutations: repro.classMutations.slice(-20),
      resets: repro.resets.slice(-10),
    };
  })()`);
  b1Rounds.push(roundResult);
  console.log(`B1 round${round}: 采样 ${roundResult.log?.length ?? 0} 条, error=${roundResult.error ?? "无"}`);
  const blocks = (roundResult.log ?? []).filter((row) => row.composerDataExecuting === "true" || row.disabled === true);
  console.log(`  executing/disabled 采样:`, JSON.stringify(blocks.slice(0, 8)));
  console.log(`  发送请求:`, JSON.stringify(roundResult.sends));
  console.log(`  viewResponses:`, JSON.stringify(roundResult.viewResponses?.slice(-4)));
  await sleep(500);
}
const b1Evidence = await cdp.evaluate(`(() => ({
  esEvents: window.__repro.esEvents.slice(-60),
  classMutations: window.__repro.classMutations.slice(-30),
  viewStacks: window.__repro.viewResponses.slice(-6).map((r) => ({ state: r.state, stack: r.stack })),
}))()`);
saveJson("B_dom-real-send.json", { sid, rounds: b1Rounds, evidence: b1Evidence });
console.log("B1 汇总 evidence:", JSON.stringify(b1Evidence));
await cdp.screenshot("audit/repro/B_dom-real-send.png");

// B2 注入构造：/view 冻结 running；真实输入框保持 enabled；合成发送键置 generating
const b2 = await cdp.evaluate(`(async () => {
  const log = [];
  const injectedViews = [];
  const realFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    if (/\\/view(\\?|$)/.test(url)) {
      const payload = { session: { phase: "playing" }, execution: { state: "running", turnId: "injected-running-turn", requestId: "injected" } };
      injectedViews.push({ at: Date.now(), state: "running" });
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(input, init);
  };
  const input = document.querySelector('[data-testid="game-composer-input"]');
  if (!input) return { error: "composer input missing" };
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
  const sample = () => {
    const el = document.querySelector('[data-testid="game-composer-input"]');
    return { at: Date.now(), generating: document.documentElement.classList.contains("wg-generating"), disabled: el ? el.disabled : null, injectedViews: injectedViews.length };
  };
  const timer = setInterval(() => log.push(sample()), 250);
  log.push(sample());
  const t0 = Date.now();
  fakeSend.click();
  await new Promise((r) => setTimeout(r, 7000));
  clearInterval(timer);
  const after = sample();
  fakeComposer.remove();
  const resetAt = window.__repro.resets.at(-1)?.at ?? null;
  const idleMutation = window.__repro.classMutations.filter((m) => m.at >= t0 && !m.generating).at(0);
  return { log, t0, after, injectedViews, resetAt, idleMutation, inputDisabled: document.querySelector('[data-testid="game-composer-input"]')?.disabled ?? null };
})()`);
saveJson("B_dom-injected-running.json", { sid, b2 });
console.log("\nB2 注入构造采样:", JSON.stringify((b2.log ?? []).filter((_, i) => i % 2 === 0)));
console.log("B2 汇总:", JSON.stringify({ t0: b2.t0, injectedViewPolls: b2.injectedViews?.length, resetAt: b2.resetAt, idleMutation: b2.idleMutation, inputDisabled: b2.inputDisabled }));
await cdp.screenshot("audit/repro/B_dom-injected-running.png");

// B3 对照：同样的注入 running，但输入框 disabled=true → composerSawBusy 分支
const b3 = await cdp.evaluate(`(async () => {
  const log = [];
  const injectedViews = [];
  const realFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    if (/\\/view(\\?|$)/.test(url)) {
      injectedViews.push({ at: Date.now() });
      return new Response(JSON.stringify({ session: { phase: "playing" }, execution: { state: "running", turnId: "injected-running-turn-2" } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(input, init);
  };
  const input = document.querySelector('[data-testid="game-composer-input"]');
  if (!input) return { error: "composer input missing" };
  if (document.documentElement.classList.contains("wg-generating")) {
    document.dispatchEvent(new CustomEvent("wg:reset-generating"));
    await new Promise((r) => setTimeout(r, 500));
  }
  input.disabled = true; // 构造：执行期间输入框禁用（应用真实行为并不这样做，这里是对照组）
  const fakeComposer = document.createElement("div");
  fakeComposer.setAttribute("data-testid", "game-composer");
  const fakeSend = document.createElement("button");
  fakeSend.setAttribute("aria-label", "发送");
  fakeComposer.append(fakeSend);
  document.body.append(fakeComposer);
  const t0 = Date.now();
  fakeSend.click();
  const timer = setInterval(() => log.push({ at: Date.now(), generating: document.documentElement.classList.contains("wg-generating"), disabled: document.querySelector('[data-testid="game-composer-input"]')?.disabled ?? null }), 250);
  await new Promise((r) => setTimeout(r, 6500));
  clearInterval(timer);
  fakeComposer.remove();
  input.disabled = false;
  const idleMutation = window.__repro.classMutations.filter((m) => m.at >= t0 && !m.generating).at(0);
  return { log, t0, idleMutation, injectedViewPolls: injectedViews.length };
})()`);
saveJson("B_dom-injected-busy.json", { sid, b3 });
console.log("B3 对照（输入框禁用）:", JSON.stringify({ idleMutation: b3.idleMutation, polls: b3.injectedViewPolls, samples: (b3.log ?? []).filter((_, i) => i % 3 === 0) }));

await cdp.close();
console.log("截图: audit/repro/B_dom-real-send.png, audit/repro/B_dom-injected-running.png");
console.log("SESSION_ID=" + sid);
console.log("COOKIE=" + api.cookie);
