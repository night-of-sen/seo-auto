# SEO Matrix Pipeline v2.0：无缝融合外链引擎与毒性防护架构蓝图

> 本文档为 `seo-auto` 项目的增量架构升级蓝图，在不中断现有 `synthplay.games`、`globalfacthub.com`、`guoyusteelstructure.com` 自动化发文业务的前提下，零新增常驻容器平滑接入外链发现、白帽分发、存活巡检、有毒外链审计与一键 `disavow.txt` 生成器。

## 1. 核心架构原则（适配 Hostinger KVM2 2 vCPU / 0B Swap）
1. **零新增常驻容器**：外链发现、CMS 指纹识别、毒性评分与存活巡检直接复用现有 `seo-python-scraper`（FastAPI），总内存上限保持不变，绝不影响 `synthplay-*` 游戏站。
2. **白帽分层发布 + 合规红线**：主力采用 Web 2.0 开放 API（Dev.to / Hashnode / Telegraph）与 AI 个性化外联文案；遇 CAPTCHA/人机验证自动挂起转人工工作台，绝不绕过反爬机制。
3. **100% 增量融合**：SQLite 仅新增 4 张独立表（`backlink_prospects`、`backlink_assets`、`toxic_links`、`outreach_drafts`）；BullMQ 使用独立低优先级队列（并发=1）；中控台平滑增加第 4 个标签页 **「🔗 外链引擎与毒性防护」**。

## 2. 四大核心模块
1. **外链靶场发现引擎（`POST /backlinks/discover` + `/backlinks/fingerprint`）**：Google Dorks 自动化挖掘客座博客/行业目录/资源页 + 竞品外链导入 + 轻量 CMS 指纹识别与去重入库。
2. **白帽分层分发与外联引擎（`syndicator.js` + `outreachAi.js` + `/backlinks/verify`）**：Telegraph / Dev.to / Hashnode 官方 API 差异化改写分发 + DeepSeek 个性化外联邮件/目录简介生成 + 每周外链存活与 `dofollow/nofollow` 自动巡检。
3. **有毒外链筛查器（`POST /backlinks/audit`）**：支持一键导入 GSC / Ahrefs / Semrush CSV，按高危后缀/纯 IP、黑产锚文本、单域名异常堆积、页面状态多维度打分（0~100 分）并分级隔离。
4. **Google 标准 Disavow 生成器（`disavow.js`）**：严格输出 UTF-8 无 BOM、自动去重与 `domain:spam.com` 域名级归一化的标准 `disavow.txt` 一键下载。

## 3. 分阶段实施路线图
- **Phase 1**：有毒外链 CSV 审计与打分 + 一键导出 Google 标准 `disavow.txt` + 中控台 Tab 4。
- **Phase 2**：Google Dorks 靶场发现 + CMS 指纹识别 + AI 外联/目录文案生成 + 外链资产台账与存活巡检。
- **Phase 3**：Telegraph / Dev.to / Hashnode 白帽开放 API 自动分发。
- **Phase 4（可选）**：按需 `profiles: ["browser"]` 隔离半自动填表助手（遇验证码转人工）。
