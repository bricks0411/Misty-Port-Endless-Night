import { availablePlaces, matchLocation, sceneUnlocked } from "./places.js";
import { fieldScenes } from "./field-scenes.js";
import {
  registerSceneView,
  sceneDescriptorOf,
  sceneViewKindFor,
  selectSceneView,
} from "./views/contract.js";
import { createField2dView } from "./views/field2d.js";
import { createPlaceholderView } from "./views/placeholder.js";
import { createStoryPanel } from "./story-panel.js";

// 场景视图注册表。将来加 3D 探索地图时，在这里多注册一个 `world3d` 即可，
// 其余代码（状态轮询、工具栏、地点表、行动提交）都不需要改。
registerSceneView("field2d", createField2dView);
registerSceneView("placeholder", createPlaceholderView);

const id = (name) => '[data-testid="' + name + '"]';
const artUrl = (name) => new URL(name, import.meta.url).href;
const sceneState = {
  session: "",
  location: "",
  completed: new Set(),
  objectives: [],
  questName: "",
  // 右侧「现场记录」面板的数据（全部来自插件数据/消息，不依赖预构建前端）
  narrative: "",
  speakers: [],
  cast: [],
  guide: null,
  explore: null,
  hints: [],
  mode: null, // "explore" = 探索模式（无选项） / "story" = 剧情模式 / null = 未选择
};

// ── 玩家可调设置（存在浏览器本地，进设置面板改）─────────────────────
// 设计原则：默认值与改造前完全一致（不改变老玩家的观感），
// 所有"变好看/变顺手"的选项都由玩家自己打开。
const SETTINGS_KEY = "wugang.map.settings.v1";
const DEFAULT_SETTINGS = Object.freeze({
  uiScale: 100,        // 工具栏/对话框字号缩放（80–140）
  markerScale: 100,    // 场景内互动点标签大小（80–150）
  showObjective: true, // 舞台左上角常驻「当前目标」
  showTips: true,      // 首次进入的操作提示
  autoHideTips: true,  // 提示在首次行动后自动收起
  fieldFill: "contain",// 场景画面：contain=按比例居中，fill=尽量填满可用区域
  walkSpeed: 100,      // 行走速度（60–160）
  showHotspots: true,  // 靠近时高亮可互动点
  showKeys: true,      // 舞台左下角的键位提示条
  showChoices: true,   // 右栏每轮的剧情/提示选项
  showStory: true,     // 右侧「现场记录」面板
  showHints: true,     // 卡关提示（连续多回合没进展时出现）
  showAppPanel: false, // 显示应用自带的状态侧栏（世界/角色/时间线）
  immersive: true,     // 沉浸模式：舞台视图下隐藏应用侧栏，构图更接近单屏游戏
});
let mapSettings = loadSettings();

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_SETTINGS };
    const merged = { ...DEFAULT_SETTINGS };
    for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
      const value = parsed[key];
      if (typeof value === typeof fallback && value !== null) merged[key] = value;
    }
    merged.uiScale = clampNumber(merged.uiScale, 80, 140);
    merged.markerScale = clampNumber(merged.markerScale, 80, 150);
    merged.walkSpeed = clampNumber(merged.walkSpeed, 60, 160);
    if (!["contain", "fill"].includes(merged.fieldFill)) merged.fieldFill = "contain";
    merged.immersive = merged.immersive !== false;
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function clampNumber(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(mapSettings));
  } catch {
    // 隐私模式下 localStorage 可能不可写：设置只在本次会话生效。
  }
}

function applySettings() {
  const root = document.documentElement;
  root.style.setProperty("--wg-ui-scale", String(mapSettings.uiScale / 100));
  root.style.setProperty("--wg-marker-scale", String(mapSettings.markerScale / 100));
  if (toolbar) {
    toolbar.classList.toggle("wg-hide-objective", !mapSettings.showObjective);
    toolbar.classList.toggle("wg-hide-tips", !mapSettings.showTips);
  }
  if (objectiveEl && !mapSettings.showObjective) objectiveEl.hidden = true;
  // 打开「侧栏」时自动退出沉浸模式，让应用自带的状态侧栏显示出来。
  const immersive = Boolean(stage) && mapSettings.immersive && !mapSettings.showAppPanel;
  document.documentElement.classList.toggle("wg-immersive", immersive);
  // 同时把标记挂在 stage 自己身上：应用可能重写 <html> 的 class，
  // 用 :has() 从 stage 反向隐藏两侧栏更稳。
  stage?.classList.toggle("wg-immersive", immersive);

  // 新增的提示类 UI 严格跟随设置：键位条、右栏提示选项都可以单独关掉。
  field?.bar?.classList.toggle("wg-hide-bar", !mapSettings.showKeys);
  if (storyPanel?.root) {
    storyPanel.root.hidden = !mapSettings.showStory;
    storyPanel.root.classList.toggle(
      "wg-hide-choices",
      !mapSettings.showChoices || sceneState.mode === "explore",
    );
    storyPanel.root.classList.toggle("wg-hide-hints", !mapSettings.showHints);
  }
  document.documentElement.classList.toggle(
    "wg-show-app-panel",
    Boolean(mapSettings.showAppPanel),
  );

  updateObjective();
}

let stage;
let toolbar;
let objectiveEl;
let questCard;
let storyPanel;
let exploreButton;
const exploreApplied = new Set();
let modeDialog;
let modeResolved = false;
let pendingSawBusy = false;

// ── 文本/舞台共用的发送状态机 ─────────────────────────────────────
// idle = 等待玩家输入（两侧发送键都可点）；generating = 内核生成剧情（两侧都置灰）。
// 1→2：玩家在任意一侧按下发送；2→1：服务端 SSE 的 execution.completed / *.failed。
const composerState = { state: "idle", reason: "" };

// 应用把模型 Key 存在浏览器里，通过 X-Provider-Keys 等请求头随请求携带，
// 服务端不保存 Key。我们的直发兜底必须原样带上这些头，否则会报"缺 Key"。
const capturedAuthHeaders = Object.create(null);
const AUTH_HEADER_NAMES = [
  "X-Provider-Keys",
  "X-Slot-Overrides",
  "X-Plugin-User-Settings",
];
window.__wgAuthCaptured = () => Object.keys(capturedAuthHeaders).length > 0;
{
  const originalFetch = window.fetch.bind(window);
  window.fetch = function patchedFetch(input, init) {
    try {
      const headers = init?.headers;
      if (headers) {
        for (const name of AUTH_HEADER_NAMES) {
          let value;
          if (typeof Headers !== "undefined" && headers instanceof Headers) {
            value = headers.get(name);
          } else {
            value =
              headers[name] ??
              headers[name.toLowerCase()] ??
              headers[name.toUpperCase()];
          }
          if (typeof value === "string" && value) {
            capturedAuthHeaders[name] = value;
          }
        }
      }
    } catch {
      // 头解析失败不影响请求本身
    }
    return originalFetch(input, init);
  };
}
let composerEvents;
let composerBusyTicks = 0;
let composerIdleTicks = 0;
let composerSawBusy = false;
let composerGeneratingSince = 0;
let composerSendAt = 0;
let composerIdleFromServer = 0;

function isGenerating() {
  return composerState.state === "generating";
}

function setComposerState(next, reason = "") {
  if (composerState.state === next) return;
  composerState.state = next;
  composerState.reason = reason;
  if (next === "generating") composerGeneratingSince = Date.now();
  document.documentElement.classList.toggle("wg-generating", next === "generating");
  if (next === "idle") {
    storyPanel?.clearPending();
  }
}

/** 订阅会话事件，用服务端的"开始/完成/失败"来驱动状态机。 */
function subscribeComposerState(session) {
  composerEvents?.close?.();
  composerEvents = undefined;
  if (typeof EventSource !== "function" || !session) return;

  const topics = encodeURIComponent("plugin,system,game,runtime,job,state");
  try {
    const source = new EventSource(
      "/api/events/stream?sessionId=" + encodeURIComponent(session) + "&topics=" + topics,
    );
    composerEvents = source;


    source.addEventListener("message", (event) => {
      let envelope = null;
      try {
        envelope = JSON.parse(event.data);
      } catch {
        return;
      }
      const type = String(
        envelope?.type ?? envelope?.event ?? envelope?.eventType ?? "",
      );

      if (!type) return;
      if (type === "execution.started") {
        setComposerState("generating", "sse-started");
      } else if (
        type === "execution.completed" ||
        /failed$/i.test(type) ||
        /^error$/i.test(type)
      ) {
        setComposerState("idle", "sse-done");
      }
    });
  } catch {
    // EventSource 不可用时退回轮询兜底（下面的 pending 就绪判定）
  }
}

/** 从应用输入框反推状态（文本/舞台两个输入框都看）。 */
let executionPollBusy = false;
/** 直接问服务端本回合状态：这是最权威的"生成结束"信号。 */
async function syncComposerFromServer() {
  if (!isGenerating() || executionPollBusy || !sceneState.session) return;
  executionPollBusy = true;
  try {
    const response = await fetch(
      "/api/sessions/" + encodeURIComponent(sceneState.session) + "/view",
      { cache: "no-store" },
    );
    if (response.ok) {
      const data = await response.json();
      const state = String(data?.execution?.state ?? "");
      if (
        state === "idle" ||
        state === "completed" ||
        state === "failed" ||
        state === "interrupted" ||
        state === "cancelled"
      ) {
        // 刚发出请求的前 2.5 秒内，服务端可能还没开始执行（仍是 idle），
        // 不能据此提前解除；连续两次 idle 才认为真的结束了。
        if (Date.now() - composerSendAt > 2500) {
          composerIdleFromServer += 1;
          if (composerIdleFromServer >= 2 || state !== "idle") {
            composerIdleFromServer = 0;
            composerSawBusy = false;
            setComposerState("idle", "server-" + state);
          }
        }
      } else {
        composerIdleFromServer = 0;
      }
    }
  } catch {
    // 忽略，下一轮再试
  } finally {
    executionPollBusy = false;
  }
}

