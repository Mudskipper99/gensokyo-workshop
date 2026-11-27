# 🏮 东方幻想绘卷 · 幻想工坊 (Gensokyo Workshop)

本项目为《东方幻想绘卷框架》配套的云端免费 MOD 平台网关与审核后台，部署于腾讯云 EdgeOne Pages 免费版，使用 GitHub Releases + `index.json` 托管已过审的社区 `.pck` 符卡。

## 目录结构
- `public/`：工坊浏览器首页 (`index.html`) 与站长移动/桌面通用审核后台 (`admin.html`)
- `edge-functions/`：EdgeOne 边缘函数（`GET /api/mods` 清单读取与检索）
- `node-functions/`：EdgeOne Node 云函数（上传闸机、分片接收、安全扫描、下载代理与 `/api/admin/*` 审核发布）
- `_lib/`：共享服务端鉴权、GitHub REST API 封装与 Godot `.pck` 静态安检模块
- `index.json`：已过审 MOD 的单一真相源清单
