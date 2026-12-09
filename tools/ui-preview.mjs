/**
 * UI 预览截图：新建临时会话 → 直接写入 stage/current 与 quests（不调用模型）
 * → 用无头 Chrome 打开 /session?sid=… 并截图。
 *
 * Chrome 必须由外部先启动（Node 直接 spawn Chrome 在部分环境会异常退出）：
 *
 *   $prof = '玩家数据\tmp\chrome-profile-preview'
 *   $p = Start-Process 'C:\Program Files\Google\Chrome\Application\chrome.exe' `
 *        -ArgumentList '--headless','--disable-gpu','--remote-debugging-port=9333',
 *        "--user-data-dir=$prof",'--window-size=1440,960','about:blank' -PassThru
 *   $env:WG_CDP_PORT='9333'; runtime\node.exe tools\ui-preview.mjs --scene backstage
 *   Stop-Process $p
 *
 * 产物默认写到 玩家数据/tmp/ui-shots/（已被 gitignore）。
 */

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const BASE = process.env.WG_BASE ?? "http://127.0.0.1:17836";
const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const OUT = resolve(argOf("--out", "玩家数据/tmp/ui-shots/stage.png"));
const SCENE = argOf("--scene", "backstage");
const WIDTH = Number(argOf("--width", "1440"));
const HEIGHT = Number(argOf("--height", "960"));
const WAIT = Number(argOf("--wait", "6000"));
const CLICK = argOf("--click", "");
const CLICKS = (argOf("--clicks", "") || CLICK).split(",").map((s) => s.trim()).filter(Boolean);
const KEYS = (argOf("--keys", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const EVAL = argOf("--eval-js", "");
const PROBE = args.includes("--probe");
const PRESET = argOf("--preset", "");
const KEEP_SETUP = args.includes("--keep-setup");
const NO_STORY = args.includes("--no-story");
const SUBMIT = argOf("--submit", "");
const INJECT_TOP = Number(argOf("--inject-top", "0"));
const SETTLE = Number(argOf("--settle", "0"));
const SETTINGS_JSON = argOf("--settings", "");
const MOCK_SUBMIT = argOf("--mock-submit", "");
const MOCK_CHOICE = args.includes("--mock-choice");
const MOCK_GAP = args.includes("--mock-gap");
const MOCK_DIRECT = args.includes("--mock-direct");
const MOCK_HIDDEN = args.includes("--mock-hidden");
const MOCK_STATE = args.includes("--mock-state");
const MOCK_HINTS = args.includes("--mock-hints");
const MOCK_STUCK = args.includes("--mock-stuck");
const MOCK_STAGE_STUCK = args.includes("--mock-stage-stuck");
const MOCK_VIEW_POLL = args.includes("--mock-view-poll");
const MOCK_AUTH = args.includes("--mock-auth");
const MOCK_PENDING_STALE = args.includes("--mock-pending-stale");
const MOCK_KEYCAPTURE = args.includes("--mock-keycapture");
const PRESETS = {
  fill: { fieldFill: "fill", uiScale: 110 },
  large: { uiScale: 125, markerScale: 125 },
  minimal: { showTips: false, showObjective: false },
  nohints: { showChoices: false, showKeys: false },
  apppanel: { showAppPanel: true },
  slow: { walkSpeed: 70 },
};
const CHROME = process.env.WG_CHROME ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const EXTERNAL_PORT = Number(process.env.WG_CDP_PORT ?? 0);
const PLUGINS = [
  "pregame", "world-init", "char-creator", "chat-mode-narrator", "scene-stage",
  "guide", "character-blueprint", "living-world-rules", "branch-reply", "world-ir",
  "core-quest", "inventory", "wugang-memory", "wugang-offline",
];

const SCENES = {
  backstage: { sceneId: "loc-backstage", name: "百乐门后台", placeId: "backstage", npcs: ["npc-shen-man"] },
  warehouse: { sceneId: "loc-warehouse", name: "西埠三号仓", placeId: "warehouse", npcs: [] },
  ferry: { sceneId: "loc-ferry", name: "西埠渡口", placeId: "ferry", npcs: ["npc-a-gui"] },
  "police-desk": { sceneId: "loc-police", name: "巡捕房", placeId: "police-desk", npcs: ["npc-gu-xingzhou"] },
};

const QUEST = {
  id: "missing-clerk",
  name: "寻找周砚生",
  description: "临州港的理货员两天前寄来旧船票，昨晚没有交班。",
  status: "active",
  guidanceVersion: 2,
  giver: "临州晚报",
  objectives: [
    { id: "show-ferry-ticket", text: "把旧船票出示给沈曼", done: true, hintAfter: [], hint: [{ text: "我拿出旧船票给沈曼看。", scene: "backstage" }] },
    { id: "learn-warehouse-number", text: "查明票边三角孔所指的仓号", done: true, hintAfter: ["show-ferry-ticket"], hint: [{ text: "我问沈曼票边小孔指向哪里。", scene: "backstage" }] },
    { id: "follow-first-lead", text: "选择先查三号仓的底单或先问西埠的阿鬼", done: false, hintAfter: ["learn-warehouse-number"], hint: [{ text: "我去西埠三号仓查装船底单。", scene: "warehouse" }] },
    { id: "obtain-warehouse-slip", text: "取得可以核对的装船底单", done: false, hintAfter: ["follow-first-lead"], hint: [{ text: "我查登记桌上的装船底单。", scene: "warehouse" }] },
    { id: "find-missing-clerk", text: "从阿鬼处取得周砚生的目击证词", done: false, hintAfter: ["follow-first-lead"], hint: [{ text: "我问阿鬼看见的方向。", scene: "ferry" }] },
  ],
};

let cookie = "";
const headers = (extra = {}) => ({
  "content-type": "application/json",
  ...(cookie ? { cookie } : {}),
  ...extra,
});

async function http(path, init = {}) {
  const response = await fetch(BASE + path, { ...init, headers: headers(init.headers) });
  const text = await response.text();
  for (const raw of response.headers.getSetCookie?.() ?? []) {
    const pair = raw.split(";")[0];
    if (pair.startsWith("covel_wugang_player=")) cookie = pair;
  }
  return { status: response.status, text };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForPort(port) {
  for (let i = 0; i < 120; i += 1) {
    await sleep(250);
    try {
      const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      if (info.webSocketDebuggerUrl) return info.webSocketDebuggerUrl;
    } catch {
      /* 还没起来 */
    }
  }
  return "";
}

/** 极简 CDP 客户端：够截图用。 */
async function screenshot(url, outPath, cookies) {
  let chrome = null;
  let port = EXTERNAL_PORT;
  if (!port) {
    port = 9222 + Math.floor(Math.random() * 500);
    chrome = spawn(
      CHROME,
      [
        "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
        "--hide-scrollbars", "--mute-audio",
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${resolve(`玩家数据/tmp/chrome-profile-${port}`)}`,
        `--window-size=${WIDTH},${HEIGHT}`,
        "about:blank",
      ],
      { stdio: "ignore", detached: true, windowsHide: true },
    );
    chrome.unref();
  }

  const wsUrl = await waitForPort(port);
  if (!wsUrl) {
    chrome?.kill();
    throw new Error(
      EXTERNAL_PORT
        ? `连不上调试端口 ${port}，请确认 Chrome 已用 --remote-debugging-port=${port} 启动`
        : "Chrome DevTools 端口没有就绪；请改用外部启动 Chrome 的方式（见文件头注释）",
    );
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });

  let nextId = 1;
  const pageErrors = [];
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") {
      pageErrors.push(message.params?.exceptionDetails?.exception?.description ?? "exception");
    }
    if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
      pageErrors.push((message.params.args ?? []).map((arg) => arg.value ?? arg.description ?? "").join(" "));
    }
    if (message.id && pending.has(message.id)) {
      const { resolve: ok, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else ok(message.result);
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((ok, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: ok, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  const { targetInfos } = await send("Target.getTargets");
  const existing = targetInfos.find((target) => target.type === "page");
  const targetId =
    existing?.targetId ?? (await send("Target.createTarget", { url: "about:blank" })).targetId;
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, sessionId);
  await send("Network.enable", {}, sessionId);
  await send("Runtime.enable", {}, sessionId);
  // 避免 Chrome 复用上一轮的模块/样式缓存（预览必须看到磁盘上的最新文件）
  await send("Network.setCacheDisabled", { cacheDisabled: true }, sessionId);
  await send(
    "Emulation.setDeviceMetricsOverride",
    { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );
  for (const pair of cookies) {
    const [name, ...rest] = pair.split("=");
    await send(
      "Network.setCookie",
      { name, value: rest.join("="), domain: "127.0.0.1", path: "/api" },
      sessionId,
    );
  }
  // 预览必须可复现：默认清掉上一轮留下的地图设置，只有显式 --preset 才写入。
  const presetJson =
    SETTINGS_JSON ||
    (PRESET && PRESETS[PRESET] ? JSON.stringify(PRESETS[PRESET]) : null);
  await send(
    "Page.addScriptToEvaluateOnNewDocument",
    {
      source: presetJson
        ? `try { localStorage.setItem("wugang.map.settings.v1", ${JSON.stringify(presetJson)}); } catch (error) {}`
        : `try { localStorage.removeItem("wugang.map.settings.v1"); } catch (error) {}`,
    },
    sessionId,
  );
  await send("Page.navigate", { url }, sessionId);
  await sleep(WAIT);
  if (CLICKS.length) {
    await send("Runtime.enable", {}, sessionId);
    const clickExpression = (wanted) => `(() => {
      const wanted = ${JSON.stringify("__WANTED__")};
      const scopes = [document.querySelector(".wg-map-tools"), document];
      for (const scope of scopes) {
        if (!scope) continue;
        const buttons = [...scope.querySelectorAll("button")];
        const target =
          buttons.find((element) => element.textContent.trim() === wanted) ??
          buttons.find((element) => element.textContent.includes(wanted));
        if (target) {
          target.click();
          return "clicked";
        }
      }
      return "not-found";
    })()`.replace(JSON.stringify("__WANTED__"), JSON.stringify(wanted));
    for (const wanted of CLICKS) {
      let outcome = "not-found";
      // 对话框内容可能是异步渲染的（例如"任务卡住自救"要先读任务状态），
      // 所以找不到就重试，而不是固定等一次。
      for (let attempt = 0; attempt < 15; attempt += 1) {
        const result = await send(
          "Runtime.evaluate",
          { expression: clickExpression(wanted), returnByValue: true },
          sessionId,
        );
        outcome = result.result?.value ?? "error";
        if (outcome === "clicked") break;
        await sleep(400);
      }
      console.log("点击「" + wanted + "」:", outcome);
      await sleep(600);
    }
  }

  if (INJECT_TOP > 0) {
    await send("Runtime.enable", {}, sessionId);
    await send(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const root = document.querySelector("#root");
          const spacer = document.createElement("div");
          spacer.style.height = ${INJECT_TOP} + "px";
          spacer.style.flex = "none";
          root.prepend(spacer);
          return true;
        })()`,
        returnByValue: true,
      },
      sessionId,
    );
    console.log("已注入顶部占位:", INJECT_TOP + "px");
    await sleep(2500);
  }

  if (SUBMIT) {
    await send("Runtime.enable", {}, sessionId);
    const result = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const input = document.querySelector(".wg-composer-input");
          const send = document.querySelector(".wg-composer-send");
          if (!input || !send) return { error: "composer missing" };
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
          setter.call(input, ${JSON.stringify("__TEXT__")});
          input.dispatchEvent(new Event("input", { bubbles: true }));
          send.click();
          await new Promise((r) => setTimeout(r, 900));
          const appInput = document.querySelector('[data-testid="stage-decision-input"]');
          return {
            appValue: appInput ? appInput.value : null,
            appDisabled: appInput ? appInput.disabled : null,
            composerValue: input.value,
          };
        })()`.replace(JSON.stringify("__TEXT__"), JSON.stringify(SUBMIT)),
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("提交测试:", JSON.stringify(result.result?.value));
    await sleep(600);
  }

  if (KEYS.length) {
    await send("Runtime.enable", {}, sessionId);
    for (const key of KEYS) {
      const pressed = await send(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const target = document.activeElement ?? document.body;
            target.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify("__KEY__")}, bubbles: true }));
            const now = document.activeElement;
            return ((now?.textContent ?? "") + " | " + (now?.className ?? "")).trim().slice(0, 80);
          })()`.replace(JSON.stringify("__KEY__"), JSON.stringify(key)),
          returnByValue: true,
        },
        sessionId,
      );
      console.log("按键 " + key + " → 焦点:", pressed.result?.value);
      await sleep(250);
    }
  }

  if (MOCK_SUBMIT) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const stage = document.querySelector('[data-testid="stage-view"]');
          window.__clicks = 0;
          const round = (roundIndex) => {
            document.querySelectorAll('[data-mock-input]').forEach((el) => el.remove());
            const input = document.createElement('textarea');
            input.setAttribute('data-testid', 'stage-decision-input');
            input.setAttribute('data-mock-input', '1');
            const button = document.createElement('button');
            button.type = 'button';
            button.setAttribute('data-mock-input', '1');
            button.textContent = '发送';
            button.addEventListener('click', () => { window.__clicks += 1; window.__roundClicked = roundIndex; const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(input, ''); });
            stage.append(input, button);
          };
          const submit = async (text) => {
            const composer = document.querySelector('.wg-composer-input');
            const send = document.querySelector('.wg-composer-send');
            if (!composer || !send) return { error: 'composer missing' };
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(composer, text);
            composer.dispatchEvent(new Event('input', { bubbles: true }));
            send.click();
            await new Promise((r) => setTimeout(r, 1200));
            return { clicks: window.__clicks, round: window.__roundClicked, composerValue: composer.value, inputValue: document.querySelector('[data-testid="stage-decision-input"]')?.value };
          };
          round(1);
          const first = await submit('第一轮测试行动');
          // 模拟应用回应：更新 guide 的 __turnId，触发面板解除等待态
          const sid = new URLSearchParams(location.search).get('sid');
          await fetch('/api/sessions/' + encodeURIComponent(sid) + '/plugin-data/guide/message/__turnId', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ value: 'mock-turn-2' }),
          });
          await new Promise((r) => setTimeout(r, 2600));
          round(2);
          const second = await submit('第二轮测试行动');
          return { first, second };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("提交测试:", JSON.stringify(run.result?.value));
  }

  if (MOCK_PENDING_STALE) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const stage = document.querySelector('[data-testid="stage-view"]');
          window.__clicks = 0;
          const input = document.createElement('textarea');
          input.setAttribute('data-testid', 'stage-decision-input');
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = '发送';
          button.addEventListener('click', () => {
            window.__clicks += 1;
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(input, '');
          });
          stage.append(input, button);
          // 模拟残留的等待态（pending 很旧）
          document.querySelector('.wg-story')?.setAttribute('data-pending', '1');
          const composer = document.querySelector('.wg-composer-input');
          const sendButton = document.querySelector('.wg-composer-send');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(composer, '残留等待态下的发送');
          composer.dispatchEvent(new Event('input', { bubbles: true }));
          sendButton.click();
          await new Promise((r) => setTimeout(r, 2400));
          return {
            clicks: window.__clicks,
            composerValue: composer.value,
            pending: document.querySelector('.wg-story')?.dataset.pending ?? null,
          };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("残留等待态测试:", JSON.stringify(run.result?.value));
  }

  if (MOCK_AUTH) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          try {
            await fetch('/api/health', {
              headers: { 'X-Provider-Keys': 'test-keys-123' },
            }).catch(() => {});
            const captured = typeof window.__wgAuthCaptured === 'function' ? window.__wgAuthCaptured() : null;
            const recorded = [];
            const real = window.fetch;
            window.fetch = async (url, init) => {
              if (String(url).includes('/api/actions')) {
                recorded.push(init?.headers ?? null);
                return new Response('data: {"type":"execution.completed"}\\n\\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
              }
              return real(url, init);
            };
            const composer = document.querySelector('.wg-composer-input');
            const sendButton = document.querySelector('.wg-composer-send');
            if (!composer || !sendButton) return { error: 'composer missing' };
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(composer, '鉴权头测试');
            composer.dispatchEvent(new Event('input', { bubbles: true }));
            sendButton.click();
            await new Promise((r) => setTimeout(r, 6500));
            const headers = recorded[0] ?? {};
            const keyName = Object.keys(headers).find((k) => k.toLowerCase() === 'x-provider-keys');
            return { captured, calls: recorded.length, hasKey: Boolean(keyName), value: keyName ? headers[keyName] : null, composerValue: composer.value, notice: document.querySelector('.wg-map-tools output')?.textContent ?? '', pending: document.querySelector('.wg-story')?.dataset.pending ?? null };
          } catch (error) {
            return { error: String(error && error.stack ? error.stack : error) };
          }
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("鉴权头测试:", JSON.stringify(run.result?.value));
  }

  if (MOCK_VIEW_POLL) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const stage = document.querySelector('[data-testid="stage-view"]');
          window.__clicks = 0;
          const input = document.createElement('textarea');
          input.setAttribute('data-testid', 'stage-decision-input');
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = '发送';
          button.addEventListener('click', () => {
            window.__clicks += 1;
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(input, '');
          });
          stage.append(input, button);
          const composer = document.querySelector('.wg-composer-input');
          const sendButton = document.querySelector('.wg-composer-send');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(composer, '服务端状态轮询测试');
          composer.dispatchEvent(new Event('input', { bubbles: true }));
          sendButton.click();
          await new Promise((r) => setTimeout(r, 1200));
          const during = document.documentElement.classList.contains('wg-generating');
          // 输入框整块消失，DOM 无法判断；只能靠服务端 view.execution.state
          input.remove();
          button.remove();
          await new Promise((r) => setTimeout(r, 5200));
          return { during, after: document.documentElement.classList.contains('wg-generating'), clicks: window.__clicks };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("服务端状态轮询测试:", JSON.stringify(run.result?.value));
  }

  if (MOCK_STAGE_STUCK) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const stage = document.querySelector('[data-testid="stage-view"]');
          window.__clicks = 0;
          const input = document.createElement('textarea');
          input.setAttribute('data-testid', 'stage-decision-input');
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = '发送';
          button.addEventListener('click', () => {
            window.__clicks += 1;
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(input, '');
          });
          stage.append(input, button);
          const composer = document.querySelector('.wg-composer-input');
          const sendButton = document.querySelector('.wg-composer-send');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(composer, '舞台发送后输入框消失');
          composer.dispatchEvent(new Event('input', { bubbles: true }));
          sendButton.click();
          await new Promise((r) => setTimeout(r, 1500));
          const during = document.documentElement.classList.contains('wg-generating');
          // 模拟舞台输入框被整块卸载
          input.remove();
          button.remove();
          // 模拟回合已提交：更新 guide __turnId，右栏内容签名变化
          const sid = new URLSearchParams(location.search).get('sid');
          await fetch('/api/sessions/' + encodeURIComponent(sid) + '/plugin-data/guide/message/__turnId', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ value: 'mock-turn-after-stage' }),
          });
          await new Promise((r) => setTimeout(r, 4500));
          return { during, after: document.documentElement.classList.contains('wg-generating'), clicks: window.__clicks };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("舞台卡死恢复测试:", JSON.stringify(run.result?.value));
  }

  if (MOCK_STUCK) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const stage = document.querySelector('[data-testid="stage-view"]');
          window.__clicks = 0;
          document.documentElement.classList.add('wg-generating');
          const input = document.createElement('textarea');
          input.setAttribute('data-testid', 'stage-decision-input');
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = '发送';
          button.addEventListener('click', () => {
            window.__clicks += 1;
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(input, '');
          });
          stage.append(input, button);
          const composer = document.querySelector('.wg-composer-input');
          const sendButton = document.querySelector('.wg-composer-send');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(composer, '状态机卡住后的自救发送');
          composer.dispatchEvent(new Event('input', { bubbles: true }));
          sendButton.click();
          await new Promise((r) => setTimeout(r, 2600));
          return {
            clicks: window.__clicks,
            composerValue: composer.value,
            tip: document.querySelector('.wg-story-pending')?.textContent ?? '',
          };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("卡死自救测试:", JSON.stringify(run.result?.value));
  }

  if (MOCK_HINTS) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const realFetch = window.fetch;
          window.fetch = async (url, init) => {
            if (String(url).includes('/investigation-guidance')) {
              return new Response(JSON.stringify({ choices: [
                { id: 'mock:1', text: '去问问阿鬼关于蜡印的事。' },
                { id: 'mock:2', text: '再回仓库检查那扇侧门。' },
              ] }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return realFetch(url, init);
          };
          await new Promise((r) => setTimeout(r, 4200));
          const section = document.querySelector('.wg-story-hints');
          return {
            hidden: section ? section.hidden : null,
            count: document.querySelectorAll('.wg-hint').length,
            text: (section?.textContent ?? '').trim().slice(0, 120),
          };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("卡关提示测试:", JSON.stringify(run.result?.value));
  }

  if (MOCK_STATE) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const log = [];
          const read = () => document.documentElement.classList.contains('wg-generating') ? 'generating' : 'idle';
          new MutationObserver(() => log.push(read())).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
          // 模拟文本模式点发送
          const wrap = document.createElement('div');
          wrap.setAttribute('data-testid', 'game-composer');
          const button = document.createElement('button');
          button.setAttribute('aria-label', '发送');
          wrap.append(button);
          document.body.append(wrap);
          button.click();
          const afterSend = read();
          // 模拟应用开始生成：舞台输入框禁用
          const stage = document.querySelector('[data-testid="stage-view"]');
          const input = document.createElement('textarea');
          input.setAttribute('data-testid', 'stage-decision-input');
          input.disabled = true;
          stage.append(input);
          await new Promise((r) => setTimeout(r, 2600));
          // 模拟生成结束：输入框恢复
          input.disabled = false;
          await new Promise((r) => setTimeout(r, 4200));
          return { afterSend, log, final: read() };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("状态机测试:", JSON.stringify(run.result?.value));
  }

  if (MOCK_HIDDEN) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const stage = document.querySelector('[data-testid="stage-view"]');
          window.__clicks = 0;
          window.__actionPosts = 0;
          const realFetch = window.fetch;
          window.fetch = async (url, init) => {
            if (String(url).includes('/api/actions')) window.__actionPosts += 1;
            return realFetch(url, init);
          };
          const input = document.createElement('textarea');
          input.setAttribute('data-testid', 'stage-decision-input');
          input.style.display = 'none';
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = '发送';
          button.style.display = 'none';
          button.addEventListener('click', () => {
            window.__clicks += 1;
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(input, '');
          });
          stage.append(input, button);
          const composer = document.querySelector('.wg-composer-input');
          const sendButton = document.querySelector('.wg-composer-send');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(composer, '隐藏发送键测试');
          composer.dispatchEvent(new Event('input', { bubbles: true }));
          sendButton.click();
          await new Promise((r) => setTimeout(r, 2400));
          return { clicks: window.__clicks, actionPosts: window.__actionPosts, composerValue: composer.value };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("隐藏键测试:", JSON.stringify(run.result?.value));
  }

  if (MOCK_GAP) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const stage = document.querySelector('[data-testid="stage-view"]');
          window.__clicks = 0;
          const composer = document.querySelector('.wg-composer-input');
          const sendButton = document.querySelector('.wg-composer-send');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(composer, '输入框短暂消失时提交');
          composer.dispatchEvent(new Event('input', { bubbles: true }));
          sendButton.click();
          // 模拟应用卸载输入框 1.6 秒后再重建
          setTimeout(() => {
            const input = document.createElement('textarea');
            input.setAttribute('data-testid', 'stage-decision-input');
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = '发送';
            button.addEventListener('click', () => {
              window.__clicks += 1;
              const setter2 = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
              setter2.call(input, '');
            });
            stage.append(input, button);
          }, 1600);
          await new Promise((r) => setTimeout(r, 4200));
          return {
            clicks: window.__clicks,
            composerValue: composer.value,
            notice: document.querySelector('.wg-map-tools output')?.textContent ?? '',
          };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("间隙测试:", JSON.stringify(run.result?.value));
  }

  if (MOCK_CHOICE) {
    await send("Runtime.enable", {}, sessionId);
    const run = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          // 预览会话没有应用自带的输入框，这里造一个，模拟真实舞台
          const stage = document.querySelector('[data-testid="stage-view"]');
          const mockInput = document.createElement('textarea');
          mockInput.setAttribute('data-testid', 'stage-decision-input');
          const mockSend = document.createElement('button');
          mockSend.type = 'button';
          mockSend.textContent = '发送';
          mockSend.addEventListener('click', () => {
            const setter2 = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter2.call(mockInput, '');
          });
          stage.append(mockInput, mockSend);
          const story = document.querySelector('.wg-story');
          const firstChoice = document.querySelector('.wg-story-choices .wg-choice');
          if (!story || !firstChoice) return { error: 'choice missing' };
          firstChoice.click();
          await new Promise((r) => setTimeout(r, 1400));
          const pendingAfterChoice = story.dataset.pending === '1';
          const pendingText = story.querySelector('.wg-story-pending')?.textContent ?? '';
          // 模拟应用执行：输入框禁用一段时间后恢复可用（不更新 guide，测试就绪检测）
          mockInput.disabled = true;
          await new Promise((r) => setTimeout(r, 2600));
          mockInput.disabled = false;
          await new Promise((r) => setTimeout(r, 4000));
          const pendingAfterReady = story.dataset.pending === '1';
          const composer = document.querySelector('.wg-composer-input');
          const sendButton = document.querySelector('.wg-composer-send');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(composer, '点选项之后的第二轮');
          composer.dispatchEvent(new Event('input', { bubbles: true }));
          sendButton.click();
          await new Promise((r) => setTimeout(r, 1200));
          return { pendingAfterChoice, pendingText, pendingAfterReady, composerValue: composer.value };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    console.log("选项测试:", JSON.stringify(run.result?.value));
  }

  if (SETTLE > 0) {
    console.log("等待 " + SETTLE + "ms 让状态收敛…");
    await sleep(SETTLE);
  }

  if (PROBE) {
    await send("Runtime.enable", {}, sessionId);
    const probe = await send(
      "Runtime.evaluate",
      {
        expression: [
          "(() => {",
          "  const toolbar = document.querySelector('.wg-map-tools');",
          "  return JSON.stringify({",
          "    toolbar: toolbar ? toolbar.innerText : null,",
          "    buttons: toolbar ? [...toolbar.querySelectorAll('button')].map((b) => b.textContent) : [],",
          "    floatSettings: !!document.querySelector('.wg-float-settings'),",
          "    questItems: [...document.querySelectorAll('.wg-quest-item')].map((el) => el.textContent),",
          "    exploreButtonText: document.querySelector('.wg-explore-btn')?.textContent ?? null,",
          "    immersive: document.documentElement.classList.contains('wg-immersive'),",
          "    debug: window.__wgDebug ?? null,",
          "    rightPanelDisplay: (() => { const e = document.querySelector('[data-testid=\"right-panel\"]'); return e ? getComputedStyle(e).display : null; })(),",
          "    hudButtons: [...document.querySelectorAll('[data-testid=\"stage-hud\"] button')].map((b) => ({ label: b.getAttribute('aria-label'), title: b.getAttribute('title'), text: b.textContent.trim().slice(0, 10) })),",
                "    composerTestids: [...document.querySelectorAll('[data-testid*=\"composer\"], [data-testid*=\"chat\"], [data-testid*=\"input\"]')].map((e) => ({ id: e.getAttribute('data-testid'), tag: e.tagName, disabled: e.disabled ?? null })),",
          "    sendButtons: [...document.querySelectorAll('button')].filter((b) => /发送|send|submit/i.test((b.getAttribute('aria-label') ?? '') + ' ' + b.textContent)).map((b) => ({ label: b.getAttribute('aria-label'), testid: b.getAttribute('data-testid'), disabled: b.disabled })).slice(0, 12),",
    "    stageIds: [...document.querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid')).slice(0, 60),",
          "    fieldHtml: (() => { const f = document.querySelector('.wg-field'); return f ? f.innerHTML.slice(0, 600) : null; })(),",
          "    choicesHtml: (() => { const el = document.querySelector('[data-testid=\"stage-choices\"]'); return el ? el.innerHTML.slice(0, 900) : null; })(),",
          "    inputInfo: (() => { const el = document.querySelector('[data-testid=\"stage-decision-input\"]'); if (!el) return null; const next = el.nextElementSibling; const parent = el.parentElement; return { disabled: el.disabled, value: el.value, nextTag: next ? next.tagName : null, nextText: next ? next.textContent.trim().slice(0, 20) : null, parentTag: parent ? parent.tagName : null, parentButtons: parent ? [...parent.querySelectorAll('button')].map((b) => ({ text: b.textContent.trim().slice(0, 10), disabled: b.disabled, type: b.type })) : [] }; })(),",
          "    sidebars: (() => { const r = (e) => { if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), display: getComputedStyle(e).display }; }; return { left: r(document.querySelector('[data-testid=\"left-panel\"]')), right: r(document.querySelector('[data-testid=\"right-panel\"]')), rightInner: r(document.querySelector('[class*=right-panel]')) }; })(),",
          "    stageHtml: (() => { const s = document.querySelector('[data-testid=\"stage-view\"]'); return s ? s.innerHTML.slice(0, 2500) : null; })(),",
          "    buttonRects: toolbar ? [...toolbar.querySelectorAll('button')].map((b) => { const r = b.getBoundingClientRect(); return { text: b.textContent, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; }) : [],",
          "    dialogs: [...document.querySelectorAll('dialog')].map((d) => ({ cls: d.className, open: d.open, title: d.querySelector('h2') ? d.querySelector('h2').textContent : '' })),",
          "    dialogButtons: [...document.querySelectorAll('dialog button')].map((b) => b.textContent.trim()).slice(0, 40),",
          "    storageKeys: Object.keys(localStorage).slice(0, 40),",
          "    settingsRaw: localStorage.getItem('wugang.map.settings.v1'),",
          "    rects: (() => { const t = document.querySelector('.wg-map-tools'); const f = document.querySelector('.wg-field'); const fr = document.querySelector('.wg-frame'); const st = document.querySelector('.wg-story'); const q = document.querySelector('.wg-quest-card'); const r = (e) => e ? e.getBoundingClientRect() : null; const cst = f ? getComputedStyle(f) : null; return { toolbar: r(t), field: r(f), frame: r(fr), story: r(st), quest: r(q), fieldInset: cst ? { top: cst.top, right: cst.right, bottom: cst.bottom, left: cst.left } : null, rootFont: getComputedStyle(document.documentElement).fontSize, viewport: { w: innerWidth, h: innerHeight } }; })(),",
          "  });",
          "})()",
        ].join("\n"),
        returnByValue: true,
      },
      sessionId,
    );
    console.log("probe:", probe.result?.value);
    await sleep(300);
  }
  if (EVAL) {
    await send("Runtime.enable", {}, sessionId);
    const evaluated = await send(
      "Runtime.evaluate",
      { expression: EVAL, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    console.log("eval result:", JSON.stringify(evaluated.result ?? evaluated));
    await sleep(300);
  }

  if (pageErrors.length) {
    console.log("页面错误:", pageErrors.slice(0, 6).join(" | ").slice(0, 1200));
  }
  const shot = await send("Page.captureScreenshot", { format: "png" }, sessionId);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, Buffer.from(shot.data, "base64"));

  ws.close();
  chrome?.kill();
  await sleep(400);
}