function syncComposerFromDom() {
  const input = document.querySelector(
    '[data-testid="stage-decision-input"], [data-testid="game-composer-input"]',
  );
  if (!input) return;
  if (input.disabled) {
    composerBusyTicks += 1;
    composerIdleTicks = 0;
    composerSawBusy = true;
    setComposerState("generating", "dom-busy");
    return;
  }
  if (!isGenerating()) return;
  // 输入框可用就是"不忙"：即使没观察到禁用（应用可能没禁用它），
  // 或者 SSE 断线，也不能永远卡在 generating。
  composerIdleTicks += 1;
  const waited = Date.now() - composerGeneratingSince;
  const ready =
    composerSawBusy ? composerIdleTicks >= 1 : waited > 4000 && composerIdleTicks >= 2;
  if (ready) {
    composerSawBusy = false;
    composerIdleTicks = 0;
    composerBusyTicks = 0;
    setComposerState("idle", "dom-idle");
  }
}

// 看门狗：超过 2 分钟还停在 generating 且输入框可用，强制恢复，
// 避免状态机卡死后整局都不能发送。
window.setInterval(() => {
  if (!isGenerating()) return;
  if (Date.now() - composerGeneratingSince < 120000) return;
  const input = document.querySelector(
    '[data-testid="stage-decision-input"], [data-testid="game-composer-input"]',
  );
  if (input && !input.disabled) {
    setComposerState("idle", "watchdog");
    updateNotice("长时间没有检测到生成状态，已恢复可发送。");
  }
}, 5000);

// 面板侧发现"应用其实空闲"时，可以主动请求解除卡住的 generating。
document.addEventListener("wg:reset-generating", () => {
  if (isGenerating()) setComposerState("idle", "manual-reset");
});
window.setInterval(syncComposerFromDom, 1500);
window.setInterval(syncComposerFromServer, 1500);

// 页面一打开就订阅：文本模式没有舞台，也要有状态机。
try {
  const bootSession =
    new URL(location.href).searchParams.get("sid") ?? "";
  if (bootSession.startsWith("wugang-changye-")) {
    if (!sceneState.session) sceneState.session = bootSession;
    subscribeComposerState(bootSession);
  }
} catch {
  // 非会话页
}

// 文本模式点发送：[data-testid="game-composer"] 里的发送键（aria-label 发送/Send）。
document.addEventListener(
  "click",
  (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest(
      'button[aria-label="发送"], button[aria-label="Send"]',
    );
    if (!button) return;
    if (!button.closest('[data-testid="game-composer"]')) return;
    setComposerState("generating", "text-send");
  },
  true,
);
let toolbarResize;
let stageResize;
let field;
let fieldId;
let detailDialog;
let map;
let paper;
let ticket;
let comparison;
let dialogSequence = 0;
let activePlace;
let reading = false;
let renderedMapKey;
let pendingDestination;

function button(label, action) {
  const control = document.createElement("button");
  control.type = "button";
  control.textContent = label;
  control.addEventListener("click", action);
  return control;
}

function dialog(title) {
  const element = document.createElement("dialog");
  element.className = "wg-map-dialog";
  const header = document.createElement("header");
  const heading = document.createElement("h2");
  heading.textContent = title;
  heading.id = "wg-dialog-title-" + ++dialogSequence;
  element.setAttribute("aria-labelledby", heading.id);
  const close = button("关闭", () => element.close());
  header.append(heading, close);
  element.append(header);
  document.body.append(element);
  return element;
}

function updateNotice(message) {
  if (toolbar) toolbar.querySelector("output").textContent = message;
  syncToolbarMetrics();
}

/**
 * 让场景画面给工具栏让位：工具栏在窄屏会换行成三行（按钮/目标/提示），
 * 固定 inset 会压住画面顶部。这里把实测的 top + height 写成 CSS 变量，
 * 由 `.wg-field { top: ... }` 使用；提示收起/目标隐藏/窗口尺寸变化时都要重算。
 */
/**
 * 让任务卡/右栏跟着画框走：画面在宽屏上居中后，任务卡应贴在画框左上角，
 * 右栏尽量贴近画框右侧（空间不够时退化为贴右边距，参考稿也是叠加构图）。
 */
function syncStageComposition() {
  if (!stage) return;
  const frameEl = stage.querySelector(".wg-frame");
  if (!frameEl) return;
  const stageRect = stage.getBoundingClientRect();
  const panelWidth = storyPanel?.root ? storyPanel.root.offsetWidth || 368 : 0;
  const panelVisible = Boolean(storyPanel?.root && !storyPanel.root.hidden);
  // 应用自己的右侧栏（关掉沉浸模式时可能出现）：右栏必须让开它。
  const appRight = document.querySelector('[data-testid="right-panel"]');
  const appRightRect =
    appRight && getComputedStyle(appRight).display !== "none"
      ? appRight.getBoundingClientRect()
      : null;
  const fieldEl = frameEl.closest(".wg-field");
  if (fieldEl) {
    const fieldRect = fieldEl.getBoundingClientRect();
    const availW = Math.max(320, fieldEl.clientWidth);
    // 同时受「舞台内可用高度」和「视口剩余高度」约束：
    // 上方回顾卡展开后，舞台底边可能在视口之外，只按容器高度算会被裁掉。
    const viewportRoom = window.innerHeight - fieldRect.top - 44;
    const availH = Math.max(
      160,
      Math.min(fieldEl.clientHeight - 4, viewportRoom),
    );
    // 右栏显示时，画框改为左对齐，并在宽度上给它留出「面板 + 间距」，
    // 否则居中会让画框压到右栏下面。
    const panelLeftEdge = panelVisible
      ? (appRightRect ? appRightRect.left - 16 : window.innerWidth - 16) -
        panelWidth
      : window.innerWidth - 16;
    const rightRoom = panelVisible
      ? Math.max(320, panelLeftEdge - 24 - (fieldRect.left + 8))
      : availW;
    const width = Math.floor(
      Math.min(availW, rightRoom, availH * (1586 / 992)),
    );
    frameEl.style.width = width + "px";
    frameEl.style.justifySelf = panelVisible ? "start" : "";
  }
  const frameRect = frameEl.getBoundingClientRect();
  if (questCard && frameRect.width > 0) {
    const left = Math.max(14, frameRect.left - stageRect.left + 10);
    questCard.style.left = Math.round(left) + "px";
  }
  if (storyPanel?.root && frameRect.width > 0) {
    // 右栏固定到视口：上方卡片展开/页面滚动时不会跟着掉出屏幕。
    const toolsRect = toolbar?.getBoundingClientRect();
    const top = Math.max(12, Math.round((toolsRect?.bottom ?? 60) + 10));
    let right = Math.max(
      16,
      Math.round(window.innerWidth - (frameRect.right + 24 + panelWidth)),
    );
    if (appRightRect) {
      right = Math.max(
        right,
        Math.round(window.innerWidth - appRightRect.left + 16),
      );
    }
    storyPanel.root.style.top = top + "px";
    storyPanel.root.style.right = right + "px";
    storyPanel.root.style.bottom = "12px";
  }
  // 3D 探索按钮：居中在画框下方，而不是整个视口中央
  // （打开应用侧栏后视口中心会压到右栏）。
  if (exploreButton && !exploreButton.hidden && frameRect.width > 0) {
    exploreButton.style.left =
      Math.round((frameRect.left + frameRect.right) / 2) + "px";
  }
  // 键位条固定在视口左下；应用左侧栏可见时让到它右边，避免互相遮挡。
  const bar = field?.bar;
  if (bar) {
    const appLeft = document.querySelector('[data-testid="left-panel"]');
    const appLeftRect =
      appLeft && getComputedStyle(appLeft).display !== "none"
        ? appLeft.getBoundingClientRect()
        : null;
    bar.style.left = `${appLeftRect ? Math.round(appLeftRect.right + 12) : 14}px`;
  }
}

function syncToolbarMetrics() {
  if (!toolbar || !stage) return;
  stage.style.setProperty("--wg-tools-top", toolbar.offsetTop + "px");
  stage.style.setProperty("--wg-tools-height", toolbar.offsetHeight + "px");
  syncStageComposition();
}

// 没有舞台视图（开场遮罩 / 文本模式）时的界面设置入口。
let floatingSettings;
function ensureFloatingSettings() {
  if (floatingSettings) return;
  const control = document.createElement("button");
  control.type = "button";
  control.className = "wg-float-settings";
  control.textContent = "界面设置";
  control.title = "字号、画面填充、提示等（这些选项在舞台视图生效）";
  control.addEventListener("click", openSettings);
  document.body.append(control);
  floatingSettings = control;
}
function removeFloatingSettings() {
  floatingSettings?.remove();
  floatingSettings = undefined;
}

