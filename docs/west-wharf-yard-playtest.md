# 西埠货场 v0.4.0 Windows 试玩版

这是《雾港·长夜》的独立西埠货场试玩版。启动后直接进入货场，可以体验夜间探索、任务流程和铁门离场。

## 获取（组员统一方式）

> 完整导入步骤（含目录、配置、验证、常见问题）见 [3d-playtest/README.md](../3d-playtest/README.md)。

```powershell
# 下载 + 解压到固定位置 玩家数据/3d/
# 可选代理：$env:HTTPS_PROXY='http://127.0.0.1:7890'
runtime\node.exe tools/fetch-3d-demo.mjs
```

下载地址（二选一，同一个包）：

- 主仓库镜像 Release：<https://github.com/bricks0411/Misty-Port-Endless-Night/releases/tag/3d-explore-v0.4.0>
- 原始发布：<https://github.com/Hello-Kitty66/Misty-Port-Endless-Night/releases/tag/west-wharf-yard-v0.4.0>

> ZIP 约 449MB（解压后约 720MB）。**不要提交进 Git**：GitHub 单文件上限 100MB，
> 包内 `Wugang3D.exe` 就有 317MB。仓库只保留获取/发布脚本与本文档。

## 启动

1. 完整解压 ZIP，保留目录结构。
2. 双击最外层的 `Wugang3D.exe` 开始试玩。无需安装 Unreal Engine 5 编辑器。

## 与游戏集成

游戏内会在「西埠三号仓」显示「进入 3D 探索」按钮（需先按上面步骤放好包）。
点击后启动 `Wugang3D.exe`，退出后按结果推进对应任务目标。
详细配置与接口见：[3D探索地图-启动桥方案.md](../3D探索地图-启动桥方案.md)。