/**
 * 一键获取 3D 探索试玩包（UE5「西埠货场 v0.4.0」），下载并解压到固定位置：
 *
 *   玩家数据/3d/
 *
 * 为什么不在 Git 里放这个包：
 *   - GitHub 单文件上限 100MB；包内 Wugang3D.exe 317MB、.ucas 258MB，push 会被拒绝；
 *   - 仓库也不适合放 720MB 二进制（克隆会变慢、历史不可回收）。
 * 所以远端用 GitHub Release 资产承载，本脚本负责"取到固定位置"。
 *
 * 用法：
 *   runtime\node.exe tools\fetch-3d-demo.mjs
 *   runtime\node.exe tools\fetch-3d-demo.mjs --url <zip 地址>
 *   runtime\node.exe tools\fetch-3d-demo.mjs --force        # 已存在也重新下载
 *
 * 代理：设置环境变量 HTTP_PROXY / HTTPS_PROXY（例如 http://127.0.0.1:7890），
 * 脚本会把它传给 curl；不设置则直连。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const DEFAULT_URL =
  "https://github.com/Hello-Kitty66/Misty-Port-Endless-Night/releases/download/west-wharf-yard-v0.4.0/WestWharfYard-v0.4.0-Windows.zip";
const EXPECTED_SIZE = 471400051;
const TARGET_DIR = resolve("玩家数据/3d");
const ZIP_NAME = "WestWharfYard-v0.4.0-Windows.zip";
const ZIP_PATH = resolve(TARGET_DIR, ZIP_NAME);

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const url = argOf("--url", DEFAULT_URL);
const force = args.includes("--force");
const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "";

mkdirSync(TARGET_DIR, { recursive: true });

function curl(extra) {
  const command = [
    "curl.exe",
    "-L",
    "--http1.1",
    "--retry",
    "5",
    "--retry-all-errors",
    "--retry-delay",
    "3",
  ];
  if (proxy) command.push("-x", proxy);
  command.push("-A", "Mozilla/5.0");
  command.push(...extra);
  const result = spawnSync(command[0], command.slice(1), { stdio: "inherit" });
  return result.status ?? 1;
}

function sizeOf(file) {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

// 1) 下载（已存在且大小正确则跳过；--force 重下）
const existing = sizeOf(ZIP_PATH);
if (!force && existing === EXPECTED_SIZE) {
  console.log(`[1/3] 已存在完整 ZIP：${ZIP_PATH}（${existing} bytes）`);
} else {
  console.log(`[1/3] 下载 ZIP（${(EXPECTED_SIZE / 1024 / 1024).toFixed(0)} MB）...`);
  const status = curl(["-C", "-", "-o", ZIP_PATH, url]);
  if (status !== 0 || sizeOf(ZIP_PATH) !== EXPECTED_SIZE) {
    console.error(
      `下载失败（curl exit=${status}，当前大小=${sizeOf(ZIP_PATH)}）。` +
        `\n可设置代理后重试：$env:HTTPS_PROXY='http://127.0.0.1:7890'` +
        `\n或手动下载到：${ZIP_PATH}`,
    );
    process.exit(1);
  }
}

// 2) 校验（可选：打印 sha256，便于与他人核对）
const digest = createHash("sha256").update(readFileSync(ZIP_PATH)).digest("hex");
console.log(`[2/3] ZIP sha256 = ${digest}`);

// 3) 解压（Windows 自带 tar 支持 zip）
console.log(`[3/3] 解压到 ${TARGET_DIR} ...`);
const extract = spawnSync("tar.exe", ["-xf", ZIP_PATH, "-C", TARGET_DIR], {
  stdio: "inherit",
});
if (extract.status !== 0) {
  console.error("解压失败；可手动解压到 " + TARGET_DIR);
  process.exit(1);
}

const exe = resolve(
  TARGET_DIR,
  "西埠货场 v0.4.0 - Windows试玩版 - 2026-12-07/Wugang3D.exe",
);
console.log(
  existsSync(exe)
    ? `\n完成。exe 位置：${exe}\n把玩家数据/config/explore3d.json 的 exe/resultFile 指向该目录即可。`
    : `\n解压完成，但没在预期路径找到 Wugang3D.exe，请检查 ${TARGET_DIR} 下的目录名。`,
);