// 左上角「主线」任务卡：参考稿里的任务板。
// 数据来自 core-quest 的任务记录（map.js 本来就在轮询它）。
function updateObjective() {
  if (objectiveEl) {
    objectiveEl.hidden = true;
  }
  if (!questCard) return;
  questCard.hidden = !mapSettings.showObjective;
  if (!mapSettings.showObjective) return;
  const kicker = questCard.querySelector(".wg-quest-kicker");
  const list = questCard.querySelector(".wg-quest-list");
  if (kicker) {
    kicker.textContent =
      "主线" + (sceneState.questName ? " · " + sceneState.questName : "");
  }
  list.replaceChildren();
  const shown = sceneState.objectives.slice(0, 4);
  if (shown.length === 0) {
    list.append(el("li", "wg-quest-item", "等待剧情给出目标"));
  }
  for (const objective of shown) {
    const item = document.createElement("li");
    item.className =
      "wg-quest-item" + (objective.done ? " wg-quest-item--done" : "");
    const mark = document.createElement("span");
    mark.className = "wg-quest-mark";
    mark.textContent = objective.done ? "☑" : "☐";
    const text = document.createElement("span");
    text.className = "wg-quest-text";
    text.textContent = objective.text;
    item.append(mark, text);
    list.append(item);
  }
  syncToolbarMetrics();
}

/** 右侧「现场记录」面板：人物卡 + 叙述 + 决策 + 选项。 */
function updateStoryPanel() {
  if (!storyPanel) return;
  storyPanel.update({
    scene: sceneState.location,
    narrative: sceneState.narrative,
    speakers: sceneState.speakers,
    cast: sceneState.cast,
    guide: sceneState.guide,
    hints: sceneState.hints,
  });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Tab：显示/隐藏任务卡；Esc：没有打开对话框时打开界面设置。 */
function installStageKeys() {
  if (installStageKeys.done) return;
  installStageKeys.done = true;
  window.addEventListener("keydown", (event) => {
    const target = event.target;
    if (
      target &&
      (target.isContentEditable ||
        /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName ?? ""))
    ) {
      return;
    }
    const dialogOpen = [detailDialog, map, paper, ticket, comparison, settingsDialog]
      .some((panel) => panel?.open);
    if (event.key === "Tab" && !dialogOpen) {
      event.preventDefault();
      onSettingChange(() => {
        mapSettings.showObjective = !mapSettings.showObjective;
      });
      return;
    }
    if (event.key === "Escape" && !dialogOpen) {
      openSettings();
    }
  });
}

const howToPlay = [
  "在下方对话栏直接写你想做的事。例如「把旧船票递给沈曼」「问她票边的三角孔是什么意思」——用平常话说清楚要做什么、对谁做即可。",
  "点「临州地图」可以前往地点。锁着的地点显示为「？？？」，要先在对话里查到线索才能去。",
  "抵达一个地方不会自动推进剧情。到了之后要点场景里的热点，或者直接在对话栏里开始调查。",
  "左上角会显示「当前目标」。真的卡住时，系统会给出可以直接点的提示。",
];

function openHelp() {
  detailDialog?.close();
  detailDialog?.remove();
  detailDialog = dialog("怎么玩");
  const body = document.createElement("div");
  body.className = "wg-locations";
  const intro = document.createElement("p");
  intro.textContent = "《雾港·长夜》是对话驱动的调查游戏：你说什么，就发生什么。";
  const list = document.createElement("ul");
  list.style.cssText =
    "margin:0.5rem 0 0.2rem 1.1rem;padding:0;display:grid;gap:0.5rem;line-height:1.75;";
  for (const line of howToPlay) {
    const item = document.createElement("li");
    item.textContent = line;
    list.append(item);
  }
  body.append(intro, list);
  detailDialog.append(body);
  detailDialog.showModal();
}

/**
 * 地图层的可调项。全部存在浏览器本地（`wugang.map.settings.v1`）：
 * 默认值与改造前一致，玩家可以按自己的屏幕/习惯调整。
 */
let settingsDialog;

/**
 * 场景互动列表：把当前场景里所有可查看/交谈的位置列出来，不用走到跟前也能点。
 * 未解锁的目标显示为「？？？」并给出原因（与地图里的锁定提示同一套文案）。
 */
function openInteractions() {
  const points =
    typeof field?.listPoints === "function" ? field.listPoints() : [];
  detailDialog?.close();
  detailDialog?.remove();
  detailDialog = dialog("场景互动 · " + (sceneState.location || "当前场景"));
  const body = document.createElement("div");
  body.className = "wg-locations";

  if (!points.length) {
    const empty = document.createElement("p");
    empty.textContent =
      "这个场景没有登记可互动的目标；可以直接在下方对话栏里描述你想做什么。";
    body.append(empty);
  } else {
    const grid = document.createElement("div");
    grid.className = "wg-interactions";
    for (const point of points) {
      const item = document.createElement("button");
      item.type = "button";
      item.className =
        "wg-interaction" + (point.locked ? " wg-interaction--locked" : "");
      const reason = point.locked ? lockReasonOf(point.requires) : "";
      const name = document.createElement("span");
      name.className = "wg-scene-name";
      name.textContent = point.locked ? "？？？" : point.label || point.action;
      const state = document.createElement("span");
      state.className = "wg-scene-state";
      state.textContent = point.locked
        ? reason
        : point.action || (point.person ? "交谈" : "查看");
      item.append(name, state);
      item.disabled = point.locked;
      item.title = point.locked
        ? reason
        : point.action || point.label || "";
      item.addEventListener("click", () => {
        detailDialog.close();
        fieldAction(point.id);
      });
      grid.append(item);
    }
    body.append(grid);
  }

  const tip = document.createElement("p");
  tip.className = "wg-map-legend";
  tip.textContent =
    "方向键切换 · 回车确认；走进场景靠近目标按 E 也可以，列表里的入口用于不想走动时直接发起互动。";
  body.append(tip);
  detailDialog.append(body);
  detailDialog.addEventListener("keydown", (event) => {
    const items = [
      ...detailDialog.querySelectorAll(".wg-interaction:not([disabled])"),
    ];
    keyboardCycle(event, [items]);
  });
  detailDialog.showModal();
  detailDialog.querySelector(".wg-interaction:not([disabled])")?.focus();
}

function settingRow(label, hint, control) {
  const row = document.createElement("label");
  row.className = "wg-setting-row";
  const head = document.createElement("span");
  head.className = "wg-setting-head";
  const name = document.createElement("span");
  name.className = "wg-setting-label";
  name.textContent = label;
  head.append(name, control);
  row.append(head);
  if (hint) {
    const note = document.createElement("span");
    note.className = "wg-setting-hint";
    note.textContent = hint;
    row.append(note);
  }
  return row;
}

function onSettingChange(mutate, { remountField = false } = {}) {
  mutate();
  saveSettings();
  applySettings();
  if (remountField) {
    // 影响场景渲染的选项（画面填充/行走速度/热点高亮）需要重建一次场景视图。
    field?.destroy();
    field = undefined;
    fieldId = undefined;
  }
  paintStage();
}

