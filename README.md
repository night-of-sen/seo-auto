# SEO Matrix Pipeline（方案二：Python + Node.js 多站点矩阵中枢）

基于 Docker 完全隔离架构的自动化 SEO 内容生产与多站点滴灌分发系统，专为与 `synthplay.games` 共存的 **Hostinger KVM2 VPS** 设计。

## 核心特性
- **零影响 KVM2 隔离**：独立 `seo_internal_net` 网络与专属 `seo-redis`（不碰 `synthplay-redis-1` 与 `synthplay-caddy-1`），硬性限制总资源 ≤ 1.25 vCPU / 1.25 GB RAM，`cpu_shares: 256` 让渡游戏站优先级，`oom_score_adj: 500` 适配 0B Swap，强制日志轮转（单容器封顶 30MB）。
- **三级解耦流水线（BullMQ + FastAPI）**：`seo-scrape` → `seo-generate` → `seo-publish`，全链路指数退避重试，内置 Bull Board 可视化面板。
- **SQLite 幂等与滴灌引擎**：自动去重（避免重复消耗 API 费用）、按站点每日限额与间隔自动错峰排期发布（`publish`），并自动沉淀已发文章链接用于后续内链注入。
- **双适配器 + 动态样式注入**：同时支持 **WordPress REST API**（含 Yoast / Rank Math Meta 与配套 MU-Plugin）与 **通用 SaaS Webhook**（Bearer + HMAC-SHA256 签名），按站点自动注入 `saas-dense` 或 `b2b-industrial` 前端组件与 FAQ JSON-LD Schema。
- **零成本 Mock 联调模式**：默认 `MOCK_MODE=true`，无需花费 DataForSEO/DeepSeek 额度即可跑通全链路。

---

## 快速部署到 Hostinger KVM2

### 1. 拉取代码到独立目录（不碰游戏站目录）
```bash
mkdir -p /opt/seo-matrix-pipeline
git clone https://github.com/night-of-sen/seo-auto.git /opt/seo-matrix-pipeline
cd /opt/seo-matrix-pipeline
```

### 2. 初始化配置
```bash
cp .env.example .env
cp config/targets.example.json config/targets.json
# 先用 MOCK_MODE=true 跑通测试，确认无误后再填入真实 API Key 并改为 MOCK_MODE=false
nano .env
nano config/targets.json
```

### 3. 启动隔离容器组
```bash
chmod +x scripts/deploy.sh
./scripts/deploy.sh
```

### 4. 安全访问管理面板（SSH 隧道，不暴露公网端口）
在你的本地电脑终端运行：
```bash
ssh -L 3100:127.0.0.1:3100 root@<你的VPS_IP>
```
浏览器打开 `http://localhost:3100/admin/queues`（输入 `.env` 中的 `ADMIN_USER` / `ADMIN_PASSWORD`）。

---

## API 使用示例

### 1. 批量提交关键词（JSON）
```bash
curl -X POST http://127.0.0.1:3100/api/keywords \
  -H "Authorization: Bearer change_me_to_a_random_32char_token" \
  -H "Content-Type: application/json" \
  -d '{
    "site_id": "defengstructures",
    "keywords": ["prefab steel warehouse", "steel workshop building cost"],
    "immediate_publish": false
  }'
```
> 提示：测试阶段可将 `"immediate_publish": true` 跳过滴灌等待，立即走完发布流程。

### 2. CSV 批量导入
```bash
curl -X POST http://127.0.0.1:3100/api/keywords/csv \
  -H "Authorization: Bearer change_me_to_a_random_32char_token" \
  -H "Content-Type: text/csv" \
  --data-binary $'site_id,keyword,intent,publish_status\ndefengstructures,prefab steel warehouse,commercial,publish\nglobalfacthub,ai search visibility tracking,informational,publish'
```

### 3. 查看文章状态与统计
```bash
curl -H "Authorization: Bearer change_me_to_a_random_32char_token" http://127.0.0.1:3100/api/stats
curl -H "Authorization: Bearer change_me_to_a_random_32char_token" http://127.0.0.1:3100/api/articles
```

### 4. 一键触发自动挖词 & 每日战报测试
```bash
# 按站点种子词自动挖掘长尾词并去重入队
curl -X POST http://127.0.0.1:3100/api/discover \
  -H "Authorization: Bearer change_me_to_a_random_32char_token" \
  -H "Content-Type: application/json" \
  -d '{"site_id":"defengstructures","limit":3}'

# 立即触发一次每日战报（验证 Telegram / 飞书 Webhook 推送）
curl -X POST http://127.0.0.1:3100/api/reports/daily \
  -H "Authorization: Bearer change_me_to_a_random_32char_token"
```

### 5. 新站冷启动自动分析（输入域名自动生成 `targets.json` 配置 + 导入内链库）
```bash
curl -s -X POST http://127.0.0.1:3100/api/sites/analyze \
  -H "Authorization: Bearer change_me_to_a_random_32char_token" \
  -H "Content-Type: application/json" \
  -d '{"domain":"https://defengstructures.com","import_existing_links":true}'
```

---

## 进阶模块说明
1. **自动挖词与低峰期定时喂词（Cron）**：在 `.env` 开启 `AUTO_FEED_ENABLED=true`（默认每天 UTC 03:00 执行），自动按 `targets.json` 中各站点的 `auto_discovery.seed_keywords` 调用 DataForSEO Labs 挖掘低难度长尾词并去重入队。
2. **新站自动检测与画像生成**：调用 `POST /api/sites/analyze` 传入任意域名，系统自动抓取首页与 Sitemap，识别是否为 WordPress、提炼 `brand_voice`、推荐 `seed_keywords` 与 `cta` 并返回可直接粘贴进 `targets.json` 的配置块，同时可将站点现有页面一键导入内链库。
3. **自动配图（Featured Image）**：支持 Pexels / Unsplash（`.env` 配置 `IMAGE_PROVIDER` 与对应 Key），WordPress 站自动下载上传至媒体库并绑定 `featured_media`；SaaS Webhook 自动携带 `featured_image` 对象。
4. **自动推送收录（IndexNow）**：文章正式发布后自动提交至 `api.indexnow.org`（覆盖 Bing / Yandex / Copilot / ChatGPT 搜索索引），在 `targets.json` 填写各站的 `indexnow_key` 并在网站根目录放置 `<key>.txt` 即可生效。
5. **每日战报与失败告警**：在 `.env` 配置 `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` 和/或 `FEISHU_WEBHOOK_URL`，即可自动接收任务最终失败告警和每日汇总战报。

---

## WordPress SEO Meta 启用说明
WordPress REST API 默认不开放 Yoast SEO / Rank Math 字段写入。请将仓库中的 [`wp-mu-plugin/seo-auto-meta-bridge.php`](wp-mu-plugin/seo-auto-meta-bridge.php) 复制到目标 WordPress 站点的 `wp-content/mu-plugins/` 目录即可自动生效（无需后台手动启用）。
