# 下载并解压 UE5「西埠货场」试玩包到 玩家数据/3d/
# 可选代理：$env:HTTPS_PROXY='http://127.0.0.1:7890'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
runtime\node.exe tools/fetch-3d-demo.mjs
if ($LASTEXITCODE -ne 0) {
  Write-Host "下载失败。也可以手动下载：" -ForegroundColor Yellow
  Write-Host "https://github.com/bricks0411/Misty-Port-Endless-Night/releases/tag/3d-explore-v0.4.0"
  exit 1
}
Write-Host "完成。重启游戏服务后进入 西埠三号仓 即可看到「进入 3D 探索」按钮。"
