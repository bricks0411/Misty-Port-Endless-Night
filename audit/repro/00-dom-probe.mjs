/**
 * 00-dom-probe.mjs —— 先摸清真实页面 DOM：会话页是否有 game-composer-input / stage-view，
 * 文本模式下应用输入框的 data-testid、disabled、data-executing 长什么样。
 *
 * 新建一个临时会话（不写数据库），用带相同 cookie 的 headless Chrome 打开。
 * 用法：runtime\node.exe audit\repro\00-dom-probe.mjs
 */
import { CDP, createApi, saveJson, sleep } from "./lib.mjs";

const api = createApi();
const session = await api.createSession();
const sid = session.id;
console.log("临时会话:", sid, "cookie:", api.cookie ? "有" : "无");
await api.putMode(sid, "story").catch((error) => console.log("putMode 失败:", error.message));

const cdp = await CDP.connect(9333);
await cdp.setDeviceMetrics(1440, 960);
const [name, ...rest] = api.cookie.split("=");
await cdp.setCookie({ name, value: rest.join("="), url: "http://127.0.0.1:17836/api" });
// 记录 EventSource / fetch，供后续分析（只旁观，不改行为）
await cdp.addInitScript(`(() => {
  window.__repro = { eventsources: [], fetches: [], actions: [] };
  const NativeES = window.EventSource;
  if (NativeES) {
    window.EventSource = function (...args) {
      window.__repro.eventsources.push({ at: Date.now(), url: String(args[0]) });
      return new NativeES(...args);
    };
    window.EventSource.prototype = NativeES.prototype;
  }
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    window.__repro.fetches.push({ at: Date.now(), url, method: init?.method ?? "GET" });
    if (url.includes("/api/actions")) window.__repro.actions.push({ at: Date.now(), url, body: String(init?.body ?? "").slice(0, 200) });
    return nativeFetch(input, init);
  };
})()`);
await cdp.navigate(`http://127.0.0.1:17836/session?sid=${encodeURIComponent(sid)}`, 7000);

const probe = await cdp.evaluate(`(() => {
  const info = (e) => e ? {
    tag: e.tagName, testid: e.getAttribute("data-testid"), disabled: e.disabled ?? null,
    dataExecuting: e.getAttribute("data-executing"), value: (e.value ?? "").slice(0, 40),
    cls: String(e.className ?? "").slice(0, 80), visible: !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length),
  } : null;
  return {
    url: location.href,
    bodyText: document.body.innerText.slice(0, 1200),
    stageView: !!document.querySelector('[data-testid="stage-view"]'),
    gameComposer: info(document.querySelector('[data-testid="game-composer"]')),
    gameComposerInput: info(document.querySelector('[data-testid="game-composer-input"]')),
    stageDecisionInput: info(document.querySelector('[data-testid="stage-decision-input"]')),
    testids: [...document.querySelectorAll("[data-testid]")].map((e) => e.getAttribute("data-testid")).slice(0, 120),
    textareas: [...document.querySelectorAll("textarea")].map(info),
    buttons: [...document.querySelectorAll("button")].map((b) => ({ label: b.getAttribute("aria-label"), text: b.textContent.trim().slice(0, 20), disabled: b.disabled, testid: b.getAttribute("data-testid") })).slice(0, 40),
    wgGenerating: document.documentElement.classList.contains("wg-generating"),
    repro: window.__repro,
  };
})()`);
const file = saveJson("00-dom-probe.json", probe);
console.log(JSON.stringify(probe, null, 2).slice(0, 6000));

// 再等一轮轮询，看 /view 请求是否出现
await sleep(2500);
const polled = await cdp.evaluate(`(() => ({
  fetches: window.__repro.fetches.filter((item) => item.url.includes("/view")),
  eventsources: window.__repro.eventsources,
  generating: document.documentElement.classList.contains("wg-generating"),
}))()`);
saveJson("00-dom-probe-polled.json", { sid, polled });
console.log("view 轮询:", JSON.stringify(polled.fetches.slice(0, 10)));
console.log("EventSource:", JSON.stringify(polled.eventsources));

await cdp.screenshot("audit/repro/00-dom-probe.png");
console.log("截图: audit/repro/00-dom-probe.png, 日志:", file);
await cdp.close();
await api.deleteSession(sid).catch(() => {});
