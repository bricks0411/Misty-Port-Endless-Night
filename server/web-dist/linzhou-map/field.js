import { paintActor } from "./actors.js";
import { fieldScenes } from "./field-scenes.js";

const width = 1586;
const height = 992;
const step = 30;
const reach = 94;
const directions = new Map(
  Object.entries({
    w: [0, -1],
    arrowup: [0, -1],
    a: [-1, 0],
    arrowleft: [-1, 0],
    s: [0, 1],
    arrowdown: [0, 1],
    d: [1, 0],
    arrowright: [1, 0],
  }),
);
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function inside([x, y], polygon) {
  let result = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ax, ay] = polygon[i];
    const [bx, by] = polygon[j];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax)
      result = !result;
  }
  return result;
}

function isWalkable(scene, [x, y]) {
  return (
    [
      [x, y],
      [x - 9, y],
      [x + 9, y],
      [x, y - 5],
      [x, y + 5],
    ].every(
      (point) =>
        inside(point, scene.floor) &&
        !scene.obstacles.some((obstacle) => inside(point, obstacle)),
    ) && !scene.people.some((person) => distance(person.at, [x, y]) < 23)
  );
}

function clearSegment(scene, a, b) {
  const count = Math.ceil(distance(a, b) / 12);
  for (let i = 1; i <= count; i++) {
    const t = i / count;
    if (
      !isWalkable(scene, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
    )
      return false;
  }
  return true;
}

function gridFor(scene) {
  const grid = new Map();
  for (let y = step; y < height; y += step) {
    for (let x = step; x < width; x += step) {
      if (isWalkable(scene, [x, y])) grid.set(x + "," + y, [x, y]);
    }
  }
  return grid;
}

function route(scene, grid, start, end) {
  if (!isWalkable(scene, end)) return [];
  if (clearSegment(scene, start, end)) return [end];
  const roots = [...grid.values()].filter(
    (p) => distance(p, start) < step * 2 && clearSegment(scene, start, p),
  );
  const open = roots.map((p) => ({ p, cost: distance(start, p), prev: null }));
  const seen = new Map(open.map((node) => [node.p, node.cost]));
  while (open.length) {
    open.sort(
      (a, b) => b.cost + distance(b.p, end) - a.cost - distance(a.p, end),
    );
    const node = open.pop();
    if (node.cost > seen.get(node.p)) continue;
    if (distance(node.p, end) < step * 2 && clearSegment(scene, node.p, end)) {
      const points = [end];
      for (let link = node; link; link = link.prev) points.push(link.p);
      return points.reverse();
    }
    for (const [dx, dy] of [
      [step, 0],
      [-step, 0],
      [0, step],
      [0, -step],
    ]) {
      const target = grid.get(node.p[0] + dx + "," + (node.p[1] + dy));
      const cost = node.cost + step;
      if (
        !target ||
        seen.get(target) <= cost ||
        !clearSegment(scene, node.p, target)
      )
        continue;
      seen.set(target, cost);
      open.push({ p: target, cost, prev: node });
    }
  }
  return [];
}

function face(from, to) {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  return Math.abs(dx) > Math.abs(dy)
    ? dx < 0
      ? "left"
      : "right"
    : dy < 0
      ? "up"
      : "down";
}

/** 热点小图标：人物用对话气泡，物件用放大镜（参考稿的热点样式）。 */
function hotspotIcon(ctx, person, x, y, scale, color) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.7 * scale;
  ctx.beginPath();
  if (person) {
    ctx.roundRect(x - 5.5 * scale, y - 4.5 * scale, 11 * scale, 7.5 * scale, 3 * scale);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - 1.5 * scale, y + 3 * scale);
    ctx.lineTo(x - 1.5 * scale, y + 6 * scale);
    ctx.lineTo(x + 2 * scale, y + 3 * scale);
    ctx.stroke();
  } else {
    ctx.arc(x, y - 1 * scale, 4 * scale, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x + 2.6 * scale, y + 1.6 * scale);
    ctx.lineTo(x + 5.5 * scale, y + 4.5 * scale);
    ctx.stroke();
  }
  ctx.restore();
}

function badge(ctx, point, near, visited, markerScale = 1, highlight = true) {
  const [x, y] = point.at;
  const top = y - (point.person || point.id === "shen" ? 126 : 30);
  const scale = markerScale;
  const person = Boolean(point.person) || point.id === "shen";
  ctx.font = `600 ${Math.round(22 * scale)}px system-ui`;
  const textWidth = ctx.measureText(point.label).width;
  const iconWidth = 16 * scale;
  const span = textWidth + iconWidth + 36 * scale;
  const boxH = 32 * scale;
  ctx.beginPath();
  ctx.roundRect(x - span / 2, top - boxH - 2, span, boxH, 9 * scale);
  ctx.fillStyle = near && highlight ? "#e8bc79" : "#162328ed";
  ctx.fill();
  ctx.strokeStyle = "#d9ad69";
  ctx.lineWidth = 1.6;
  ctx.stroke();
  const inkColor = near && highlight ? "#20282a" : visited ? "#a2dec1" : "#ffe9bd";
  hotspotIcon(ctx, person, x - span / 2 + 13 * scale, top - 11 * scale, scale, inkColor);
  ctx.fillStyle = inkColor;
  ctx.textAlign = "center";
  ctx.fillText(point.label, x + iconWidth / 2, top - 11 * scale);
  ctx.beginPath();
  ctx.moveTo(x, top + 2);
  ctx.lineTo(x + 7, top - 3);
  ctx.lineTo(x, top - 8);
  ctx.lineTo(x - 7, top - 3);
  ctx.closePath();
  ctx.fillStyle = visited ? "#81cca9" : "#e8bc79";
  ctx.fill();
}

