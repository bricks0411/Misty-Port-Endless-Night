# 3D 探索地图 · 西埠货场 v0.4.0 试玩包（导入说明）

这是《雾港·长夜》的 UE5 3D 探索地图试玩包。
**二进制不进 Git 文件树**（GitHub 单文件上限 100MB：包内 `Wugang3D.exe` 317MB、解压后 723MB），
统一放在本仓库的 **Release 资产**里。

- Release 页：<https://github.com/bricks0411/Misty-Port-Endless-Night/releases/tag/3d-explore-v0.4.0>
- ZIP 直链：<https://github.com/bricks0411/Misty-Port-Endless-Night/releases/download/3d-explore-v0.4.0/WestWharfYard-v0.4.0-Windows.zip>
- 大小：471,400,051 bytes（449.6 MB）
- sha256：`36bc50840e10b557a05697483940fb25747ecec878b87d63b4e4f7fc3ed38bf4`

---

## 一、一键导入（推荐）

在仓库根目录运行（需要能访问 GitHub；有代理就先设环境变量）：

```powershell
$env:HTTPS_PROXY='http://127.0.0.1:7890'   # 可选
runtime\node.exe tools/fetch-3d-demo.mjs
```

或双击 `3d-playtest/download.cmd`（`download.ps1` 同理）。

脚本会：

1. 下载 ZIP（优先主仓库 Release，失败回退原始发布）；
2. 解压到固定目录；
3. 校验 `Wugang3D/Binaries/Win64/Wugang3D.exe` 是否存在。

## 二、手动导入

1. 打开上面的 ZIP 直链下载；
2. 解压后把整个目录放到：

   ```
   玩家数据/3d/西埠货场 v0.4.0 - Windows试玩版 - 2026-12-07/
   ```

   目录里应能看到 `Wugang3D.exe`、`Wugang3D/`、`Engine/`、`运行库/`。

3. 确认真实游戏 exe 存在（不是最外层启动器）：

   ```
   玩家数据/3d/西埠货场 v0.4.0 - Windows试玩版 - 2026-12-07/Wugang3D/Binaries/Win64/Wugang3D.exe
   ```

4. 检查 `玩家数据/config/explore3d.json`（首次使用可照抄，路径要与解压目录完全一致）：

   ```json
   {
     "enabled": true,
     "exe": "玩家数据/3d/西埠货场 v0.4.0 - Windows试玩版 - 2026-12-07/Wugang3D/Binaries/Win64/Wugang3D.exe",
     "args": [],
     "resultFile": "玩家数据/3d/西埠货场 v0.4.0 - Windows试玩版 - 2026-12-07/Wugang3D/Saved/Investigation/WestWharf.json",
     "segments": [
       {
         "placeId": "warehouse",
         "label": "进入 3D 探索（西埠货场）",
         "sceneId": "west-wharf-warehouse",
         "evidenceObjectives": {
           "west-wharf-03-shipping-slip": "obtain-warehouse-slip"
         }
       }
     ]
   }
   ```

5. 重启游戏服务（关掉窗口重新 `Start-Repo.cmd`），进入 **西埠三号仓**：
   工具栏下方会出现金色按钮 **「进入 3D 探索（西埠货场）」**。

## 三、验证导入成功

- 文件检查：上面的 `Wugang3D/Binaries/Win64/Wugang3D.exe` 存在且约 317MB；
- 界面检查：西埠三号仓出现「进入 3D 探索」按钮（配置路径不对/文件缺失时按钮不显示）；
- 点击按钮：会打开 UE5 窗口；关闭窗口后，任务「取得可以核对的装船底单」应自动打勾并提示"3D 探索完成"。

## 四、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 按钮不出现 | exe 路径和实际解压目录不一致（中文/空格也要完全一致），或 `explore3d.json` 没放在 `玩家数据/config/` |
| 提示找不到 exe | 只解压了一半，或指到了最外层 `Wugang3D.exe`（那个是启动器，会立刻退出，桥接会误判结束） |
| 点击后没反应 | 看是否被杀毒软件/系统拦截；首次运行需要 VC++ 运行库（包内 `运行库/vc_redist.x64.exe`） |
| 关闭 3D 后任务没打勾 | 确认结果文件 `Wugang3D/Saved/Investigation/WestWharf.json` 生成，且 evidenceId 在配置映射里 |

> 详细实现与接口见 [3D探索地图-启动桥方案.md](../3D探索地图-启动桥方案.md)。
