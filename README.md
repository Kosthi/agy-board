# agy-board — Antigravity 家庭组共享额度透明记账与对账看板

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Kosthi/agy-board)

`agy-board` 是一个**100% 符合 Google ToS、极致低开销**的 Google 家庭组（最多 6 人）Antigravity 共享额度记账与透明对账系统，采用 **零异步运行时 Rust 单二进制客户端 + Cloudflare Workers / D1 无服务后端 + 现代响应式 Web 看板** 架构。

---

## ✨ 核心特性与合规设计

### 1. 100% 严守合规红线（零私有接口、零凭据触碰）
- **绝不**读取操作系统钥匙串（`security` / `secret-tool` / `CredReadW`）。
- **绝不**读取或解析任何 Google OAuth Token 文件，**绝不**硬编码 `GOCSPX-...` Client Secret。
- **绝不**直连 `cloudcode-pa.googleapis.com` / `daily-cloudcode-pa.googleapis.com`（`v1internal:*`）。
- **双通道合规采集官方 5h / 周剩余额度**：
  1. **主通道**：通过子进程调用官方 CLI `agy usage --json`（要求 `agy >= 1.5.22`），自动解析 `gemini-5h`、`gemini-weekly`、`3p-5h`、`3p-weekly` 四大额度池的 `remaining_fraction` 与 `reset_time`，自动忽略未激活窗口的 `"1970-01-01T00:00:00Z"` 哨兵值，并在遇到未登录或旧版 CLI 时给出优雅中文提示。
  2. **被动补充通道**：无损串联 `~/.gemini/antigravity-cli/settings.json` 的 `statusLine`（完整保留并链式转发用户原有的 `statusLine` 命令），零子进程开销被动接收 CLI 状态栏传入的 `{ email, plan_tier, quota }`。

### 2. 极简低开销 Rust 单二进制客户端（`agy-board`）
- **轻量同步技术栈**：不引入 `tokio` / `reqwest` 异步运行时；采用 `ureq`（`rustls` 纯 Rust TLS，零系统 OpenSSL 依赖）+ `rusqlite`（`bundled`，`SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` + `PRAGMA busy_timeout = 50;` 原生只读合并 `.db-wal`）。
- **零拷贝 Protobuf Wire-Type 扫描器**：
  - 扫描桌面端 `~/.gemini/antigravity/conversations/*.db` 与 CLI `~/.gemini/antigravity-cli/conversations/*.db`，通过 `(mtime_ns, db_size, wal_size)` 增量缓存跳过未变动会话库，并先查 `sqlite_master` 过滤 `conversation_summaries.db` 等索引库。
  - 手写零拷贝 `&[u8]` Protobuf 扫描器，**绝不解码任何用户 Prompt、AI 回复或工作区路径**；同时支持 `gen_metadata` 与 `steps`（`step_type = 15 AND status IN (3, 5, 6, 7)`，包含 `status = 5` 上下文压缩后的历史计费步骤），优先从 Protobuf 动态提取模型名并以枚举表兜底，完整计入重试（retry）Token 消耗与参考 API 等值美金（`est_usd`）。
- **隐私保护与切号防串账（Excluded Watermark Ledger）**：
  - 明文邮箱绝不出本机，仅比对 `SHA-256(lowercase(email))`。
  - 仅只读桌面端 `app_storage.json`（`agy.onboarding.lastLoginUsername`）、`state.vscdb`（`antigravityAuthStatus`）及 Hook/`statusLine` JSON 检测当前活跃账号哈希。
  - **切非家庭组账号差额扣除账本**：同一自然小时内临时切换到个人/工作非家庭组账号产生的增量自动记入本地 `excluded` 偏移免计，切回家庭组账号后精准扣除，彻底杜绝串账。