function cropForeground(ctx, image, { outline }) {
  ctx.save();
  ctx.beginPath();
  outline.forEach(([x, y], i) =>
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y),
  );
  ctx.closePath();
  ctx.clip();
  ctx.drawImage(image, 0, 0, width, height);
  ctx.restore();
}

export function mountField(host, sceneId, asset, options) {
  const definition = fieldScenes[sceneId];
  if (!definition) return null;
  const settings = options.settings ?? {};
  const markerScale = Number.isFinite(settings.markerScale) ? settings.markerScale / 100 : 1;
  const walkSpeed = Number.isFinite(settings.walkSpeed) ? settings.walkSpeed / 100 : 1;
  const highlight = settings.showHotspots !== false;
  const visible = (item) => !item.requires || options.isComplete(item.requires);
  const scene = {
    ...definition,
    get people() {
      return definition.people.filter(visible);
    },
    get points() {
      return definition.points.filter(visible);
    },
  };
  const pane = document.createElement("section");
  pane.className =
    "wg-field " + (settings.fieldFill === "fill" ? "wg-field--fill" : "wg-field--contain");
  // 参考稿的「画框」：画布外包一层皮革底 + 金色描边的画框，四角带花饰。
  const frameEl = document.createElement("div");
  frameEl.className = "wg-frame";
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", options.name + " · 可行走调查场景");
  frameEl.append(canvas);
  for (const corner of ["tl", "tr", "bl", "br"]) {
    const mark = document.createElement("span");
    mark.className = "wg-corner wg-corner--" + corner;
    mark.textContent = "❖";
    frameEl.append(mark);
  }
  const bar = document.createElement("div");
  bar.className = "wg-field-bar";
  const hint = document.createElement("output");
  // 参考稿的键位条：每个操作一个键帽 + 说明。
  for (const [key, label] of [
    ["WASD", "移动"],
    ["点击地面", "寻路"],
    ["E", "互动"],
    ["Tab", "目标"],
    ["Esc", "菜单"],
  ]) {
    const chip = document.createElement("span");
    chip.className = "wg-key-hint";
    const cap = document.createElement("kbd");
    cap.className = "wg-key";
    cap.textContent = key;
    chip.append(cap, document.createTextNode(label));
    hint.append(chip);
  }
  const controls = document.createElement("span");
  controls.className = "wg-field-actions";
  const listButton = document.createElement("button");
  listButton.type = "button";
  listButton.textContent = "互动列表";
  listButton.title = "列出这个场景里所有可以查看/交谈的位置";
  listButton.addEventListener("click", () => options.onListInteractions?.());
  const action = document.createElement("button");
  action.type = "button";
  action.disabled = true;
  action.textContent = "E · 互动";
  controls.append(listButton, action);
  bar.append(hint, controls);
  // 底栏不放在画布里：由 map.js 挂到 body 上做视口固定条
  pane.append(frameEl);
  host.append(pane);
  host.classList.add("wg-playing-field");

  const ctx = canvas.getContext("2d");
  const image = new Image();
  image.src = asset;
  image.addEventListener("error", () => {
    hint.textContent = "场景图加载失败";
  });
  const player = { at: [...scene.spawn], look: "left", moving: false };
  const grid = gridFor(scene);
  const keys = new Set();
  const visited = new Set();
  let path = [];
  let near;
  let focusedPoint;
  let previous;
  let frame;
  function nearest() {
    return scene.points
      .filter((p) => distance(player.at, p.at) < reach)
      .sort((a, b) => distance(a.at, player.at) - distance(b.at, player.at))[0];
  }

  function activate(point = nearest()) {
    if (!point || distance(player.at, point.at) >= reach) return;
    path = [];
    keys.clear();
    player.look = face(player.at, point.at);
    visited.add(point.id);
    options.onAction(point.id, point);
  }

  function paint(time) {
    const dt = Math.min((time - (previous ?? time)) / 1000, 0.04);
    previous = time;
    const vector = [...keys].reduce(
      (v, key) => {
        const d = directions.get(key);
        return [v[0] + d[0], v[1] + d[1]];
      },
      [0, 0],
    );
    const target = path[0];
    const steering = target
      ? [target[0] - player.at[0], target[1] - player.at[1]]
      : vector;
    const length = Math.hypot(...steering);
    player.moving = false;
    if (length > 0) {
      const rate = 333 * walkSpeed * dt;
      const amount = target ? Math.min(length, rate) : rate;
      const [x, y] = player.at;
      const tx = x + (steering[0] / length) * amount;
      const ty = y + (steering[1] / length) * amount;
      const horizontal = isWalkable(scene, [tx, y]) ? tx : x;
      const vertical = isWalkable(scene, [horizontal, ty]) ? ty : y;
      const next = [horizontal, vertical];
      player.moving = distance(player.at, next) > 0.05;
      if (player.moving) player.look = face(player.at, next);
      player.at = next;
    }
    if (target && distance(player.at, target) < 3) path.shift();
    if (focusedPoint && path.length === 0) {
      const point = focusedPoint;
      focusedPoint = undefined;
      activate(point);
    }

    const nextPoint = nearest();
    if (nextPoint !== near) {
      near = nextPoint;
      action.disabled = !near;
      action.textContent = near ? "E · " + near.action : "E · 互动";
      hint.textContent = near
        ? "已靠近" + near.label
        : "点击地面 / WASD / 方向键";
    }

    ctx.fillStyle = "#152127";
    ctx.fillRect(0, 0, width, height);
    if (image.complete && image.naturalWidth)
      ctx.drawImage(image, 0, 0, width, height);
    for (const actor of [...scene.people, player].sort(
      (a, b) => a.at[1] - b.at[1],
    )) {
      const look =
        actor === player
          ? actor.look
          : distance(player.at, actor.at) < 160
            ? face(actor.at, player.at)
            : "down";
      paintActor(
        ctx,
        { ...actor, look },
        0.95 + 0.00062 * (actor.at[1] - 480),
        time,
      );
      for (const foreground of scene.foreground) {
        if (image.naturalWidth && actor.at[1] < foreground.depth)
          cropForeground(ctx, image, foreground);
      }
    }
    if (path.length) {
      const [x, y] = path.at(-1);
      ctx.beginPath();
      ctx.ellipse(x, y, 12, 5, 0, 0, Math.PI * 2);
      ctx.strokeStyle = "#ffda9d";
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    for (const point of scene.points)
      badge(ctx, point, point === near, visited.has(point.id), markerScale, highlight);
    frame = requestAnimationFrame(paint);
  }

  canvas.addEventListener("pointerdown", (event) => {
    canvas.focus({ preventScroll: true });
    const rect = canvas.getBoundingClientRect();
    const viewportW = canvas.clientWidth;
    const viewportH = canvas.clientHeight;
    const scale = Math.min(viewportW / width, viewportH / height);
    const point = [
      (event.clientX -
        rect.left -
        canvas.clientLeft -
        (viewportW - width * scale) / 2) /
        scale,
      (event.clientY -
        rect.top -
        canvas.clientTop -
        (viewportH - height * scale) / 2) /
        scale,
    ];
    const hit = scene.points.find(
      (item) =>
        Math.abs(item.at[0] - point[0]) < 64 &&
        point[1] >=
          item.at[1] - (item.person || item.id === "shen" ? 168 : 72) &&
        point[1] <= item.at[1] + 24,
    );
    focusedPoint = undefined;
    if (hit && distance(player.at, hit.at) < reach) {
      activate(hit);
      return;
    }
    if (!hit) {
      path = route(scene, grid, player.at, point);
      return;
    }
    const approaches = [...grid.values()]
      .filter((position) => distance(position, hit.at) < reach - 18)
      .sort((a, b) => distance(a, player.at) - distance(b, player.at));
    path = [];
    for (const destination of approaches) {
      path = route(scene, grid, player.at, destination);
      if (path.length) {
        focusedPoint = hit;
        break;
      }
    }
  });
  canvas.addEventListener("keydown", (event) => {
    const key = event.key.toLowerCase();
    if (key === "e" || key === "enter") {
      event.preventDefault();
      if (!event.repeat) activate();
    }
    if (!directions.has(key)) return;
    event.preventDefault();
    path = [];
    focusedPoint = undefined;
    keys.add(key);
  });
  canvas.addEventListener("keyup", (event) =>
    keys.delete(event.key.toLowerCase()),
  );
  canvas.addEventListener("blur", () => keys.clear());
  action.addEventListener("click", () => {
    canvas.focus({ preventScroll: true });
    activate();
  });
  frame = requestAnimationFrame(paint);

  return {
    bar,
    activateNearest() {
      activate(nearest());
    },
    destroy() {
      cancelAnimationFrame(frame);
      pane.remove();
      bar.remove();
      host.classList.remove("wg-playing-field");
    },
    /**
     * 场景里所有可查看/交谈的位置（含未解锁的），供「互动列表」面板使用。
     * `locked` 的依据是互动点自己的 requires（任务目标 id）。
     */
    listPoints() {
      return [...definition.points, ...definition.people]
        .filter((item) => item && item.id)
        .map((item) => ({
          id: item.id,
          label: item.label ?? "",
          action: item.action ?? "",
          person: item.person === true || item.style !== undefined,
          locked: Boolean(item.requires) && !options.isComplete(item.requires),
          requires: item.requires ?? "",
        }));
    },
  };
}