function openSettings() {
  if (settingsDialog) settingsDialog.remove();
  settingsDialog = dialog("地图与操作设置");
  const body = document.createElement("div");
  body.className = "wg-settings";

  const range = (key, min, max, step, suffix = "%") => {
    const control = document.createElement("input");
    control.type = "range";
    control.min = String(min);
    control.max = String(max);
    control.step = String(step);
    control.value = String(mapSettings[key]);
    const readout = document.createElement("output");
    readout.className = "wg-setting-value";
    readout.textContent = `${mapSettings[key]}${suffix}`;
    control.addEventListener("input", () => {
      readout.textContent = `${control.value}${suffix}`;
      onSettingChange(() => {
        mapSettings[key] = Number(control.value);
      }, { remountField: key === "walkSpeed" || key === "markerScale" || key === "showHotspots" });
    });
    const wrap = document.createElement("span");
    wrap.className = "wg-setting-range";
    wrap.append(control, readout);
    return wrap;
  };

  const checkbox = (key) => {
    const control = document.createElement("input");
    control.type = "checkbox";
    control.checked = Boolean(mapSettings[key]);
    control.addEventListener("change", () => {
      onSettingChange(() => {
        mapSettings[key] = control.checked;
      });
    });
    return control;
  };

  const fieldFill = document.createElement("select");
  for (const [value, label] of [
    ["contain", "按比例居中（默认）"],
    ["fill", "尽量填满可用区域"],
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    if (mapSettings.fieldFill === value) option.selected = true;
    fieldFill.append(option);
  }
  fieldFill.addEventListener("change", () => {
    onSettingChange(() => {
      mapSettings.fieldFill = fieldFill.value;
    }, { remountField: true });
  });

  const heading = document.createElement("p");
  heading.className = "wg-settings-note";
  heading.textContent = "设置只保存在这台设备的浏览器里，可以随时改回来。";

  const modeNote = document.createElement("p");
  modeNote.className = "wg-settings-note";
  modeNote.textContent =
    sceneState.mode === "explore"
      ? "本存档：探索模式（无剧情选项，只能自由输入）· 选定后不可修改"
      : sceneState.mode === "story"
        ? "本存档：剧情模式（保留选项 + 自由输入）· 选定后不可修改"
        : "本存档尚未选择模式。";
  body.append(
    heading,
    modeNote,
    settingRow("界面字号", "工具栏与对话框整体缩放", range("uiScale", 80, 140, 5)),
    settingRow("互动点标签", "场景里人物/地点的名字大小", range("markerScale", 80, 150, 5)),
    settingRow("行走速度", "点击地面或方向键移动的快慢", range("walkSpeed", 60, 160, 10)),
    settingRow("显示当前目标", "舞台左上角的黄色目标条", checkbox("showObjective")),
    settingRow("显示操作提示", "首次进入时的那句提示", checkbox("showTips")),
    settingRow("提示自动收起", "做过一次行动后隐藏提示", checkbox("autoHideTips")),
    settingRow(
      "显示剧情选项",
      "右栏每轮给出的提示选项；关掉后只保留输入框",
      checkbox("showChoices"),
    ),
    settingRow(
      "显示键位提示",
      "舞台左下角的 WASD / E / Tab / Esc 提示条",
      checkbox("showKeys"),
    ),
    settingRow("场景画面填充", "画面偏小或留白太多时可以切换", fieldFill),
    settingRow("高亮可互动点", "靠近时用更亮的标记提示", checkbox("showHotspots")),
    settingRow(
      "沉浸模式",
      "舞台视图下隐藏两侧信息栏，单屏构图更接近参考稿",
      checkbox("immersive"),
    ),
  );

  const actions = document.createElement("div");
  actions.className = "wg-locations";
  const reset = button("恢复默认", () => {
    mapSettings = { ...DEFAULT_SETTINGS };
    saveSettings();
    applySettings();
    field?.destroy();
    field = undefined;
    fieldId = undefined;
    settingsDialog?.close();
    paintStage();
    updateNotice("已恢复默认设置。");
  });
  const recoveryNote = document.createElement("p");
  recoveryNote.className = "wg-map-legend";
  recoveryNote.textContent =
    "故障恢复：如果某一步「做了却没被记录」，可以手动核对任务目标。";
  const recovery = button("任务卡住？手动核对目标", () => {
    settingsDialog?.close();
    openRecovery();
  });
  actions.append(reset, recovery);
  body.append(actions, recoveryNote);

  settingsDialog.append(body);
  settingsDialog.showModal();
}


/** 本回合结束后解除等待（直发路径没有输入框可观察，只能靠 SSE 事件）。 */
function settlePending(message) {

  if (storyPanel?.isPending()) storyPanel.clearPending();
  if (message) updateNotice(message);
  refresh();
}

/** 直接走应用同一条行动接口（不依赖舞台 DOM 是否挂载）。 */
async function postActionDirect(sessionId, text) {
  try {
    const response = await fetch("/api/actions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...capturedAuthHeaders,
      },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        type: "send_message",
        sessionId,
        payload: { content: text },
      }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const message = body?.error?.message ?? body?.error ?? response.status;
      updateNotice("发送失败：" + message);
      if (storyPanel?.isPending()) storyPanel.clearPending();
      return false;
    }
    // 响应是 SSE 流：顺带解析回合事件，失败/完成时解除等待并提示。
    void (async () => {
      try {
        const reader = response.body?.getReader();
        if (!reader) return;
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index = buffer.indexOf("\n\n");
          while (index >= 0) {
            const chunk = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            index = buffer.indexOf("\n\n");
            const data = chunk
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
              .join("\n");
            if (!data) continue;
            let envelope = null;
            try {
              envelope = JSON.parse(data);
            } catch {
              continue;
            }
            const type = String(envelope?.type ?? envelope?.event ?? "");

            const payload = envelope?.payload ?? envelope;
            if (type === "execution.completed") {
              settlePending("回应已完成，可以继续行动。");
            } else if (/failed|error/i.test(type)) {
              const detail =
                payload?.message ??
                payload?.error?.message ??
                payload?.error ??
                "未知错误";
              settlePending("本回合失败：" + String(detail));
            }
          }
        }
      } catch {
        // 流中断不影响行动本身
      }
    })();
    return true;
  } catch (error) {
    updateNotice("发送失败：" + (error?.message ?? "网络错误"));
    return false;
  }
}
async function submitAction(text) {
  setComposerState("generating", "stage-send");
  // 已经捕获到应用鉴权头时，直接走 /api/actions：不依赖应用输入框/发送键，
  // 避免舞台侧 DOM 被卸载或结构变化导致"点了发送但没请求"。
  if (Object.keys(capturedAuthHeaders).length > 0) {
    const sessionId = sceneState.session;
    composerSendAt = Date.now();
    const sent = await postActionDirect(sessionId, text);
    if (!sent) setComposerState("idle", "send-failed");
    return sent;
  }
  const findInput = () =>
    document.querySelector('[data-testid="stage-decision-input"]');
  const sessionId = sceneState.session;
  // 回合收尾时应用会短暂卸载输入框；等一小会儿，等不到就直接走 API，
  // 不再让玩家看到"对话栏还没就绪"这种死路提示。
  let input = findInput();
  const readyDeadline = Date.now() + 6000;
  while (
    (!input || input.disabled || input.readOnly || !input.isConnected) &&
    Date.now() < readyDeadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    input = findInput();
  }
  if (!input || input.disabled || input.readOnly) {
    if (!hasAuthHeaders) {
      updateNotice("应用发送栏还没就绪，请稍等再点一次；若一直不行，切到文本模式发一轮再切回来。");
      setComposerState("idle", "no-input");
      return false;
    }
    updateNotice("应用对话栏未出现，改为直接提交行动…");
    const sent = await postActionDirect(sessionId, text);
    if (!sent) setComposerState("idle", "send-failed");
    return sent;
  }

  // 写值：优先模拟真实输入（React 受控组件能收到 beforeinput/input），
  // 失败再退回原生 setter + input 事件。
  const forceSet = (target) => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    ).set;
    setter.call(target, text);
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const write = (target) => {
    try {
      target.focus();
      target.select?.();
      if (document.execCommand("insertText", false, text)) {
        if (target.value === text) return;
      }
    } catch {
      // 忽略，走兜底
    }
    forceSet(target);
  };
  write(input);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  await new Promise((resolve) => requestAnimationFrame(resolve));
  let liveInput = findInput() ?? input;
  if (liveInput.value.trim() !== text.trim()) {
    forceSet(liveInput);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  // 应用自带的发送键被我们的沉浸样式隐藏了（display:none），但点击仍然有效，
  // 而且它才会带上 X-Provider-Keys 等鉴权头。所以"隐藏但可用"也要点。
  const usable = (button) =>
    button instanceof HTMLButtonElement && !button.disabled;
  const pickSend = () => {
    const candidates = [];
    if (liveInput.nextElementSibling instanceof HTMLButtonElement) {
      candidates.push(liveInput.nextElementSibling);
    }
    if (liveInput.previousElementSibling instanceof HTMLButtonElement) {
      candidates.push(liveInput.previousElementSibling);
    }
    const form = liveInput.closest("form");
    if (form) candidates.push(...form.querySelectorAll("button"));
    const parent = liveInput.parentElement;
    if (parent) candidates.push(...parent.querySelectorAll("button"));
    const scoreOf = (button) => {
      if (!usable(button)) return -1;
      let score = 0;
      if (button === liveInput.nextElementSibling) score += 6;
      if (button === liveInput.previousElementSibling) score += 3;
      const label = `${button.textContent} ${button.getAttribute("aria-label") ?? ""}`;
      if (/发送|提交|send|submit/i.test(label)) score += 3;
      if (button.type === "submit") score += 2;
      if (button.parentElement === liveInput.parentElement) score += 2;
      // 可见的优先，但隐藏的（被我们 CSS 藏起来的应用发送键）仍可点。
      if (button.offsetParent === null && button.getClientRects().length === 0) {
        score -= 1;
      }
      return score;
    };
    return candidates
      .filter((button) => scoreOf(button) > 0)
      .sort((a, b) => scoreOf(b) - scoreOf(a))[0];
  };

  let send = null;
  const sendDeadline = Date.now() + 1500;
  while (Date.now() < sendDeadline) {
    liveInput = findInput() ?? liveInput;
    send = pickSend();
    if (send) break;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  if (!send) {
    if (!hasAuthHeaders) {
      updateNotice("应用发送键暂时不可用，请稍等再点一次发送。");
      setComposerState("idle", "no-send");
      return false;
    }
    updateNotice("应用发送键不可用，改为直接提交行动…");
    return postActionDirect(sessionId, text);
  }
  send.click();

  await new Promise((resolve) => setTimeout(resolve, 320));
  const after = findInput();
  const handled =
    !after || after.disabled || after.value.trim() !== text.trim();
  if (!handled) {
    const target = after ?? liveInput;
    target.focus();
    for (const type of ["keydown", "keypress", "keyup"]) {
      target.dispatchEvent(
        new KeyboardEvent(type, {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
        }),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 320));
    const settled = findInput();
    const okAgain =
      !settled || settled.disabled || settled.value.trim() !== text.trim();
    if (!okAgain) {
      updateNotice("这条行动没发出去，请稍后再试。");
      return false;
    }
  }
  return true;
}
function sceneAction(scene) {
  // P0：不再把"是否抵达"交给叙事模型裁量。
  // 旧文案是「…请交代我是否抵达，只有真正到达时才切换当前场景。」——既把
  // 决定权让了出去，又因为含"是否"被意图系统判成问句。现在只声明出发意图，
  // 抵达由服务端 sceneGate 与 resolver 决定，是问句以外的纯行动陈述。
  return "我现在动身前往" + scene.name + "。";
}

function paintMap() {
  if (!map?.open) return;
  const current = matchLocation(sceneState.location);
  const places = availablePlaces(sceneState.completed, sceneState.location);
  if (!activePlace || !places.some((place) => place.id === activePlace.id)) {
    activePlace =
      places.find((place) => place.scenes.includes(current)) ?? places[0];
  }
  const renderKey = [
    sceneState.session,
    sceneState.location,
    activePlace.id,
    ...sceneState.completed,
  ].join("|");
  if (renderKey === renderedMapKey) return;
  renderedMapKey = renderKey;
  const city = map.querySelector(".wg-city");
  const locations = map.querySelector(".wg-locations");
  city.querySelectorAll("button").forEach((control) => control.remove());
  for (const place of places) {
    // 一个地点下只要还有可达场景，就算"可前往"；全锁 = 尚未发现。
    const reachable = place.scenes.some((scene) =>
      sceneUnlocked(scene, sceneState.completed),
    );
    const isCurrent = place.scenes.includes(current);
    const control = button(place.name, () => {
      activePlace = place;
      paintMap();
      map.querySelector("[aria-pressed=true]")?.focus();
    });
    control.className =
      "wg-pin" +
      (place === activePlace ? " wg-pin--active" : "") +
      (isCurrent ? " wg-pin--current" : "") +
      (reachable ? "" : " wg-pin--locked");
    control.style.left = place.x + "%";
    control.style.top = place.y + "%";
    control.setAttribute("aria-pressed", String(place === activePlace));
    control.title = isCurrent
      ? `当前位置：${place.name}`
      : reachable
        ? `查看 ${place.name} 可以去的场景`
        : `${place.name}：还没找到能去的由头`;
    if (isCurrent) control.setAttribute("aria-current", "location");
    city.append(control);
  }
  const heading = document.createElement("h3");
  heading.textContent = activePlace.name;
  locations.replaceChildren(heading);
  for (const scene of activePlace.scenes) {
    const here = current?.id === scene.id;
    const permitted = sceneUnlocked(scene, sceneState.completed);
    const control = document.createElement("button");
    control.type = "button";
    control.className = "wg-scene" + (here ? " wg-scene--current" : "");
    const sceneName = document.createElement("span");
    sceneName.className = "wg-scene-name";
    // P0：未解锁的地点不显示真名——旧文案等于把目标直接告诉玩家。
    sceneName.textContent = permitted ? scene.name : "？？？";
    const sceneState_ = document.createElement("span");
    sceneState_.className = "wg-scene-state";
    sceneState_.textContent = here
      ? "当前位置"
      : permitted
        ? "前往"
        : lockReasonOf(scene.requires);
    control.append(sceneName, sceneState_);
    control.title = here
      ? "你已经在这里"
      : permitted
        ? `前往${scene.name}`
        : `${scene.name}：${lockReasonOf(scene.requires)}`;
    control.addEventListener("click", async () => {
      if (control.disabled) return;
      control.disabled = true;
      if (await submitAction(sceneAction(scene))) {
        pendingDestination = scene.id;
        updateNotice("已前往" + scene.name + "，等待确认抵达。");
      }
      map.close();
    });
    control.disabled = here || !permitted;
    locations.append(control);
  }
  const legend = document.createElement("p");
  legend.className = "wg-map-legend";
  legend.textContent =
    "亮色＝可前往 · 暗色＝尚未发现 · 金框＝当前位置；点地点查看它下面的场景。方向键切换 · 回车确认。";
  const position = document.createElement("output");
  position.textContent =
    "当前位置 · " + (sceneState.location || "等待剧情确认");
  locations.append(legend, position);
}

/** 把「缺哪个目标」翻译成玩家能看懂的一句话。 */
function lockReasonOf(requires) {
  if (!requires) return "";
  const objective = sceneState.objectives.find((item) => item.id === requires);
  return objective?.text ? "需先：" + objective.text : "尚未发现线索";
}

/**
 * 键盘导航：方向键在两个按钮组之间移动焦点，回车由原生 button 激活。
 * 左/右切地图节点，上/下切当前节点下的场景；没有场景可选时退化为循环。
 */
function keyboardCycle(event, groups) {
  const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
  const vertical = event.key === "ArrowUp" || event.key === "ArrowDown";
  if (!horizontal && !vertical && event.key !== "Home" && event.key !== "End") {
    return false;
  }
  // 左右在给定组内横向切换，上下在第二组内切换；组为空时退化为第一组。
  const primary = Array.isArray(groups?.[0]) ? groups[0] : [];
  const secondary = Array.isArray(groups?.[1]) ? groups[1] : [];
  const group = horizontal
    ? primary.length > 0
      ? primary
      : secondary
    : secondary.length > 0
      ? secondary
      : primary;
  if (group.length === 0) return false;
  const active = document.activeElement;
  const index = group.indexOf(active);
  const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
  const next =
    event.key === "Home"
      ? group[0]
      : event.key === "End"
        ? group[group.length - 1]
        : index < 0
          ? group[0]
          : group[(index + (forward ? 1 : -1) + group.length) % group.length];
  event.preventDefault();
  next?.focus();
  return true;
}

function openMap() {
  if (!map) {
    map = dialog("临州地图");
    const city = document.createElement("div");
    city.className = "wg-city";
    const image = document.createElement("img");
    image.src = artUrl("linzhou-schematic.svg");
    image.alt = "临州沿江街巷示意";
    city.append(image);
    const locations = document.createElement("div");
    locations.className = "wg-locations";
    map.append(city, locations);
    map.addEventListener("keydown", (event) => {
      const pins = [...map.querySelectorAll(".wg-pin")];
      const scenes = [...map.querySelectorAll(".wg-scene:not([disabled])")];
      keyboardCycle(event, [pins, scenes]);
    });
  }
  renderedMapKey = undefined;
  map.showModal();
  paintMap();
  map.querySelector("[aria-pressed=true]")?.focus();
}

function describeField(title, copy, actions = []) {
  detailDialog?.close();
  detailDialog?.remove();
  detailDialog = dialog(title);
  const body = document.createElement("div");
  body.className = "wg-locations";
  const paragraph = document.createElement("p");
  paragraph.textContent = copy;
  body.append(paragraph, ...actions);
  detailDialog.append(body);
  detailDialog.showModal();
}

function focusDialogue() {
  detailDialog.close();
  const input = stage?.querySelector(id("stage-decision-input"));
  if (input && !input.disabled) input.focus();
  else updateNotice("点一下右侧对白继续，再输入你想问的话。");
}

function chooseFieldAction(label, text) {
  return button(label, async () => {
    detailDialog.close();
    await submitAction(text);
  });
}

const sceneDetails = {
  "editor-desk": [
    "编辑桌",
    "周砚生留给临州晚报的短笺抄件，可以在这里再核对一遍。",
  ],
  "press-room": [
    "排字间",
    "铅字装在分格木匣里，值夜编辑还在等可以发排的新闻。",
  ],
  bandstand: ["乐池", "乐队的谱架还立在台上，台侧帘子通往后台。"],
  "river-view": [
    "栈桥",
    "栈桥往江里伸出去。想确认周砚生往哪边走，可以去问目击者阿鬼。",
  ],
  "police-log": [
    "报失登记",
    "顾行舟接过西埠的报失材料。可以向他核对登记时间，再对照手里的单据。",
  ],
  skiff: [
    "旧船",
    "木船靠在工棚里。这里离西埠有一段距离，先留意阿鬼提过的方向。",
  ],
};

function fieldAction(action) {
  if (Object.hasOwn(sceneDetails, action)) {
    describeField(...sceneDetails[action]);
    return;
  }
  switch (action) {
    case "shen":
      describeField("沈曼", "她转过身，看向你手里的票根。", [
        button("查看旧船票", () => {
          detailDialog.close();
          openTicket();
        }),
        button("自由交谈", focusDialogue),
      ]);
      break;
    case "mirror":
      describeField("化妆台", "台灯照在镜前，侧门的冷风吹得幕布微微晃动。");
      break;
    case "inspector": {
      const actions = [
        button("自由交谈", focusDialogue),
        chooseFieldAction(
          "询问西埠报失登记",
          "我向顾行舟出示周砚生的短笺抄件，请他核对西埠的报失登记时间。",
        ),
      ];
      if (
        sceneState.completed.has("obtain-warehouse-slip") &&
        sceneState.completed.has("obtain-shipping-ledger")
      ) {
        actions.push(
          button("核对两份船运记录", () => {
            detailDialog.close();
            openComparison();
          }),
        );
      }
      describeField("顾行舟", "探长在案边合上登记簿，等你开口。", actions);
      break;
    }
    case "boatman":
      describeField("阿鬼", "阿鬼站在渡口，压低了声音。", [
        button("自由交谈", focusDialogue),
        chooseFieldAction(
          "询问周砚生的去向",
          "我在西埠渡口问阿鬼，他最后一次见到周砚生是什么时候、往哪个方向走。",
        ),
      ]);
      break;
    case "clerk":
      describeField(
        "周砚生",
        "你已经找到周砚生。接下来可以向他核实船运记录，或商量怎样离开这里。",
        [
          button("自由交谈", focusDialogue),
          chooseFieldAction(
            "商量护送安排",
            "我询问周砚生怎样才能平安离开修船棚，并和他商量具体的护送安排。",
          ),
        ],
      );
      break;
    case "clerk-search":
      if (!sceneState.completed.has("find-missing-clerk")) {
        describeField(
          "修船台",
          "工具靠在工作台边。你还需要能指向这里的目击线索。",
        );
        break;
      }
      describeField("修船台", "沿阿鬼指过的方向，可以在棚内继续找人。", [
        chooseFieldAction(
          "沿证词找周砚生",
          "我按照阿鬼的目击证词，在江边修船棚里寻找周砚生，确认是否找到他。",
        ),
      ]);
      break;
    case "backstage-door":
      describeField("后台通道", "这条通道通往百乐门后台。", [
        chooseFieldAction("前往百乐门后台", "我沿后台通道进入百乐门后台。"),
      ]);
      break;
    case "exit":
      openMap();
      break;
    case "ledger":
      openPaper();
      break;
    case "crates":
      describeField(
        "码头货箱",
        "货箱堆在仓门一侧。箱体和底单需要分别查验，不能仅凭外观看出装了什么。",
      );
      break;
    case "door":
      describeField(
        "三号仓仓门",
        "门扇半开。门边暖灯下摆着一张登记桌，底单就在那里。",
      );
      break;
  }
}

function openComparison() {
  if (comparison) comparison.remove();
  comparison = dialog("核对船运记录");
  const documents = document.createElement("div");
  documents.className = "wg-comparison";
  const pairs = [
    ["日期", "同一夜", "同一夜"],
    ["仓位", "西埠三号仓", "西埠三号仓"],
    ["货物", "救济物资", "空箱"],
  ];
  const notice = document.createElement("output");
  const confirm = button("提交给顾行舟核对", async () => {
    confirm.disabled = true;
    if (
      await submitAction(
        "我把原船运簿与三号仓的装船底单并排核对，发现同一批货的货物栏分别记了救济物资和空箱。我带着两份材料找顾行舟，请他核对货物记录。",
      )
    ) {
      updateNotice("已把比对结果交给剧情处理。");
    }
    comparison.close();
  });
  confirm.disabled = true;
  for (const [label, ledger, slip] of pairs) {
    const field = button(label, () => {
      notice.textContent =
        label === "货物"
          ? "货物栏对不上。记下这处矛盾。"
          : "两份记录在这一栏写法一致。";
      confirm.disabled = label !== "货物";
    });
    const a = document.createElement("span");
    const b = document.createElement("span");
    a.textContent = ledger;
    b.textContent = slip;
    documents.append(field, a, b);
  }
  const titles = document.createElement("p");
  titles.className = "wg-compare-labels";
  titles.textContent = "按列查看：项目 · 船运簿 · 装船底单";
  comparison.append(titles, documents, notice, confirm);
  comparison.showModal();
}

function openPaper() {
  if (!paper) {
    paper = dialog("三号仓 · 登记桌");
    const documentView = document.createElement("div");
    documentView.className = "wg-paper";
    const title = document.createElement("h3");
    title.textContent = "装船底单";
    const clue = document.createElement("p");
    clue.textContent = "登记桌留有装船底单。可以收下副本，之后再与船运簿核对。";
    const take = button("尝试收取副本", async () => {
      take.disabled = true;
      if (
        await submitAction(
          "我查看三号仓登记桌上的装船底单，收好可以带走核对的副本。",
        )
      ) {
        updateNotice("已提交取证行动，等待任务日志确认。");
      }
      take.disabled = false;
      paper.close();
    });
    take.dataset.takeSlip = "";
    const compare = button("与船运簿并排核对", () => {
      paper.close();
      openComparison();
    });
    compare.dataset.compareSlip = "";
    documentView.append(title, clue, take, compare);
    paper.append(documentView);
  }
  const hasSlip = sceneState.completed.has("obtain-warehouse-slip");
  paper.querySelector("[data-take-slip]").hidden = hasSlip;
  paper.querySelector("[data-compare-slip]").hidden =
    !hasSlip || !sceneState.completed.has("obtain-shipping-ledger");
  paper.showModal();
}

function openTicket() {
  if (!ticket) {
    ticket = dialog("周砚生寄来的旧船票");
    const slip = document.createElement("div");
    slip.className = "wg-paper wg-ticket";
    const title = document.createElement("h3");
    title.textContent = "临州渡轮 · 旧票根";
    const detail = document.createElement("p");
    detail.textContent = "点一下票边的剪孔，选出你想让沈曼看的记号。";
    const cuts = document.createElement("div");
    cuts.className = "wg-ticket-cuts";
    const round = button("圆孔", () => {
      detail.textContent = "这是常见的圆孔。票角还有一道不一样的剪痕。";
      show.disabled = true;
    });
    const triangle = button("三角孔", () => {
      detail.textContent = "你找到了不寻常的三角孔。可以指给沈曼看。";
      show.disabled = false;
    });
    const show = button("把船票给沈曼看", async () => {
      show.disabled = true;
      if (
        await submitAction(
          "我把周砚生寄来的旧船票交给沈曼，请她看一眼票边的小三角孔。",
        )
      ) {
        updateNotice("已出示旧船票，等待沈曼回应。");
      }
      show.disabled = false;
      ticket.close();
    });
    show.disabled = true;
    round.setAttribute("aria-label", "圆孔");
    triangle.setAttribute("aria-label", "三角孔");
    cuts.append(round, triangle);
    slip.append(title, detail, cuts, show);
    ticket.append(slip);
  }
  ticket.showModal();
}

function paintStage() {
  if (!stage || !toolbar) return;
  const current = matchLocation(sceneState.location);
  if (current?.id !== fieldId) {
    for (const panel of [detailDialog, paper, ticket, comparison]) {
      if (panel?.open) panel.close();
    }
    field?.destroy();
    fieldId = current?.id;
    // 通过视图契约挂载场景：描述符声明什么 kind，就用哪个渲染器。
    // 未声明的场景走默认 field2d；未知 kind 降级到 placeholder，不白屏。
    const descriptor = current ? sceneDescriptorOf(fieldScenes, current.id) : null;
    const factory = current ? selectSceneView(sceneViewKindFor(descriptor)) : null;
    field = factory
      ? factory({
          host: stage,
          sceneId: current.id,
          descriptor,
          assetUrl: current.art ? artUrl(current.art) : null,
          options: {
            name: current.name,
            onAction: fieldAction,
            onListInteractions: openInteractions,
            isComplete: (goal) => sceneState.completed.has(goal),
            actions: { openMap, focusDialogue },
            // 玩家可调项透传给场景视图（行走速度、标签大小、热点高亮、画面填充）。
            settings: { ...mapSettings },
          },
        })
      : null;
    if (field?.bar && field.bar.parentElement !== document.body) {
      document.body.append(field.bar);
    }
  }
  if (pendingDestination && current?.id === pendingDestination) {
    pendingDestination = undefined;
    updateNotice("已抵达" + current.name + "。");
  }
  updateObjective();
  paintMap();
}

async function readPlugin(session, path) {
  const response = await fetch(
    "/api/sessions/" + encodeURIComponent(session) + "/plugin-data/" + path,
    { cache: "no-store" },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("读取场景状态失败");
  return (await response.json()).value;
}

/**
 * 写入插件数据（目前只用于「任务卡住自救」）。
 * 注意：这是前端直接写会话状态，必须限定在 `core-quest/quests/missing-clerk` 上，
 * 并且只把 `done` 从 false 改成 true（不撤销已完成目标）。
 */
async function writeQuestState(session, quest) {
  const response = await fetch(
    "/api/sessions/" +
      encodeURIComponent(session) +
      "/plugin-data/core-quest/quests/missing-clerk",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: quest }),
    },
  );
  if (!response.ok) throw new Error("写入任务状态失败（" + response.status + "）");
  return (await response.json()).value;
}

