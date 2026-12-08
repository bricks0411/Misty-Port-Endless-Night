/**
 * 把 UE5 试玩包发布到本仓库的 GitHub Release（二进制不进 Git）。
 *
 * 前置：gh 已登录（`gh auth status` 通过），ZIP 已下载到：
 *   玩家数据/3d/WestWharfYard-v0.4.0-Windows.zip
 *
 * 用法：
 *   runtime\node.exe tools/publish-3d-demo.mjs
 *   $env:HTTPS_PROXY='http://127.0.0.1:7890'; runtime\node.exe tools/publish-3d-demo.mjs
 *
 * 说明：GitHub 单文件上限 100MB，而包内 Wugang3D.exe 317MB，所以只能作为
 * Release 资产分发；仓库里只保留本脚本与文档。
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

const REPO = "bricks0411/Misty-Port-Endless-Night";
const TAG = "3d-explore-v0.4.0";
const SIZE = 471400051;
const ZIP = resolve("玩家数据/3d/WestWharfYard-v0.4.0-Windows.zip");
const ASSET = "WestWharfYard-v0.4.0-Windows.zip";

if (!existsSync(ZIP) || statSync(ZIP).size !== SIZE) {
  console.error(`ZIP 不存在或大小不对：${ZIP}`);
  console.error("先运行：runtime\\node.exe tools/fetch-3d-demo.mjs");
  process.exit(1);
}

function gh(args) {
  const result = spawnSync("gh", args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || "gh 失败");
  }
  return result.stdout.trim();
}

// token 只在本进程内用于上传，不打印、不落盘
const token = gh(["auth", "token"]);
if (!token) {
  console.error("拿不到 gh token，请先 gh auth login");
  process.exit(1);
}

let releaseId = "";
try {
  releaseId = gh([
    "api",
    `repos/${REPO}/releases/tags/${TAG}`,
    "--jq",
    ".id",
  ]);
} catch {
  gh([
    "release",
    "create",
    TAG,
    "--repo",
    REPO,
    "--title",
    "3D 探索地图 · 西埠货场 v0.4.0（镜像）",
    "--notes",
    "UE5 试玩包镜像；获取方式见仓库 3D探索地图-启动桥方案.md。",
  ]);
  releaseId = gh(["api", `repos/${REPO}/releases/tags/${TAG}`, "--jq", ".id"]);
}
console.log("release id:", releaseId);

const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "";
const curl = [
  "-sS",
  "-L",
  "--http1.1",
  "--retry",
  "5",
  "--retry-all-errors",
  "--retry-delay",
  "5",
  "-H",
  `Authorization: Bearer ${token}`,
  "-H",
  "Content-Type: application/zip",
  "--data-binary",
  `@${ZIP}`,
  `https://uploads.github.com/repos/${REPO}/releases/${releaseId}/assets?name=${ASSET}`,
];
if (proxy) curl.unshift("-x", proxy);
console.log("上传中（约 449MB，速度取决于网络）...");
const result = spawnSync("curl.exe", curl, { stdio: "inherit" });
if (result.status !== 0) {
  console.error("上传失败，可重试本脚本（GitHub 会保留已上传部分？不会——需整包重传）");
  process.exit(1);
}
console.log(
  `完成：https://github.com/${REPO}/releases/download/${TAG}/${ASSET}`,
);
