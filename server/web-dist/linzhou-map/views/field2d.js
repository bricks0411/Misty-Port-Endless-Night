/**
 * `field2d` 视图 —— 现有 2.5D Canvas 走场景的适配层。
 *
 * 它只是把 `mountField()` 包成"视图工厂"契约的形状，行为与整改前完全一致。
 * 真正要做 3D 时，新增 `world3d.js` 并注册同名 kind 即可，本文件不动。
 */

import { mountField } from "../field.js";

/**
 * @param {{
 *   host: HTMLElement,
 *   sceneId: string,
 *   descriptor: any,
 *   assetUrl: string | null,
 *   options: any,
 * }} args
 */
export function createField2dView({ host, sceneId, descriptor, assetUrl, options }) {
  // 没有场景布局或没有底图时，交给控制器保持舞台原样。
  if (!descriptor || !assetUrl) return null;
  const view = mountField(host, sceneId, assetUrl, options);
  if (!view) return null;
  return {
    kind: "field2d",
    bar: view.bar,
    activateNearest: view.activateNearest,
    destroy() {
      view.destroy();
    },
    listPoints() {
      return typeof view.listPoints === "function" ? view.listPoints() : [];
    },
  };
}