/** 故障恢复：把因模型措辞卡住的目标手动标记完成。 */
async function openRecovery() {
  if (!sceneState.session) return;
  let quest = null;
  try {
    quest = await readPlugin(
      sceneState.session,
      "core-quest/quests/missing-clerk",
    );
  } catch {
    updateNotice("读取任务状态失败，请稍后再试。");
    return;
  }
  detailDialog?.close();
  detailDialog?.remove();
  detailDialog = dialog("任务卡住自救");
  const body = document.createElement("div");
  body.className = "wg-locations";

  const note = document.createElement("p");
  note.className = "wg-map-legend";
  note.textContent =
    "只在「明明做了却没被记录」时使用：确认目标确实已经完成，再手动标记。正常游玩不需要动这里。";
  body.append(note);

  if (!quest || !Array.isArray(quest.objectives) || !quest.objectives.length) {
    const empty = document.createElement("p");
    empty.textContent = "还没有读到任务目标。";
    body.append(empty);
  } else {
    const list = document.createElement("div");
    list.className = "wg-interactions";
    let lastTurn = 0;
    for (const objective of quest.objectives) {
      lastTurn = Math.max(lastTurn, Number(objective.completedTurn ?? 0));
    }
    for (const objective of quest.objectives) {
      const item = document.createElement("button");
      item.type = "button";
      item.className =
        "wg-interaction" + (objective.done ? " wg-interaction--locked" : "");
      const name = document.createElement("span");
      name.className = "wg-scene-name";
      name.textContent = objective.text ?? objective.id;
      const state = document.createElement("span");
      state.className = "wg-scene-state";
      state.textContent = objective.done ? "已完成" : "未完成 · 点一次标记";
      item.append(name, state);
      if (!objective.done) {
        item.addEventListener("click", async () => {
          if (item.dataset.confirm !== "1") {
            item.dataset.confirm = "1";
            state.textContent = "再点一次确认标记为完成";
            return;
          }
          item.disabled = true;
          const next = {
            ...quest,
            objectives: quest.objectives.map((entry) =>
              entry.id === objective.id
                ? {
                    ...entry,
                    done: true,
                    completedTurn: Math.max(1, lastTurn + 1),
                  }
                : entry,
            ),
            updatedAt: new Date().toISOString(),
          };
          try {
            await writeQuestState(sceneState.session, next);
            detailDialog?.close();
            await refresh();
            updateNotice("已把「" + (objective.text ?? objective.id) + "」标记为完成。");
          } catch (error) {
            state.textContent = "写入失败，可以重试";
            item.disabled = false;
            item.dataset.confirm = "";
          }
        });
      } else {
        item.disabled = true;
      }
      list.append(item);
    }
    body.append(list);
  }

  detailDialog.append(body);
  detailDialog.showModal();
}

