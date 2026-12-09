/**
 * 每存档的游玩模式（一次性选择，选定后不可改）。
 *
 *   explore = 探索模式：关闭选项，只保留输入框，玩家自由发挥
 *   story   = 剧情模式：保留选项 + 输入框
 *
 * 存在 plugin_data（pluginId=linzhou-map, namespace=ui, key=mode），跟着存档走；
 * PUT 只在"尚未选择"时成功，已选择后再写一律 409——不可修改由服务端保证。
 */
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { errorBody } from "../../api-error.js";
import { resolveSessionParam } from "./session/session-guard.js";

const mapModeRoutes = new Hono();
const PLUGIN_ID = "linzhou-map";
const NAMESPACE = "ui";
const KEY = "mode";
const MODES = new Set(["explore", "story"]);

async function readMode(store, sessionId) {
  const row = await store.getPluginData(sessionId, PLUGIN_ID, NAMESPACE, KEY);
  const mode = row?.value?.mode;
  return {
    row,
    mode: MODES.has(mode) ? mode : null,
    chosenAt: typeof row?.value?.chosenAt === "string" ? row.value.chosenAt : null,
  };
}

mapModeRoutes.get("/:id/map-mode", async (c) => {
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  const store = c.get("store");
  const { mode, chosenAt } = await readMode(store, resolved.session.id);
  return c.json({ mode, chosenAt });
});

mapModeRoutes.put("/:id/map-mode", async (c) => {
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  let body = null;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorBody("Invalid JSON body"), 400);
  }
  const mode = body?.mode;
  if (!MODES.has(mode)) {
    return c.json(errorBody('mode must be "explore" or "story"'), 400);
  }
  const store = c.get("store");
  const sessionId = resolved.session.id;
  const current = await readMode(store, sessionId);
  if (current.mode) {
    // 已经选过：不覆盖。相同模式幂等返回，不同模式明确拒绝。
    if (current.mode === mode) {
      return c.json({ mode: current.mode, chosenAt: current.chosenAt, unchanged: true });
    }
    return c.json(
      errorBody("游玩模式已选定，不能修改"),
      409,
    );
  }
  const now = new Date().toISOString();
  await store.setPluginData({
    id: current.row?.id ?? randomUUID(),
    sessionId,
    pluginId: PLUGIN_ID,
    namespace: NAMESPACE,
    key: KEY,
    value: { mode, chosenAt: now },
    createdAt: current.row?.createdAt ?? now,
    updatedAt: now,
  });
  return c.json({ mode, chosenAt: now });
});

export { mapModeRoutes };
