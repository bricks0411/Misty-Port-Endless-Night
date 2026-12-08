/**
 * 3D 探索片段启动桥（产品层 glue）。
 *
 * 玩法：浏览器在剧情里给出「进入 3D 探索」按钮 → 本机服务器 spawn
 * `Wugang3D.exe` → 玩家在 3D 里探索，退出时进程结束 → 服务读取它的
 * 结果文件（Saved/Investigation/*.json）→ 前端按 evidenceId 映射把对应
 * 任务目标标记完成。
 *
 * 设计约束：
 *   - 只允许启动配置里写死的 exe，不接受任何来自网页的路径/参数拼接；
 *   - 只绑定 127.0.0.1 的单机服务，一个会话同时只允许一个 3D 进程；
 *   - 配置缺失 / exe 不存在 / 已禁用时，接口返回 enabled:false，前端隐藏按钮；
 *   - 不在这里改任务数据：结果只作为 status 返回，写入由前端复用
 *     `writeQuestState`（与「任务卡住自救」同一条写路径 + 审计）。
 */
import { Hono } from "hono";
import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { resolveSessionParam } from "./session/session-guard.js";
import { matchPlaceScene } from "../../../plugins/core-quest/lib/wugang-places.js";

const explore3dRoutes = new Hono();

/** sessionId → 运行中的进程状态 */
const runs = new Map();

/** 读取玩家数据目录（与其它产品 glue 一致：COVEL_HOME = 玩家数据）。 */
function homeDir(c) {
  return c.get("covelHome") || process.env.COVEL_HOME || "";
}

async function readConfig(c) {
  const home = homeDir(c);
  if (!home) return null;
  try {
    const raw = await readFile(
      join(home, "config", "explore3d.json"),
      "utf8",
    );
    const config = JSON.parse(raw);
    if (!config || typeof config !== "object") return null;
    return config;
  } catch {
    return null;
  }
}

/** 相对路径按「项目根目录」解析（玩家数据 的上一级）。 */
function resolveProjectPath(c, value) {
  if (typeof value !== "string" || !value) return "";
  if (isAbsolute(value)) return value;
  const home = homeDir(c);
  const root = home ? dirname(home) : process.cwd();
  return resolve(root, value);
}

async function exists(file) {
  if (!file) return false;
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** 当前会话所在的地点 id（老存档用显示名反查）。 */
async function sessionPlace(c, sessionId) {
  const store = c.get("store");
  try {
    const row = await store.getPluginData(
      sessionId,
      "scene-stage",
      "stage",
      "current",
    );
    const stage = row?.value;
    if (typeof stage?.placeId === "string" && stage.placeId) {
      return stage.placeId;
    }
    const byName = matchPlaceScene(stage?.name ?? "");
    return byName?.id ?? "";
  } catch {
    return "";
  }
}

function segmentFor(config, placeId) {
  const segments = Array.isArray(config?.segments) ? config.segments : [];
  return segments.find((segment) => segment?.placeId === placeId) ?? null;
}

function finishedResult(config, run) {
  if (!run || run.exitCode === null) return null;
  return run.result ?? null;
}

async function readResult(c, config) {
  const file = resolveProjectPath(c, config?.resultFile);
  if (!file) return null;
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      scene: typeof parsed.scene === "string" ? parsed.scene : "",
      completed: parsed.completed === true,
      evidenceId: typeof parsed.evidenceId === "string" ? parsed.evidenceId : "",
    };
  } catch {
    return null;
  }
}

/** 组装一次 status（launch/status 共用）。 */
async function buildStatus(c, session) {
  const config = await readConfig(c);
  if (!config || config.enabled !== true) {
    return { enabled: false, available: false, running: false };
  }
  const placeId = await sessionPlace(c, session.id);
  const segment = segmentFor(config, placeId);
  const exe = resolveProjectPath(c, config.exe);
  const exeReady = await exists(exe);
  const run = runs.get(session.id);
  const running = Boolean(run && run.exitCode === null);
  let result = finishedResult(config, run);
  if (!running && run && run.exitCode !== null && !result) {
    result = await readResult(c, config);
    run.result = result;
  }
  const objectiveId =
    result?.completed && result.evidenceId && segment?.evidenceObjectives
      ? (segment.evidenceObjectives[result.evidenceId] ?? "")
      : "";
  return {
    enabled: true,
    available: Boolean(segment && exeReady),
    running,
    exeReady,
    segment: segment
      ? {
          placeId: segment.placeId,
          label: segment.label ?? "进入 3D 探索",
          sceneId: segment.sceneId ?? "",
        }
      : null,
    exitCode: running ? null : (run?.exitCode ?? null),
    result,
    objectiveId,
  };
}

explore3dRoutes.get("/:id/explore3d/status", async (c) => {
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  return c.json(await buildStatus(c, resolved.session));
});

explore3dRoutes.post("/:id/explore3d/launch", async (c) => {
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  const session = resolved.session;
  const status = await buildStatus(c, session);
  if (!status.enabled || !status.segment) {
    return c.json({ ...status, launched: false, reason: "unavailable" });
  }
  if (!status.exeReady) {
    return c.json({ ...status, launched: false, reason: "exe-not-found" }, 409);
  }
  if (status.running) {
    return c.json({ ...status, launched: false, reason: "already-running" });
  }
  const config = await readConfig(c);
  const exe = resolveProjectPath(c, config.exe);
  const args = Array.isArray(config.args)
    ? config.args.filter((arg) => typeof arg === "string")
    : [];
  // 启动前清掉上一轮的结果，避免把旧结果当成本次结果。
  try {
    const resultFile = resolveProjectPath(c, config.resultFile);
    if (resultFile) await (await import("node:fs/promises")).rm(resultFile, { force: true });
  } catch {
    /* 结果文件不存在也无妨 */
  }
  let child;
  try {
    child = spawn(exe, args, {
      cwd: dirname(exe),
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
  } catch (error) {
    return c.json(
      { ...status, launched: false, reason: "spawn-failed", message: String(error?.message ?? error) },
      500,
    );
  }
  const run = { child, exitCode: null, startedAt: Date.now(), result: null };
  runs.set(session.id, run);
  child.once("exit", (code) => {
    run.exitCode = typeof code === "number" ? code : -1;
  });
  child.once("error", () => {
    if (run.exitCode === null) run.exitCode = -1;
  });
  child.unref();
  return c.json({
    ...status,
    running: true,
    launched: true,
    pid: child.pid ?? null,
  });
});

explore3dRoutes.post("/:id/explore3d/stop", async (c) => {
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  const run = runs.get(resolved.session.id);
  if (run && run.exitCode === null) {
    try {
      run.child.kill();
    } catch {
      /* 已退出 */
    }
    run.exitCode = -1;
  }
  return c.json(await buildStatus(c, resolved.session));
});

export { explore3dRoutes };