/** 每存档的游玩模式：GET 返回 {mode: "explore"|"story"|null}。 */
async function readMapMode(session) {
  const response = await fetch(
    "/api/sessions/" + encodeURIComponent(session) + "/map-mode",
    { cache: "no-store" },
  );
  if (!response.ok) return null;
  return response.json();
}

/** 选择模式；服务端只允许第一次写入，已选过会返回 409 与当前模式。 */
async function chooseMapMode(session, mode) {
  const response = await fetch(
    "/api/sessions/" + encodeURIComponent(session) + "/map-mode",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    },
  );
  const body = await response.json().catch(() => null);
  if (!response.ok) return { error: body?.error?.message ?? body?.error ?? "选择失败", mode: body?.mode };
  return body;
}

function applyMapMode(mode) {
  if (mode !== "explore" && mode !== "story") return;
  sceneState.mode = mode;
  document.documentElement.classList.toggle("wg-mode-explore", mode === "explore");
  applySettings();
  updateNotice(
    mode === "explore"
      ? "本存档为探索模式：已关闭选项，可自由输入行动。"
      : "本存档为剧情模式：保留选项与输入框。",
  );
}

function openModeDialog() {
  if (modeDialog) return;
  const element = dialog("选择游玩模式");
  element.querySelector("header button")?.remove();
  element.addEventListener("cancel", (event) => event.preventDefault());
  const body = document.createElement("div");
  body.className = "wg-mode";
  const lead = document.createElement("p");
  lead.className = "wg-settings-note";
  lead.textContent =
    "每部存档只能选择一次，选定后不能修改；之后可以在设置里看到当前模式。";
  body.append(lead);

  const makeCard = (mode, title, desc, accent) => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "wg-mode-card";
    card.dataset.mode = mode;
    card.style.setProperty("--wg-mode-accent", accent);
    const name = document.createElement("strong");
    name.className = "wg-mode-name";
    name.textContent = title;
    const text = document.createElement("span");
    text.className = "wg-mode-desc";
    text.textContent = desc;
    card.append(name, text);
    card.addEventListener("click", async () => {
      card.disabled = true;
      const result = await chooseMapMode(sceneState.session, mode).catch(() => null);
      if (result?.mode) {
        applyMapMode(result.mode);
        element.close();
        element.remove();
        modeDialog = undefined;
        modeResolved = true;
        return;
      }
      // 409：已被选过（例如另一个标签页选过），读回当前模式并应用。
      const info = await readMapMode(sceneState.session).catch(() => null);
      if (info?.mode) {
        applyMapMode(info.mode);
        element.close();
        element.remove();
        modeDialog = undefined;
        modeResolved = true;
        return;
      }
      card.disabled = false;
      updateNotice("模式选择没保存成功，请检查服务后重试。");
    });
    return card;
  };

  body.append(
    makeCard(
      "explore",
      "探索模式",
      "关闭剧情选项，只保留输入框。自由描述你的行动，适合自己摸索、试玩法。",
      "#c8a25a",
    ),
    makeCard(
      "story",
      "剧情模式",
      "保留每轮的剧情选项，同时也可以用输入框自由发挥。适合作者预设的体验路线。",
      "#8fb7a0",
    ),
  );
  element.append(body);
  element.showModal();
  modeDialog = element;
}