- **零阻塞 Hook 机制**：
  - `PreInvocation`：**绝不扫库、绝不联网**，`<2ms` 内仅读取本地 `<1KB` 的 `hook-hint.json` 缓存，用于可选温和低余量提醒（绝不锁号阻断）及 `/family` 零 Token 快照展示。
  - `Stop`：检查本地 60s 节流锁，到期时无窗口 `detached` 派生 `agy-board sync --bg` 并立即返回 `{}`，绝不卡顿对话回合。节流窗口内再次触发时，只安排一次窗口结束时的补发（期间已有别的同步就跳过），最后一轮的用量最迟约一个节流间隔后上传，不用等下次使用。

### 3. 精简纯净的 Cloudflare Workers + D1 + Web 看板
- **强制账号密码登录与多重Web安全防护**：
  - 未登录访客**无法查看任何看板数据**（`/api/board` 默认强制鉴权拦截）。
  - 密码采用 **Web Crypto `PBKDF2-HMAC-SHA256`（100,000 次迭代 + 16 字节随机盐 + 常量时间比对）** 加密存储，配合 `HttpOnly` + `SameSite=Lax` 会话 Cookie 与按 IP 哈希的**防暴力破解自动锁定（连续 5 次失败锁定 15 分钟）**。
  - 支持管理员单独为每位家庭成员开通网页只读登录账号密码，已加入的终端用户也可通过 `agy-board open` 签发一次性短效免密票据进入。
- **砍掉商业拼车防作弊包袱**：无 `odometer`、无 `session_watermarks`、无 `solo-rate`、无 `integrity_events`、无远程锁号。
- **单调只增历史保护**：`usage_buckets` 采用 `ON CONFLICT DO UPDATE SET col = MAX(usage_buckets.col, excluded.col)`，成员清理本地旧会话文件绝不冲掉历史统计。
- **无主号依赖的共享池单调共识**：任何已验证家庭组成员上报的 `agy usage --json` 余量快照按 `reset_time`（±10 分钟容差）自动归入同一重置周期，取周期内单调最新余量，并结合周期掉点 `drop_pct` 与各成员同模型池消耗占比自动计算每人的分摊掉点。分摊只计入该余量读数时刻之前的用量（按小时桶，读数所在整点计入），之后的用量等下一次读数再计；已移除成员本周期已上报的用量仍计入总量并单独标注，不会摊给其他成员；同一台设备的同一段用量如果又由在册成员上报（比如删掉后重新添加同一个人），只算一次。统计起算时间按整点生效（用量按小时分桶，非整点时间从下一个整点开始）。起算时间落在某个周期中间时（比如首次部署后的第一个周期），起算前的用量没有上报，这个周期只分摊起算后第一次余量读数之后的掉点，用量也从该读数所在整点算起；之后的周期照常从 100% 算起。核对是否全员统计到位时按设备判断：成员最近 7 天用过的每台设备都要在读数之后完整同步一次才算这个人已对齐（分批上传要等最后一批；账号不匹配时上报的用量不计入，这种同步只有不带用量时才算，客户端只在没有家庭用量要上传时才报告账号不匹配）；7 天没同步的设备视为已停用，但一个人的设备如果都超过 7 天没同步，仍然等最近那一台。只有部分设备已同步时，状态卡会标出还在等哪台设备。还在等的成员分三类显示：30 分钟内同步过的（刚活跃过，通常很快会再同步）、更早同步过的（附上次同步时间；如果之后没再用，就没有漏掉的用量）和从没同步过的；这只影响提示文字，判断全员统计到位的规则不变。
- **成员周池份额**：管理员可为成员指定周池份额，其余成员自动均分剩下的部分。指定份额合计不能超过 100%，并且要给每名自动均分成员留出至少 1%。个人限额进度取该成员在 Gemini 周池和 Claude 周池中占比较大的那个，界面会标明是哪个池。

---

## 📁 目录结构

