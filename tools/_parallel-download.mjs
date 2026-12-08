/**
 * 分块并行下载 GitHub Release 资产（单连接被限速时用）。
 * 用法：runtime\node.exe tools/_parallel-download.mjs [--chunks 8]
 */
import { spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const URL =
  "https://github.com/Hello-Kitty66/Misty-Port-Endless-Night/releases/download/west-wharf-yard-v0.4.0/WestWharfYard-v0.4.0-Windows.zip";
const PROXY = process.env.HTTPS_PROXY || "http://127.0.0.1:7890";
const SIZE = 471400051;
const TARGET = resolve("玩家数据/3d/WestWharfYard-v0.4.0-Windows.zip");
const TMP = resolve("玩家数据/3d/parts");
const CHUNKS = Number(process.argv.includes("--chunks") ? process.argv[process.argv.indexOf("--chunks") + 1] : 8);

mkdirSync(TMP, { recursive: true });
mkdirSync(resolve("玩家数据/3d"), { recursive: true });

if (existsSync(TARGET) && statSync(TARGET).size === SIZE) {
  console.log("已存在完整文件，跳过");
  process.exit(0);
}

const chunkSize = Math.ceil(SIZE / CHUNKS);
const parts = [];
for (let index = 0; index < CHUNKS; index += 1) {
  const start = index * chunkSize;
  const end = Math.min(start + chunkSize - 1, SIZE - 1);
  const file = resolve(TMP, `part-${index}`);
  parts.push({ index, start, end, file });
}

function download(part) {
  return new Promise((resolvePromise) => {
    const expected = part.end - part.start + 1;
    if (existsSync(part.file) && statSync(part.file).size === expected) {
      resolvePromise(true);
      return;
    }
    rmSync(part.file, { force: true });
    const result = spawnSync(
      "curl.exe",
      [
        "-sS", "-L", "--http1.1", "--max-time", "3600",
        "--retry", "5", "--retry-all-errors", "--retry-delay", "2",
        "-x", PROXY, "-A", "Mozilla/5.0",
        "-H", `Range: bytes=${part.start}-${part.end}`,
        "-o", part.file, URL,
      ],
      { encoding: "utf8" },
    );
    const ok = result.status === 0 && existsSync(part.file) && statSync(part.file).size === expected;
    resolvePromise(ok);
  });
}

const started = Date.now();
const results = await Promise.all(parts.map((part) => download(part)));
const okCount = results.filter(Boolean).length;
const elapsed = (Date.now() - started) / 1000;
let total = 0;
for (const part of parts) {
  if (existsSync(part.file)) total += statSync(part.file).size;
}
console.log(
  `分块完成 ${okCount}/${CHUNKS}，共 ${(total / 1024 / 1024).toFixed(1)} MB，` +
    `${elapsed.toFixed(1)}s（${(total / 1024 / elapsed / 1024 * 1).toFixed(2)} MB/s）`,
);
if (okCount !== CHUNKS || total !== SIZE) {
  console.error("有分块失败，可重跑本脚本（会跳过已完成分块）");
  process.exit(1);
}

// 合并
await new Promise((resolvePromise, reject) => {
  const out = createWriteStream(TARGET);
  for (const part of parts) {
    out.write(readFileSync(part.file));
  }
  out.end();
  out.on("finish", resolvePromise);
  out.on("error", reject);
});
console.log("合并完成:", TARGET, statSync(TARGET).size, "bytes");