/** 3D 探索启动桥：状态（含是否有可用片段、是否运行中、退出结果）。 */
async function readExploreStatus(session) {
  const response = await fetch(
    "/api/sessions/" + encodeURIComponent(session) + "/explore3d/status",
    { cache: "no-store" },
  );
  if (!response.ok) return null;
  return response.json();
}

/** 拉起配置里的 3D 程序（只由本地服务执行，网页不传路径）。 */
async function launchExplore(session) {
  const response = await fetch(
    "/api/sessions/" + encodeURIComponent(session) + "/explore3d/launch",
    { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
  );
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.launched) {
    updateNotice("3D 探索启动失败：" + (body?.reason ?? response.status));
    return false;
  }
  return true;
}

/** 3D 退出后按 evidenceId 映射，把对应任务目标标记完成（与自救同一条写路径）。 */
async function applyExploreResult(status) {
  if (!status?.objectiveId || !status.result?.completed || status.running) return;
  const objectiveId = status.objectiveId;
  if (exploreApplied.has(objectiveId)) return;
  const objective = sceneState.objectives.find((item) => item.id === objectiveId);
  if (!objective || objective.done) {
    exploreApplied.add(objectiveId);
    return;
  }
  try {
    const quest = await readPlugin(
      sceneState.session,
      "core-quest/quests/missing-clerk",
    );
    if (!quest || !Array.isArray(quest.objectives)) return;
    const lastTurn = quest.objectives.reduce(
      (max, item) => Math.max(max, Number(item.completedTurn ?? 0)),
      0,
    );
    const next = {
      ...quest,
      objectives: quest.objectives.map((item) =>
        item.id === objectiveId
          ? { ...item, done: true, completedTurn: Math.max(1, lastTurn + 1) }
          : item,
      ),
      updatedAt: new Date().toISOString(),
    };
    await writeQuestState(sceneState.session, next);
    exploreApplied.add(objectiveId);
    updateNotice("3D 探索完成：" + (objective.text ?? objectiveId) + "（已记录）");
    await refresh();
  } catch {
    /* 写入失败时保持按钮，下一轮轮询会重试 */
  }
}

/** 显示/更新「进入 3D 探索」按钮（没有可用片段时隐藏）。 */
function updateExploreButton() {
  const status = sceneState.explore;
  const available = Boolean(status?.enabled && status.available && stage);
  if (!available) {
    exploreButton?.remove();
    exploreButton = undefined;
    return;
  }
  if (!exploreButton) {
    exploreButton = document.createElement("button");
    exploreButton.type = "button";
    exploreButton.className = "wg-explore-btn";
    exploreButton.addEventListener("click", async () => {
      if (exploreButton?.disabled) return;
      exploreButton.disabled = true;
      exploreButton.textContent = "正在启动 3D 场景…";
      if (await launchExplore(sceneState.session)) {
        updateNotice("3D 场景已启动，关闭游戏窗口后自动返回。");
      }
      await refresh();
    });
    document.body.append(exploreButton);
  }
  exploreButton.hidden = false;
  if (status.running) {
    exploreButton.disabled = true;
    exploreButton.textContent = "3D 探索进行中…（关闭游戏窗口后自动返回）";
  } else {
    exploreButton.disabled = false;
    exploreButton.textContent = status.segment?.label ?? "进入 3D 探索";
  }
}

/** 读取一个命名空间（返回 `{key: value}` 的对象）。 */
async function readPluginNamespace(session, path) {
  const response = await fetch(
    "/api/sessions/" + encodeURIComponent(session) + "/plugin-data/" + path,
    { cache: "no-store" },
  );
  if (response.status === 404) return {};
  if (!response.ok) throw new Error("读取插件数据失败");
  const items = (await response.json())?.items ?? [];
  return Object.fromEntries(items.map((item) => [item.key, item.value]));
}

/** 最近一条助手正文（叙述）。失败时返回空串，不阻塞其他数据。 */
async function readNarrative(session) {
  try {
    const response = await fetch(
      "/api/sessions/" + encodeURIComponent(session) + "/messages",
      { cache: "no-store" },
    );
    if (!response.ok) return "";
    const items = (await response.json())?.items ?? [];
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const content = items[index]?.content;
      if (
        items[index]?.role === "assistant" &&
        typeof content === "string" &&
        content.trim()
      ) {
        return content;
      }
    }
    return "";
  } catch {
    return "";
  }
}

