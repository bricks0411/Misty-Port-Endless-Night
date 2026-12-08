/** 临时：4MB 分块 + 并发 3 的稳健下载（直连，失败重试，断点续块）。 */
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";

const URL =
  process.env.WG_3D_URL ||
  "https://github.com/Hello-Kitty66/Misty-Port-Endless-Night/releases/download/west-wharf-yard-v0.4.0/WestWharfYard-v0.4.0-Windows.zip";
const SIZE = 471400051;
const TARGET = resolve("玩家数据/3d/WestWharfYard-v0.4.0-Windows.zip");
const TMP = resolve("玩家数据/3d/parts");
const CHUNK = 4 * 1024 * 1024;
const CONCURRENCY = Number(process.env.WG_CONCURRENCY || 3);

mkdirSync(TMP, { recursive: true });
mkdirSync(resolve("玩家数据/3d"), { recursive: true });
if (existsSync(TARGET) && statSync(TARGET).size === SIZE) {
  console.log("已存在完整文件，跳过");
  process.exit(0);
}

const tasks = [];
for (let start = 0; start < SIZE; start += CHUNK) {
  const end = Math.min(start + CHUNK - 1, SIZE - 1);
  tasks.push({ start, end, file: resolve(TMP, `c-${start}.bin`) });
}
let done = 0;
let failed = 0;

function runCurl(task, attempt = 1) {
  return new Promise((resolveTask) => {
    const expected = task.end - task.start + 1;
    if (existsSync(task.file) && statSync(task.file).size === expected) {
      done += 1;
      resolveTask(true);
      return;
    }
    rmSync(task.file, { force: true });
    const child = spawn(
      "curl.exe",
      [
        "-sS", "-L", "--http1.1", "--max-time", "120",
        "-A", "Mozilla/5.0",
        "-H", `Range: bytes=${task.start}-${task.end}`,
        "-o", task.file, URL,
      ],
      { stdio: "ignore" },
    );
    child.on("exit", (code) => {
      const ok =
        code === 0 && existsSync(task.file) && statSync(task.file).size === expected;
      if (ok) {
        done += 1;
        if (done % 10 === 0) {
          console.log(`进度 ${done}/${tasks.length} 块（${(done * CHUNK / 1024 / 1024).toFixed(0)} MB）`);
        }
        resolveTask(true);
      } else if (attempt < 4) {
        runCurl(task, attempt + 1).then(resolveTask);
      } else {
        failed += 1;
        console.error(`块失败 ${task.start}-${task.end}`);
        resolveTask(false);
      }
    });
  });
}

let cursor = 0;
async function worker() {
  while (cursor < tasks.length) {
    const task = tasks[cursor++];
    await runCurl(task);
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

const total = tasks.reduce(
  (sum, task) => (existsSync(task.file) ? sum + statSync(task.file).size : sum),
  0,
);
console.log(`完成：${total}/${SIZE} bytes，失败块 ${failed}`);
if (total !== SIZE) process.exit(1);

await new Promise((resolveMerge, reject) => {
  const out = createWriteStream(TARGET);
  for (const task of tasks) out.write(readFileSync(task.file));
  out.end();
  out.on("finish", resolveMerge);
  out.on("error", reject);
});
console.log("合并完成:", TARGET, statSync(TARGET).size);