```text
agy-board/
├── Cargo.toml                  # Rust Workspace 与极致体积优化 Release Profile
├── crates/
│   ├── protocol/               # 共享协议模型、邀请码编解码、模型枚举与参考单价表、SHA-256 脱敏
│   └── client/                 # 单二进制客户端 `agy-board`
├── migrations/
│   └── 0001_init.sql           # Cloudflare D1 数据库初始化迁移脚本
├── worker/                     # TypeScript + Hono + Cloudflare D1 无服务后端与单元测试
├── web/                        # Vite + TypeScript 模块化 Web 看板（亮/暗色主题）
├── wrangler.jsonc              # Cloudflare Workers + D1 + Static Assets 部署配置
└── .github/workflows/          # 多平台二进制自动构建与 GitHub Release 工作流
```

---

## 🚀 部署指南（Cloudflare Workers + D1）

### 方式一：浏览器一键部署（推荐 · 零命令行）

直接点击下方按钮：

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Kosthi/agy-board)

1. 授权连接 GitHub（Cloudflare 会自动 Fork / 克隆仓库，**自动创建并绑定 `agy-board-db` D1 数据库**，并自动执行 `npm run build` 打包前端看板）。
2. 部署完成后直接打开生成的 `https://agy-board.<你的子域>.workers.dev` 网址：
   - Worker 首次访问会自动初始化 D1 数据表，并展示 **「首次部署安全初始化」** 页面；
   - 在页面中直接设置你的 **管理员登录用户名与强密码**（同时可顺便填写你的成员昵称与家庭组 Gmail），提交后即自动登录管理后台并生成一键入组命令 `agy-board join "agyboard://join?d=..."`；
   - 初始化完成后该设置入口永久锁定，后续访问网页必须输入**用户名 + 密码**（或通过已绑定的终端执行 `agy-board open`）才可查看看板数据。

### 方式二：本地 Wrangler CLI 一键部署

Wrangler v4 已支持自动创建并绑定 D1 数据库，甚至无需手填 `database_id`：

```bash
npm install
npx wrangler login

# 可选：设置管理员密钥（不设也可通过网页首次打开初始化首位 admin 成员）
npx wrangler secret put ADMIN_KEY

# 自动构建前端静态资源、自动配置 D1 并一键发布
npm run deploy
```

---

## 💻 客户端安装与常用命令

### 从源码编译

```bash
cargo build --release
# 编译产物位于 ./target/release/agy-board
```

### 核心 CLI 命令速查

```bash
# 1. 管理员创建家庭组成员并生成一键入组命令（明文邮箱仅在本地计算 SHA-256，绝不上传）
agy-board invite "小林" --email "xiaolin@gmail.com" --role member \
  --url "https://agy-board.example.workers.dev" --admin-key "<YOUR_ADMIN_KEY>"

# 2. 家庭成员一键加入看板（自动校验身份、安装零阻塞 Hook 与 statusLine 串联并完成首次同步）
agy-board join "agyboard://join?d=..."

# 3. 查看本机 Token 扫描统计、官方 4 池剩余额度与家庭组实时排行
agy-board status
agy-board status --period 7d
agy-board status --local

# 4. 手动同步（支持全量重扫、强制刷新官方额度、本地脱敏载荷预览）
agy-board sync
agy-board sync --full --refresh-quota
agy-board sync --dry-run

# 5. 签发一次性免密登录链接并在默认浏览器打开家庭组 Web 看板
agy-board open

# 6. 管理 ~/.gemini/config/hooks.json 与 CLI statusLine 链式串联
agy-board hook status
agy-board hook on
agy-board hook off

# 7. 客户端更新：从 GitHub Release 下载本平台二进制，核对 SHA256SUMS.txt 并自检版本后原地替换
#    Release 版本在 Hook 触发的后台同步里每天自动检查一次；本地编译的版本不会替换自身
agy-board update            # 立即检查并安装
agy-board update --check    # 只检查，不安装
agy-board update --auto off # 关闭后台自动更新（--auto on 重新开启）
```

---

## 🧪 本地开发与测试验证

```bash
# 运行 Rust 全工作区单元测试
cargo test

# 构建最小体积 Release 单二进制
cargo build --release

# 运行服务端与前端 TypeScript 类型检查
npm run typecheck

# 运行 Cloudflare Worker + D1 内存数据库全流程单元测试
npm test
```