try {
  const created = JSON.parse(
    (await http("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ worldId: "wugang-changye", locale: "zh-CN", plugins: PLUGINS }),
    })).text,
  );
  const sessionId = created.id;
  console.log("临时会话:", sessionId);

  // 新存档要先选模式（explore/story）；预览默认写成剧情模式，避免弹选择框。
  const MODE = argOf("--mode", "story");
  if (MODE !== "none") {
    await http(`/api/sessions/${sessionId}/map-mode`, {
      method: "PUT",
      body: JSON.stringify({ mode: MODE }),
    });
    console.log("模式:", MODE);
  }

  // 让临时会话直接进入 playing（否则 UI 停在"准备中/开始冒险"遮罩上，
  // 看不到舞台）。只改这一条我们刚创建的记录，并带上完整的 setup 状态。
  const setupDone = {
    "char-creator/player-init": { state: "done", resolution: "waived", generation: 1, attempts: 1 },
    pregame: { state: "done", resolution: "waived", generation: 1, attempts: 1 },
    "scene-stage/seed": { state: "done", resolution: "waived", generation: 1, attempts: 1 },
    "world-init/schema-gen": { state: "done", resolution: "waived", generation: 1, attempts: 1 },
  };
  {
    if (KEEP_SETUP) {
      console.log("保留 setup 阶段（仅用于查看开场遮罩）");
    } else {
    const db = new DatabaseSync("玩家数据/data/covel.db");
    try {
      if (!sessionId.startsWith("wugang-changye-")) throw new Error("拒绝修改非临时会话");
      db.prepare("UPDATE sessions SET phase = ?, setup_runtimes = ? WHERE id = ?").run(
        "playing",
        JSON.stringify(setupDone),
        sessionId,
      );
      console.log("会话已置为 playing（仅预览用）");
    } finally {
      db.close();
    }
    }
  }

  const scene = SCENES[SCENE] ?? SCENES.backstage;
  const stage = {
    ...scene,
    variant: "night",
    variantLabel: { zh: "夜", en: "Night" },
    source: "none",
    sourceLabel: { zh: "无背景", en: "No backdrop" },
    resolved: null,
    turnId: "preview",
    enteredTurn: 6,
    updatedAt: new Date().toISOString(),
  };
  console.log(
    "写入 stage/current:",
    (
      await http(`/api/sessions/${sessionId}/plugin-data/scene-stage/stage/current`, {
        method: "PUT",
        body: JSON.stringify({ value: stage }),
      })
    ).status,
  );
  if (!NO_STORY) {
    // 预置一份「剧情现场」：guide 决策/选项、在场人物、分段说话人。
    // 这样截图能验证右侧「现场记录」面板（叙述用 recap 兜底）。
    const guideItems = {
      __turnId: "preview-turn",
      scene: "百乐门后台",
      recap:
        "沈曼把玫红耳坠收进镜台的小抽屉，抽屉推上去，声音很轻。她没再问第二遍，只是把身子侧了侧，让灯下的那张票露在你和她中间。",
      decision: "你要怎么回应她？",
      prompt1Text: "把旧船票递给她。",
      prompt1Label: { zh: "递票" },
      prompt1Icon: "zap",
      prompt1Color: "green",
      prompt2Text: "问她昨晚的演出情况。",
      prompt2Label: { zh: "追问" },
      prompt2Icon: "lightbulb",
      prompt2Color: "purple",
      prompt3Text: "打听百乐门的其他人。",
      prompt3Label: { zh: "打听" },
      prompt3Icon: "eye",
      prompt3Color: "blue",
      prompt4Text: "暂时离开后台。",
      prompt4Label: { zh: "离开" },
      prompt4Icon: "arrow-right",
      prompt4Color: "amber",
    };
    for (const [key, value] of Object.entries(guideItems)) {
      await http(`/api/sessions/${sessionId}/plugin-data/guide/message/${key}`, {
        method: "PUT",
        body: JSON.stringify({ value }),
      });
    }
    await http(`/api/sessions/${sessionId}/plugin-data/scene-stage/active-cast/current`, {
      method: "PUT",
      body: JSON.stringify({
        value: {
          speakers: [
            {
              id: "npc-shen-man",
              name: "沈曼",
              type: "npc",
              description:
                "百乐门的驻场歌手。她知道码头上往来的人，也记得周砚生最后一次登台时的样子。",
              fields: { occupation: "百乐门舞女" },
            },
          ],
        },
      }),
    });
    await http(`/api/sessions/${sessionId}/plugin-data/scene-stage/dialogue/current`, {
      method: "PUT",
      body: JSON.stringify({
        value: { schemaVersion: 1, turnId: "preview-turn", paragraphSpeakers: [{ characterId: "npc-shen-man", displayName: "沈曼" }, null] },
      }),
    });
    console.log("剧情面板数据已预置");
  }
  console.log(
    "写入 quests:",
    (
      await http(`/api/sessions/${sessionId}/plugin-data/core-quest/quests/missing-clerk`, {
        method: "PUT",
        body: JSON.stringify({ value: QUEST }),
      })
    ).status,
  );

  await screenshot(`${BASE}/session?sid=${encodeURIComponent(sessionId)}`, OUT, cookie ? [cookie] : []);
  console.log("截图:", OUT);

  console.log(
    "清理临时会话:",
    (await http(`/api/sessions/${sessionId}`, { method: "DELETE" })).status,
  );
} catch (error) {
  console.error("预览失败:", error.message);
  process.exit(1);
}
