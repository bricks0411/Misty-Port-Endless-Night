import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";
import { WUGANG_GUIDANCE_SERVER_SETTING } from "@covel/shared";
import { productWorldId } from "./product-world.js";
import { resolveContainedPath } from "./world-data/safe-path.js";
import { resolveWorldRoot } from "./world-data/session-import/utils.js";
// 地点表与意图层共用同一份权威数据（core-quest 的插件库）。
// 只读它的纯函数，不碰插件运行时。
import {
  matchPlaceScene,
  normalizePlaceRecords,
} from "../plugins/core-quest/lib/wugang-places.js";
const mainQuestId = "missing-clerk";
const questPlugin = "core-quest";
const questNamespace = "quests";
const guidanceVersion = 3;
const progressPlugins = ["world-ir", questPlugin];
// 引导整改：框架自带的默认值是 20 回合，对"试玩十分钟"来说等于永远不出提示。
// 这里把**产品默认**降到 3 回合；玩家在「设置 → 剧情提示」里存过的值仍然优先
// （WUGANG_GUIDANCE_SERVER_SETTING 的存储值会覆盖这个默认）。
const STALLED_TURNS_DEFAULT = 3;
const objectiveSchema = z.object({
  id: z.string(),
  text: z.string(),
  done: z.boolean().optional(),
  completedTurn: z.number().int().nonnegative().optional(),
  hintAfter: z.array(z.string()).optional(),
  hint: z.array(z.object({ text: z.string().trim().min(1), scene: z.string().optional() })).min(1).max(4).optional()
}).passthrough();
const questSchema = z.object({
  id: z.literal(mainQuestId),
  name: z.string(),
  description: z.string(),
  status: z.string().optional(),
  guidanceVersion: z.number().int().positive().optional(),
  updatedTurn: z.number().int().optional(),
  objectives: z.array(objectiveSchema)
}).passthrough();
const stageSchema = z.object({
  enteredTurn: z.number().int().nonnegative().optional(),
  placeId: z.string().optional(),
  name: z.string().optional(),
  turnId: z.string().optional(),
  updatedAt: z.iso.datetime().optional()
});
const guidanceClockSchema = z.object({
  lastSettledTurn: z.number().int().nonnegative().optional(),
  guidanceClockVersion: z.number().int().nonnegative().optional(),
  lastStoryProgressTurn: z.number().int().nonnegative().optional(),
  lastHintUsedTurn: z.number().int().nonnegative().optional()
});
function isWugangSession(session) {
  return productWorldId() === "wugang-changye" && session.worldId === "wugang-changye";
}
function wugangChoices(quest, turn, sceneEnteredTurn = 0, turnLimit = STALLED_TURNS_DEFAULT, placeId = "") {
  if (!quest || quest.status && quest.status !== "active") return [];
  const completed = /* @__PURE__ */ new Map();
  let stalledSince = sceneEnteredTurn;
  for (const objective of quest.objectives) {
    if (!objective.done) continue;
    const completedOn = Math.max(
      0,
      objective.completedTurn ?? quest.updatedTurn ?? 0
    );
    completed.set(objective.id, completedOn);
    if (objective.hint) stalledSince = Math.max(stalledSince, completedOn);
  }
  return quest.objectives.flatMap((objective) => {
    if (objective.done || !objective.hint) return [];
    let availableSince = stalledSince;
    for (const prerequisite of objective.hintAfter ?? []) {
      const completedOn = completed.get(prerequisite);
      if (completedOn === void 0) return [];
      availableSince = Math.max(availableSince, completedOn);
    }
    if (turn - availableSince < turnLimit) return [];
    // 场景过滤：标注了 scene 的提示只在对应地点给出，避免"人已经在仓库，
    // 还提示你去码头找他"。未标注的提示视为通用。
    return objective.hint.filter(({ scene }) => !scene || !placeId || scene === placeId).map(({ text }, index) => ({
      id: `wugang:${objective.id}:${index}`,
      text
    }));
  });
}
function currentGuideChoices(data, latestTurnId) {
  if (!latestTurnId || data.__turnId !== latestTurnId) return [];
  const seen = new Set();
  const choices = [];
  for (let n = 1; n <= 6; n++) {
    const value = data[`prompt${n}Text`];
    if (typeof value !== "string") continue;
    const text = value.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    choices.push({ id: `wugang:scene:${latestTurnId}:${n}`, text });
  }
  return choices;
}
async function readWugangChoices(store, session) {
  if (!isWugangSession(session) || session.status !== "active" || session.phase !== "playing")
    return [];
  const [questRow, stageRow, settings, placeRows, pacingRow] = await Promise.all([
    store.getPluginData(session.id, questPlugin, questNamespace, mainQuestId),
    store.getPluginData(session.id, "scene-stage", "stage", "current"),
    store.listServerSettings(),
    typeof store.listPluginData === "function"
      ? store.listPluginData(session.id, "core-quest", "places").catch(() => [])
      : Promise.resolve([]),
    store.getPluginData(session.id, questPlugin, "pacing", "state")
  ]);
  const places = normalizePlaceRecords(placeRows ?? []) ?? undefined;
  const storedLimit = settings.find(
    ({ key }) => key === WUGANG_GUIDANCE_SERVER_SETTING.key
  )?.value;
  const turnLimit =
    WUGANG_GUIDANCE_SERVER_SETTING.schema.safeParse(storedLimit).data ??
    WUGANG_GUIDANCE_SERVER_SETTING.default;
  if (session.completedPlayerTurns < turnLimit) return [];
  const quest = questSchema.safeParse(questRow?.value).data;
  const stage = stageSchema.safeParse(stageRow?.value).data;
  const clock = guidanceClockSchema.safeParse(pacingRow?.value).data;
  let enteredTurn = stage?.enteredTurn ?? 0;
  if (stage?.enteredTurn === void 0 && stage?.updatedAt && quest) {
    const [ledger, playerResults] = await Promise.all([
      store.listLogicalTurnCompletions(session.id),
      stage.turnId ? store.queryTurnResults(session.id, {
        turnId: stage.turnId,
        origins: ["player"],
        commitStatus: "committed",
        limit: 1
      }) : []
    ]);
    const stageUpdatedAt = stage.updatedAt;
    const earlierTurns = ledger.filter(
      ({ completedAt }) => completedAt < stageUpdatedAt
    ).length;
    enteredTurn = Math.min(
      session.completedPlayerTurns,
      earlierTurns + (playerResults.length > 0 ? 1 : 0)
    );
  }
  const cooldownFloor = Math.max((clock?.lastSettledTurn ?? 0) > 0 ? 0 : enteredTurn,
    clock?.guidanceClockVersion === 2 ? clock.lastStoryProgressTurn ?? 0 : 0,
    clock?.lastHintUsedTurn ?? 0);
  const eligible = wugangChoices(
    quest,
    session.completedPlayerTurns,
    cooldownFloor,
    turnLimit
  );
  // Scene tags select authored in-place actions, not whether the player may
  // receive a current, model-written direction to another unlocked location.
  if (!eligible.length && !wugangChoices(quest, session.completedPlayerTurns, cooldownFloor, turnLimit).length) return [];
  // Keep the authored stall clock, but show actions from the latest narrative.
  const [guideRows, latestResults] = await Promise.all([
    store.listPluginData(session.id, "guide", "message"),
    store.queryTurnResults(session.id, {
      origins: ["player", "continuation"],
      commitStatus: "committed",
      newestFirst: true,
      limit: 1
    })
  ]);
  return currentGuideChoices(
    Object.fromEntries(guideRows.map(({ key, value }) => [key, value])),
    latestResults[0]?.turnId
  );
}

