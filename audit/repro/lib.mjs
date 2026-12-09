/**
 * repro 公共库：服务端 HTTP/SSE 客户端 + 极简 CDP 客户端。
 * 仅使用 runtime/node.exe 内置能力（fetch / WebSocket / node:sqlite）。
 */
import { mkdirSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { dirname } from "node:path";

export const BASE = process.env.WG_BASE ?? "http://127.0.0.1:17836";
export const CHROME = process.env.WG_CHROME ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
export const CDP_PORT = Number(process.env.WG_CDP_PORT ?? 9333);
export const cdpPort = () => Number(process.env.WG_CDP_PORT ?? 9333);
export const OUT_DIR = "audit/repro";
export const LOG_DIR = "audit/repro/logs";

export const PLUGINS = [
  "pregame", "world-init", "char-creator", "chat-mode-narrator", "scene-stage",
  "guide", "character-blueprint", "living-world-rules", "branch-reply", "world-ir",
  "core-quest", "inventory", "wugang-memory", "wugang-offline",
];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function ensureDirs() {
  for (const dir of [OUT_DIR, LOG_DIR, "玩家数据/tmp"]) mkdirSync(dir, { recursive: true });
}

/** 把结果同时打到 stdout 并落盘（JSON 便于复核）。 */
export function saveJson(name, value) {
  ensureDirs();
  const path = `${LOG_DIR}/${name}`;
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
  return path;
}

/** 记录当前被测前端版本（git HEAD + map.js/story-panel.js 的 sha256/mtime）。 */
export function currentVersion() {
  const files = {
    "server/web-dist/linzhou-map/map.js": "audit/repro/pinned/map.js",
    "server/web-dist/linzhou-map/story-panel.js": "audit/repro/pinned/story-panel.js",
    "server/web-dist/index.html": null,
  };
  const result = { at: new Date().toISOString(), gitHead: null, gitStatus: null, files: {} };
  try {
    result.gitHead = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
    result.gitStatus = execSync("git status --porcelain", { encoding: "utf8" }).trim();
  } catch {
    /* git 不可用时留空 */
  }
  for (const [file] of Object.entries(files)) {
    try {
      const bytes = readFileSync(file);
      result.files[file] = {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
        mtime: statSync(file).mtime.toISOString(),
      };
    } catch (error) {
      result.files[file] = { error: String(error.message ?? error) };
    }
  }
  return result;
}

/** 被测版本写进每个实验日志（start/end 两次，检测实验期间是否被外部改动）。 */
export function versionPair() {
  return { before: currentVersion(), after: null };
}
export function finishVersion(pair) {
  pair.after = currentVersion();
  return pair;
}

/** 带 cookie 的 API 客户端（会话按 covel_wugang_player cookie 隔离）。 */
export function createApi() {
  let cookie = "";
  const client = {
    get cookie() { return cookie; },
    setCookie(pair) { if (pair) cookie = pair; },
    async http(path, init = {}) {
      const response = await fetch(BASE + path, {
        ...init,
        headers: {
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      for (const raw of response.headers.getSetCookie?.() ?? []) {
        const pair = raw.split(";")[0];
        if (pair.startsWith("covel_wugang_player=")) cookie = pair;
      }
      return { status: response.status, text, headers: response.headers };
    },
    async json(path, init = {}) {
      const r = await client.http(path, init);
      if (r.status < 200 || r.status >= 300) {
        throw new Error(`GET ${path} → ${r.status}: ${r.text.slice(0, 400)}`);
      }
      return JSON.parse(r.text);
    },
    async getView(sessionId) {
      const r = await client.http(`/api/sessions/${encodeURIComponent(sessionId)}/view`, {
        headers: { "cache-control": "no-store" },
      });
      if (r.status !== 200) return { status: r.status, error: r.text.slice(0, 300) };
      const data = JSON.parse(r.text);
      return {
        status: r.status,
        execution: data.execution,
        phase: data.session?.phase,
        messageCount: data.messages?.length ?? 0,
      };
    },
    async createSession({ worldId = "wugang-changye", locale = "zh-CN", plugins = PLUGINS } = {}) {
      const r = await client.http("/api/sessions", {
        method: "POST",
        body: JSON.stringify({ worldId, locale, plugins }),
      });
      if (r.status !== 201 && r.status !== 200) throw new Error(`create session → ${r.status}: ${r.text.slice(0, 400)}`);
      return JSON.parse(r.text);
    },
    async deleteSession(sessionId) {
      return client.http(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    },
    async putPluginData(sessionId, path, value) {
      return client.http(`/api/sessions/${encodeURIComponent(sessionId)}/plugin-data/${path}`, {
        method: "PUT",
        body: JSON.stringify({ value }),
      });
    },
    async putMode(sessionId, mode) {
      return client.http(`/api/sessions/${encodeURIComponent(sessionId)}/map-mode`, {
        method: "PUT",
        body: JSON.stringify({ mode }),
      });
    },
  };
  return client;
}

/**
 * 发起 /api/actions（SSE）。返回 { status, headersAt, events, eventsAt, text, done }。
 * events 里带接收时间，用于和服务端 trace 时间比对。
 */
export async function postAction(api, body, { timeoutMs = 30000 } = {}) {
  const startedAt = Date.now();
  const response = await fetch(`${BASE}/api/actions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(api.cookie ? { cookie: api.cookie } : {}),
    },
    body: JSON.stringify(body),
  });
  const headersAt = Date.now();
  const events = [];
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  const reader = response.body?.getReader();
  const timer = setTimeout(() => reader?.cancel().catch(() => {}), timeoutMs);
  if (reader) {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        text += chunk;
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              const event = JSON.parse(line.slice(6));
              events.push({ at: Date.now(), type: event.type, payload: event.payload });
            } catch {
              /* 忽略非 JSON */
            }
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
  return { status: response.status, startedAt, headersAt, finishedAt: Date.now(), events, text };
}

/** 只读查询本地 SQLite（不写库）。 */
export async function withDb(fn) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync("玩家数据/data/covel.db", { readOnly: true });
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

/** 读取某会话的 trace 事件（按 created_at 升序）。 */
export async function readTraceEvents(sessionId, types = null) {
  return withDb((db) => {
    const rows = db
      .prepare(
        "select id, session_id, type, turn_id, payload, created_at, seq from trace_events where session_id = ? order by created_at asc, seq asc",
      )
      .all(sessionId);
    return rows
      .map((row) => ({
        ...row,
        payload: (() => { try { return JSON.parse(row.payload); } catch { return row.payload; } })(),
      }))
      .filter((row) => !types || types.includes(row.type));
  });
}

// ────────────────────────────── CDP ──────────────────────────────

export async function waitForPort(port = 9333, attempts = 60) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      if (info.webSocketDebuggerUrl) return info.webSocketDebuggerUrl;
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  return "";
}

export class CDP {
  constructor(ws, send, targetId, sessionId) {
    this.ws = ws;
    this._send = send;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.pageErrors = [];
    this.consoleLines = [];
  }

  static async connect(port = 9333, { createTarget = true } = {}) {
    const wsUrl = await waitForPort(port);
    if (!wsUrl) throw new Error(`CDP 端口 ${port} 未就绪`);
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    let nextId = 1;
    const pending = new Map();
    const listeners = new Set();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.method === "Runtime.exceptionThrown") {
        listeners.forEach((fn) => fn(message));
      } else if (message.method === "Runtime.consoleAPICalled" || message.method === "Log.entryAdded") {
        listeners.forEach((fn) => fn(message));
      } else if (message.method) {
        listeners.forEach((fn) => fn(message));
      }
      if (message.id && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    });
    const send = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });

    let targetId;
    if (createTarget) {
      targetId = (await send("Target.createTarget", { url: "about:blank" })).targetId;
    } else {
      const { targetInfos } = await send("Target.getTargets");
      targetId = targetInfos.find((t) => t.type === "page")?.targetId;
      if (!targetId) targetId = (await send("Target.createTarget", { url: "about:blank" })).targetId;
    }
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cdp = new CDP(ws, send, targetId, sessionId);
    try {
      await send("Target.activateTarget", { targetId });
    } catch {
      /* 旧版 Chrome 可能不支持 */
    }
    cdp.onMessage = (fn) => listeners.add(fn);
    await cdp.call("Page.enable", {});
    await cdp.call("Runtime.enable", {});
    await cdp.call("Network.enable", {});
    await cdp.call("Log.enable", {});
    await cdp.call("Network.setCacheDisabled", { cacheDisabled: true });
    cdp.onMessage((message) => {
      if (message.method === "Runtime.exceptionThrown") {
        cdp.pageErrors.push(message.params?.exceptionDetails?.exception?.description ?? "exception");
      }
      if (message.method === "Runtime.consoleAPICalled") {
        const type = message.params?.type;
        const text = (message.params?.args ?? []).map((arg) => arg.value ?? arg.description ?? "").join(" ");
        cdp.consoleLines.push({ type, text });
        if (type === "error") cdp.pageErrors.push(text);
      }
    });
    return cdp;
  }

  call(method, params = {}) {
    const timeoutMs = Number(process.env.WG_CDP_TIMEOUT_MS ?? 20000);
    const sendPromise = this._send(method, params, this.sessionId);
    if (!timeoutMs) return sendPromise;
    return Promise.race([
      sendPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`CDP ${method} 超时 ${timeoutMs}ms`)), timeoutMs)),
    ]);
  }

  async addInitScript(source) {
    await this.call("Page.addScriptToEvaluateOnNewDocument", { source });
  }

  async setDeviceMetrics(width = 1440, height = 960) {
    await this.call("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
  }

  async setCookie({ name, value, domain = "127.0.0.1", path = "/api", url }) {
    const params = url
      ? { name, value, url, path }
      : { name, value, domain, path };
    const result = await this.call("Network.setCookie", params);
    return result;
  }

  async navigate(url, waitMs = 4000) {
    await this.call("Page.navigate", { url });
    await sleep(waitMs);
  }

  async evaluate(expression, { awaitPromise = true, timeout = 30000 } = {}) {
    const result = await this.call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
      timeout,
    });
    if (result.exceptionDetails) {
      throw new Error(`页面求值异常: ${result.exceptionDetails.text ?? ""} ${result.exceptionDetails.exception?.description ?? ""}`);
    }
    return result.result?.value;
  }

  async screenshot(path) {
    const shot = await this.call("Page.captureScreenshot", { format: "png" });
    ensureDirs();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(shot.data, "base64"));
    return path;
  }

  async close() {
    try { this.ws.close(); } catch { /* noop */ }
  }
}

/** 轮询局部视图直到条件满足或超时。 */
export async function waitUntil(fn, { timeoutMs = 15000, intervalMs = 100 } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  return last;
}