async function refresh() {
  mount();
  if (reading || !sceneState.session || !stage || document.hidden) return;
  reading = true;
  const session = sceneState.session;
  try {
    const [state, quest, narrative, guide, cast, dialogue] = await Promise.all([
      readPlugin(session, "scene-stage/stage/current"),
      readPlugin(session, "core-quest/quests/missing-clerk"),
      readNarrative(session),
      readPluginNamespace(session, "guide/message"),
      readPlugin(session, "scene-stage/active-cast/current"),
      readPlugin(session, "scene-stage/dialogue/current"),
    ]);
    if (sceneState.session !== session) return;
    sceneState.location = typeof state?.name === "string" ? state.name : "";
    sceneState.questName = typeof quest?.name === "string" ? quest.name : "";
    sceneState.objectives = Array.isArray(quest?.objectives)
      ? quest.objectives
          .filter((item) => item && typeof item.text === "string")
          .map((item) => ({ id: item.id, text: item.text, done: item.done === true }))
      : [];
    sceneState.completed = new Set(
      sceneState.objectives.filter((item) => item.done).map((item) => item.id),
    );
    sceneState.narrative = narrative;
    sceneState.guide = guide && Object.keys(guide).length ? guide : null;
    sceneState.cast = Array.isArray(cast?.speakers) ? cast.speakers : [];
    sceneState.speakers = Array.isArray(dialogue?.paragraphSpeakers)
      ? dialogue.paragraphSpeakers
      : [];
    sceneState.explore = await readExploreStatus(session).catch(() => null);
    const guidance = await fetch(
      "/api/sessions/" + encodeURIComponent(session) + "/investigation-guidance",
      { cache: "no-store" },
    )
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null);
    sceneState.hints = Array.isArray(guidance?.choices) ? guidance.choices : [];
    if (!modeResolved) {
      const info = await readMapMode(session).catch(() => null);
      if (info?.mode) applyMapMode(info.mode);
      else openModeDialog();
      modeResolved = true;
    }

    if (storyPanel?.isPending()) {
      const appInput = document.querySelector(
        '[data-testid="stage-decision-input"]',
      );
      if (appInput?.disabled) pendingSawBusy = true;
      const waited = Date.now() - storyPanel.pendingSince();
      // 应用什么时候算"生成结束"：它自己的输入框重新可用。
      // 看到过一次禁用（确实开始执行）后恢复，立刻解除等待；
      // 没观察到禁用但等了 8 秒以上也按空闲处理。
      if (appInput && !appInput.disabled && (pendingSawBusy || waited > 8000)) {
        pendingSawBusy = false;
        storyPanel.clearPending();
        updateNotice("回应已完成，可以继续行动。");
      }
    } else {
      pendingSawBusy = false;
    }
    paintStage();
    updateObjective();
    updateStoryPanel();
    updateExploreButton();
    if (sceneState.explore) await applyExploreResult(sceneState.explore);
    applySettings();
    syncStageComposition();
  } catch {
    // A refresh failure leaves the last confirmed location visible.
  } finally {
    reading = false;
  }
}

function mount() {
  const url = new URL(location.href);
  const session =
    url.pathname === "/session" ? (url.searchParams.get("sid") ?? "") : "";
  const nextStage = session.startsWith("wugang-changye-")
    ? document.querySelector(id("stage-view"))
    : null;
  // 说明：工具栏挂在舞台视图里，开场遮罩（setup 阶段）和「文本」视图都没有它。
  // 为了不让玩家找不到「界面设置」，这两种情况下在左下角放一个固定的悬浮入口。
  if (nextStage || !session) removeFloatingSettings();
  else ensureFloatingSettings();
  if (!nextStage) document.documentElement.classList.remove("wg-immersive");
  if (session !== sceneState.session) {
    field?.destroy();
    field = undefined;
    fieldId = undefined;
    storyPanel?.destroy();
    storyPanel = undefined;
    exploreButton?.remove();
    exploreButton = undefined;
    exploreApplied.clear();
    modeDialog?.remove();
    modeDialog = undefined;
    modeResolved = false;
    sceneState.mode = null;
    document.documentElement.classList.remove("wg-mode-explore");
    composerEvents?.close?.();
    composerEvents = undefined;
    composerState.state = "idle";
    document.documentElement.classList.remove("wg-generating");
    sceneState.session = session;
    sceneState.location = "";
    sceneState.completed = new Set();
    sceneState.objectives = [];
    activePlace = undefined;
    pendingDestination = undefined;
    updateNotice("");
    if (map?.open) map.close();
    if (paper?.open) paper.close();
    if (ticket?.open) ticket.close();
    if (comparison?.open) comparison.close();
    if (detailDialog?.open) detailDialog.close();
  }
  if (nextStage === stage) return;
  const oldNotice = toolbar?.querySelector("output")?.textContent;
  toolbarResize?.disconnect();
  toolbarResize = undefined;
  stageResize?.disconnect();
  stageResize = undefined;
  toolbar?.remove();
  questCard?.remove();
  questCard = undefined;
  storyPanel?.destroy();
  storyPanel = undefined;
  field?.destroy();
  field = undefined;
  fieldId = undefined;

  stage = nextStage;
  if (!stage) return;
  toolbar = document.createElement("div");
  toolbar.className = "wg-map-tools";
  const notice = document.createElement("output");
  // 窄屏工具栏空间紧张：提示只留一句，避免把场景画面往下挤。
  const narrowScreen =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 640px)").matches;
  notice.textContent =
    oldNotice ||
    (narrowScreen
      ? "写下想做的事；点「玩法」看说明。"
      : "在下方对话栏直接写下你想做的事；点「玩法」看操作说明。");
  objectiveEl = document.createElement("span");
  objectiveEl.className = "wg-objective";
  objectiveEl.hidden = true;
  const mapButton = button("临州地图", openMap);
  mapButton.title = "打开临州地图，选择要去的街区";
  const helpButton = button("玩法", openHelp);
  helpButton.title = "怎么操作、怎么输入行动";
  const settingsButton = button("设置", openSettings);
  settingsButton.title = "字号、画面填充、提示与行走速度";
  settingsButton.className = "wg-tool-secondary";
  const appPanelButton = button("世界", () => {
    mapSettings.showAppPanel = !mapSettings.showAppPanel;
    saveSettings();
    applySettings();
    syncStageComposition();
    updateNotice(
      mapSettings.showAppPanel ? "已显示应用侧栏。" : "已收起应用侧栏。",
    );
  });
  appPanelButton.title = "显示/隐藏应用自带的世界、角色、世界时间、时间规则、立绘侧栏";
  toolbar.append(
    mapButton,
    helpButton,
    settingsButton,
    appPanelButton,
    objectiveEl,
    notice,
  );
  stage.append(toolbar);
  // 左上「主线」任务卡（参考稿的任务板样式）
  questCard = el("aside", "wg-quest-card");
  questCard.hidden = true;
  const questKicker = el("span", "wg-quest-kicker", "主线");
  const questList = el("ul", "wg-quest-list");
  questCard.append(questKicker, questList);
  stage.append(questCard);
  // 工具栏换行/字体加载后高度会变，用 ResizeObserver 重新计算画面让位。
  subscribeComposerState(sceneState.session);
  // 应用自带的「切换故事侧栏」按钮在舞台模式下原本被我们沉浸样式挡住；
  // 劫持它的点击，改为开关我们的「现场记录」面板，避免"点了没反应"。
  for (const toggle of document.querySelectorAll(
    'button[aria-label="切换故事侧栏"], button[aria-label="Toggle story sidebar"]',
  )) {
    if (toggle.dataset.wgStoryToggle === "1") continue;
    toggle.dataset.wgStoryToggle = "1";
    toggle.addEventListener(
      "click",
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        mapSettings.showStory = !mapSettings.showStory;
        saveSettings();
        applySettings();
        syncStageComposition();
        updateNotice(mapSettings.showStory ? "已打开现场记录。" : "已收起现场记录。");
      },
      true,
    );
  }
  if (typeof ResizeObserver === "function") {
    toolbarResize?.disconnect();
    toolbarResize = new ResizeObserver(() => syncToolbarMetrics());
    toolbarResize.observe(toolbar);
    stageResize?.disconnect();
    stageResize = new ResizeObserver(() => syncStageComposition());
    stageResize.observe(stage);
  }
  if (document.fonts?.ready) {
    document.fonts.ready.then(() => syncToolbarMetrics()).catch(() => {});
  }
  // 右侧「现场记录」：人物卡 + 叙述 + 决策 + 选项
  storyPanel = createStoryPanel({
    host: stage,
    onChoose: async (text) => {
      const sent = await submitAction(text);
      if (sent) updateNotice("已发送：" + text.slice(0, 18));
      return sent;
    },
  });
  installStageKeys();
  applySettings();
  syncToolbarMetrics();
  // 首次提示：按设置决定是否显示，做过一次行动后自动收起。
  if (!mapSettings.showTips) notice.textContent = "";
  else if (mapSettings.autoHideTips) {
    window.setTimeout(() => {
      if (!toolbar || !notice.textContent.startsWith("在下方对话栏")) return;
      notice.textContent = "";
      syncToolbarMetrics();
    }, 12000);
  }
  paintStage();
  syncStageComposition();
  queueMicrotask(refresh);
}

window.addEventListener("resize", () => syncToolbarMetrics());
window.addEventListener("resize", () => syncStageComposition());
let compositionFrame = 0;
window.addEventListener(
  "scroll",
  () => {
    if (compositionFrame) return;
    compositionFrame = requestAnimationFrame(() => {
      compositionFrame = 0;
      syncStageComposition();
    });
  },
  { passive: true },
);
// 上方「离线回顾」卡片是 <details>，展开会改变舞台的视口位置，
// 但舞台自身尺寸可能不变，所以监听 toggle + body 尺寸变化后重算构图。
document.addEventListener(
  "toggle",
  () => syncStageComposition(),
  true,
);
const observer = new MutationObserver(mount);
observer.observe(document.querySelector("#root"), {
  childList: true,
  subtree: true,
});
setInterval(refresh, 1800);
document.addEventListener("visibilitychange", refresh);
refresh();
