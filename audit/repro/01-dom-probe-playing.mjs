/**
 * 01-dom-probe-playing.mjs —— 先通过 API 触发 start_session（无 key 会失败，phase→playing），
 * 再打开会话页，观察文本模式输入框。用于校正 B 项实验前提。
 * 用法：runtime\node.exe audit\repro\01-dom-probe-playing.mjs
 */
import { CDP, createApi, postAction, saveJson, sleep } from "./lib.mjs";

const api = createApi();
const session = await api.createSession();
const sid = session.id;
console.log("临时会话:", sid);
await api.putMode(sid, "story").catch(() => {});

// 无模型 key：start_session 内部会执行若干 runtime 后失败；phase 会进入 playing。
const action = await postAction(api, {
  requestId: crypto.randomUUID(), type: "start_session", sessionId: sid, payload: {},
}, { timeoutMs: 20000 });
console.log("start_session status:", action.status, "events:", action.events.length);
console.log("事件类型:", action.events.map((e) => e.type).join(", "));
const viewAfter = await api.getView(sid);
console.log("start 后 /view.execution:", JSON.stringify(viewAfter.execution), "phase:", viewAfter.phase);

const cdp = await CDP.connect(9333);
await cdp.setDeviceMetrics(1440, 960);
const [name, ...rest] = api.cookie.split("=");
await cdp.setCookie({ name, value: rest.join("="), url: "http://127.0.0.1:17836/api" });
await cdp.navigate(`http://127.0.0.1:17836/session?sid=${encodeURIComponent(sid)}`, 7000);

const probe = await cdp.evaluate(`(() => {
  const info = (e) => e ? {
    tag: e.tagName, testid: e.getAttribute("data-testid"), disabled: e.disabled ?? null,
    dataExecuting: e.getAttribute("data-executing"), value: (e.value ?? "").slice(0, 40),
    cls: String(e.className ?? "").slice(0, 100), visible: !!(e.offsetWidth || e.offsetHeight),
  } : null;
  const tabs = [...document.querySelectorAll("button")].filter((b) => /文本|舞台/.test(b.textContent) || /text|stage/i.test(b.getAttribute("aria-label") ?? ""));
  return {
    url: location.href,
    bodyHead: document.body.innerText.slice(0, 700),
    stageView: !!document.querySelector('[data-testid="stage-view"]'),
    gameComposerInput: info(document.querySelector('[data-testid="game-composer-input"]')),
    gameComposer: info(document.querySelector('[data-testid="game-composer"]')),
    stageDecisionInput: info(document.querySelector('[data-testid="stage-decision-input"]')),
    tabs: tabs.map((b) => ({ text: b.textContent.trim().slice(0, 12), pressed: b.getAttribute("aria-pressed"), cls: b.className.slice(0, 80) })),
    sendButtons: [...document.querySelectorAll("button")].filter((b) => /发送|send/i.test((b.getAttribute("aria-label") ?? "") + b.textContent)).map((b) => ({ label: b.getAttribute("aria-label"), text: b.textContent.trim().slice(0, 12), disabled: b.disabled, testid: b.getAttribute("data-testid") })),
    wgGenerating: document.documentElement.classList.contains("wg-generating"),
    viewMode: document.querySelector('[data-testid="stage-view"]') ? "stage" : "text",
  };
})()`);
saveJson("01-dom-probe-playing.json", { sid, probe });
console.log(JSON.stringify(probe, null, 2));
await cdp.screenshot("audit/repro/01-dom-probe-playing.png");
console.log("截图: audit/repro/01-dom-probe-playing.png");
await cdp.close();
// 保留会话供后续脚本使用
console.log("SESSION_ID=" + sid);
console.log("COOKIE=" + api.cookie);
