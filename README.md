# 🏮 东方幻想绘卷 · 幻想工坊 (Gensokyo Workshop)

本项目为《东方幻想绘卷框架》配套的云端免费 MOD 平台网关与审核后台，部署于腾讯云 EdgeOne Pages，使用 Supabase PostgreSQL 存储结构化元数据（MOD 清单、点赞、评论、审核队列、框架更新清单、动态屏蔽词与限流状态），二进制文件（`.pck`、封面图、说明书与热更补丁）经由 `_lib/storage.js` 抽象层托管。

## 目录结构
- `public/`：工坊浏览器首页 (`index.html`) 与站长移动/桌面通用审核后台 (`admin.html`)
- `cloud-functions/`：EdgeOne Node 云函数（23 个 `/api/*` 网关路由，保持既有客户端向后兼容）
- `_lib/`：共享服务端模块（`db.js`、`storage.js`、`auth.js`、`pck_audit.js`、`comments.js`、`stats.js`、`moderation.js`、`rate_limit.js`、`service_state.js`、`workshop_ops.js` 等）

## 环境变量
- `SUPABASE_URL`：Supabase 项目 URL（`https://<project-ref>.supabase.co`）
- `SUPABASE_SERVICE_ROLE_KEY`：Supabase 服务端密钥（`service_role` 或 `sb_secret_...`）
- `GITHUB_REPO` / `GITHUB_TOKEN` / `ADMIN_SECRET` / `WHITELIST_KEYS` / `AUTO_APPROVE_LEVEL` / `WORKSHOP_PAUSED` / `WORKSHOP_PAUSE_REASON` / `COMMENT_BLOCK_WORDS`：沿用既有配置