/**
 * 当前地点 id。新记录用 `placeId`；老存档只有哈希 `sceneId`，
 * 按场景显示名反查地点表，保证提示的场景过滤对既有存档也生效。
 *
 * @param {{ placeId?: string, enteredTurn?: number } | undefined} stage
 * @returns {string}
 */
function resolvePlaceId(stage, places) {
  if (typeof stage?.placeId === "string" && stage.placeId) return stage.placeId;
  const name = typeof stage?.name === "string" ? stage.name : "";
  return name ? (matchPlaceScene(name, places)?.id ?? "") : "";
}
async function prepareWugangGuidance(store, session, worldsDirs) {
  if (!isWugangSession(session)) return session;
  const [row, pacingRow, settings] = await Promise.all([
    store.getPluginData(session.id, questPlugin, questNamespace, mainQuestId),
    store.getPluginData(session.id, questPlugin, "pacing", "config"),
    store.listServerSettings()
  ]);
  const storedLimit = settings.find(({ key }) => key === WUGANG_GUIDANCE_SERVER_SETTING.key)?.value;
  const turnLimit =
    WUGANG_GUIDANCE_SERVER_SETTING.schema.safeParse(storedLimit).data ??
    WUGANG_GUIDANCE_SERVER_SETTING.default;
  const needsPacingConfig = pacingRow?.value?.turnLimit !== turnLimit;
  const oldQuest = questSchema.safeParse(row?.value).data;
  const needsObjectives = oldQuest?.guidanceVersion !== guidanceVersion;
  const missingPlugins = progressPlugins.filter(
    (id) => !session.activePlugins.includes(id)
  );
  if (!needsObjectives && !missingPlugins.length && !needsPacingConfig) return session;
  const worldRoot = needsObjectives ? await resolveWorldRoot("wugang-changye", worldsDirs) : null;
  const questPath = worldRoot ? await resolveContainedPath(worldRoot, "data/quests.yaml", {
    rejectSymlinks: true
  }) : null;
  const seed = questPath ? z.array(z.unknown()).parse(parse(await readFile(questPath, "utf-8"))).map((entry) => questSchema.safeParse(entry).data).find((entry) => entry?.guidanceVersion === guidanceVersion) : void 0;
  if (needsObjectives && !seed) return session;
  const activePlugins = [...session.activePlugins, ...missingPlugins];
  await store.withTransaction(async (tx) => {
    if (needsPacingConfig) {
      const now = new Date().toISOString();
      await tx.setPluginData({
        id: pacingRow?.id ?? randomUUID(), sessionId: session.id,
        pluginId: questPlugin, namespace: "pacing", key: "config",
        value: { turnLimit }, createdAt: pacingRow?.createdAt ?? now, updatedAt: now
      });
    }
    if (seed) {
      const byId = new Map(
        oldQuest?.objectives.map((objective) => [objective.id, objective])
      );
      const now = (/* @__PURE__ */ new Date()).toISOString();
      await tx.setPluginData({
        id: row?.id ?? randomUUID(),
        sessionId: session.id,
        pluginId: questPlugin,
        namespace: questNamespace,
        key: mainQuestId,
        value: {
          ...seed,
          ...oldQuest,
          guidanceVersion,
          objectives: [
            ...seed.objectives.map((objective) => {
              const previous = byId.get(objective.id);
              return previous ? {
                ...objective,
                done: previous.done,
                completedTurn: previous.completedTurn
              } : objective;
            }),
            ...(oldQuest?.objectives ?? []).filter(
              ({ id }) => !seed.objectives.some((objective) => objective.id === id)
            )
          ]
        },
        createdAt: row?.createdAt ?? now,
        updatedAt: now
      });
    }
    if (missingPlugins.length)
      await tx.updateSession(session.id, { activePlugins });
  });
  return { ...session, activePlugins };
}
export {
  currentGuideChoices,
  prepareWugangGuidance,
  readWugangChoices,
  wugangChoices
};
