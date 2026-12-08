import type { ThemeMode } from "./theme";
import type {
  AuthStatusPayload,
  BoardPayload,
  BoardPeriod,
  CreateMemberResponse,
  SharedPoolStatus,
  TrendGranularity,
  TrendPoint,
  WebUserSummary,
} from "./types";

export interface UiState {
  authStatus: AuthStatusPayload | null;
  board: BoardPayload | null;
  webUsers: WebUserSummary[];
  period: BoardPeriod;
  trendGranularity: TrendGranularity;
  trendMetric: "tokens" | "usd";
  theme: ThemeMode;
  loading: boolean;
  error: string | null;
  useAdminKeyLogin: boolean;
  showPasswordModal: boolean;
  latestInvite: CreateMemberResponse | null;
  toast: string | null;
}

export function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatUsd(n: number): string {
  return `$${(Number(n) || 0).toFixed(2)}`;
}

export function formatCountdown(resetAt: number | null, now: number): string {
  if (!resetAt || resetAt <= now) return "窗口待激活 / 满额";
  const mins = Math.ceil((resetAt - now) / 60_000);
  if (mins < 60) return `${mins} 分钟后重置`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h < 24) return m > 0 ? `${h} 小时 ${m} 分后重置` : `${h} 小时后重置`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh > 0 ? `${d} 天 ${rh} 小时后重置` : `${d} 天后重置`;
}

export function formatRelativeAgo(ts: number | null, now: number): string {
  if (!ts) return "从未同步";
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  return `${Math.floor(hr / 24)} 天前`;
}

function renderSetupScreen(state: UiState, status: AuthStatusPayload): string {
  return `
    <div class="auth-shell">
      <div class="auth-card" style="max-width:500px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
          <div class="brand">
            <div class="brand-logo">AG</div>
            <div>
              <h1 style="font-size:18px;margin:0">首次部署安全初始化</h1>
              <div style="font-size:12px;color:var(--text-muted)">设置管理员登录账号与密码（PBKDF2 加密存储）</div>
            </div>
          </div>
          <button class="btn" data-action="toggle-theme">${state.theme === "dark" ? "☀" : "☾"}</button>
        </div>

        ${state.error ? `<div style="margin-top:14px;padding:10px 12px;border-radius:9px;background:rgba(239,68,68,0.1);color:var(--danger);font-size:13px">⚠️ ${escapeHtml(state.error)}</div>` : ""}

        <form id="setup-form" class="auth-stack">
          ${
            status.requiresAdminKeyForSetup
              ? `<div class="field">
                   <label>校验 ADMIN_KEY（检测到云端已配置 ADMIN_KEY Secret）*</label>
                   <input type="password" name="adminKey" required placeholder="输入配置的 ADMIN_KEY" />
                 </div>`
              : ""
          }
          <div class="field">
            <label>看板名称</label>
            <input type="text" name="boardTitle" maxlength="60" value="${escapeHtml(status.boardTitle)}" />
          </div>
          <div class="field">
            <label>管理员登录用户名 *（2~32 位字母/数字/下划线）</label>
            <input type="text" name="username" required minlength="2" maxlength="32" autocomplete="username" placeholder="例如：admin" />
          </div>
          <div class="field">
            <label>登录密码 *（至少 8 位）</label>
            <input type="password" name="password" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="至少 8 位强密码" />
          </div>
          <div class="field">
            <label>确认登录密码 *</label>
            <input type="password" name="confirmPassword" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="再次输入密码" />
          </div>
          <hr class="auth-divider" />
          <div style="font-size:12px;color:var(--text-muted)">可选：顺便创建你自己的家庭组成员并生成 CLI 入组命令</div>
          <div class="field">
            <label>我的成员昵称（可选）</label>
            <input type="text" name="memberName" maxlength="40" placeholder="例如：Koschei" />
          </div>
          <div class="field">
            <label>绑定我的家庭组 Gmail（可选，服务端仅存 SHA-256 哈希防串账）</label>
            <input type="email" name="email" placeholder="your-family@gmail.com" />
          </div>
          <button type="submit" class="btn btn-primary" style="justify-content:center;padding:10px">
            完成初始化并登录看板
          </button>
        </form>
      </div>
      ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ""}
    </div>
  `;
}

function renderLoginScreen(state: UiState, status: AuthStatusPayload): string {
  const showAdminKeyMode = state.useAdminKeyLogin && status.hasAdminKeyConfigured;
  return `
    <div class="auth-shell">
      <div class="auth-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
          <div class="brand">
            <div class="brand-logo">AG</div>
            <div>
              <h1 style="font-size:18px;margin:0">${escapeHtml(status.boardTitle)}</h1>
              <div style="font-size:12px;color:var(--text-muted)">受保护的家庭组共享额度看板 · 请登录</div>
            </div>
          </div>
          <button class="btn" data-action="toggle-theme" title="切换亮/暗色主题">${state.theme === "dark" ? "☀" : "☾"}</button>
        </div>

        ${state.error ? `<div style="margin-top:14px;padding:10px 12px;border-radius:9px;background:rgba(239,68,68,0.1);color:var(--danger);font-size:13px">⚠️ ${escapeHtml(state.error)}</div>` : ""}

        <form id="login-form" class="auth-stack">
          ${
            showAdminKeyMode
              ? `<div class="field">
                   <label>Cloudflare ADMIN_KEY 应急登录</label>
                   <input type="password" name="adminKey" required autofocus placeholder="输入 ADMIN_KEY Secret" />
                 </div>`
              : `<div class="field">
                   <label>用户名</label>
                   <input type="text" name="username" required autofocus autocomplete="username" placeholder="输入登录用户名" />
                 </div>
                 <div class="field">
                   <label>密码</label>
                   <input type="password" name="password" required autocomplete="current-password" placeholder="输入登录密码" />
                 </div>`
          }
          <button type="submit" class="btn btn-primary" style="justify-content:center;padding:10px">
            🔒 登录看板
          </button>
        </form>

        <hr class="auth-divider" />
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--text-muted)">
          <span>已绑定终端也可运行 <code>agy-board open</code> 免密进入</span>
          ${
            status.hasAdminKeyConfigured
              ? `<button class="btn" style="padding:3px 9px;font-size:11.5px" data-action="toggle-adminkey-mode">
                   ${showAdminKeyMode ? "使用账号密码登录" : "使用 ADMIN_KEY 登录"}
                 </button>`
              : ""
          }
        </div>
      </div>
      ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ""}
    </div>
  `;
}

function renderPoolCard(pool: SharedPoolStatus, now: number): string {
  const pct = pool.remainingPct;
  const hasData = pct !== null;
  const remColor =
    pct === null
      ? "var(--text-muted)"
      : pct <= 10
        ? "var(--danger)"
        : pct <= 25
          ? "var(--warn)"
          : "var(--ok)";

  const activeShares = pool.memberShares.filter(
    (s) => s.attributedDropPct > 0 || s.usageSharePct > 0,
  );
  const segmentsHtml: string[] = [];

  if (hasData) {
    for (const s of activeShares) {
      if (s.attributedDropPct > 0) {
        segmentsHtml.push(
          `<div class="stacked-seg" style="width:${Math.min(100, s.attributedDropPct)}%;background:${escapeHtml(s.color)}" title="${escapeHtml(s.memberName)}: 分摊掉点 -${s.attributedDropPct}% (占同池用量 ${s.usageSharePct}%)"></div>`,
        );
      }
    }
    segmentsHtml.push(
      `<div class="stacked-seg" style="width:${Math.max(0, pct)}%;background:${remColor};opacity:0.85;margin-left:auto" title="剩余可用 ${pct}%"></div>`,
    );
  }

  const dropText =
    pool.dropPct !== null && pool.dropPct > 0
      ? `本周期已消耗 <strong>-${pool.dropPct.toFixed(1)}%</strong>`
      : hasData
        ? "本周期暂无掉点"
        : "等待家庭成员同步 agy usage --json";

  const sharesLegend =
    activeShares.length > 0
      ? activeShares
          .map(
            (s) =>
              `<span><i class="dot" style="background:${escapeHtml(s.color)}"></i>${escapeHtml(s.memberName)} <strong>${s.usageSharePct.toFixed(1)}%</strong>${s.attributedDropPct > 0 ? ` (-${s.attributedDropPct.toFixed(1)}%)` : ""}</span>`,
          )
          .join("")
      : `<span>本周期暂无同模型池 Token 记录</span>`;

  return `
    <div class="card">
      <div class="pool-card-top">
        <div>
          <div class="pool-title">${escapeHtml(pool.label)}</div>
          <div class="pool-meta">${formatCountdown(pool.resetAt, now)}</div>
        </div>
        <div>
          <div class="pool-pct" style="color:${remColor}">${hasData ? `${pct.toFixed(1)}%` : "—"}</div>
          <div class="pool-meta" style="text-align:right">剩余可用</div>
        </div>
      </div>
      <div class="stacked-bar">${segmentsHtml.join("")}</div>
      <div class="pool-meta">${dropText}</div>
      <div class="pool-shares">${sharesLegend}</div>
    </div>
  `;
}

function renderTrendChart(points: readonly TrendPoint[], metric: "tokens" | "usd"): string {
  const values = points.map((p) => (metric === "tokens" ? p.tokens : p.estUsd));
  const maxVal = Math.max(...values, metric === "tokens" ? 1000 : 0.01);

  const colsHtml = points
    .map((p) => {
      const val = metric === "tokens" ? p.tokens : p.estUsd;
      const totalPct = Math.max(val > 0 ? 3 : 0, Math.min(100, (val / maxVal) * 100));
      const totalTok = p.geminiTokens + p.thirdPartyTokens;
      const tpRatio = totalTok > 0 ? p.thirdPartyTokens / totalTok : 0;
      const gemRatio = 1 - tpRatio;
      const tip = `${p.label} · ${formatTokens(p.tokens)} Tokens · 参考 ${formatUsd(p.estUsd)} (Gemini ${formatTokens(p.geminiTokens)} / Claude&GPT ${formatTokens(p.thirdPartyTokens)})`;
      return `
        <div class="chart-col" title="${escapeHtml(tip)}">
          <div class="chart-stack" style="height:${totalPct.toFixed(1)}%">
            <div class="chart-seg-tp" style="height:${(tpRatio * 100).toFixed(1)}%"></div>
            <div class="chart-seg-gem" style="height:${(gemRatio * 100).toFixed(1)}%"></div>
          </div>
        </div>
      `;
    })
    .join("");

  const step = points.length > 16 ? 3 : 1;
  const labelsHtml = points
    .map(
      (p, idx) =>
        `<div class="chart-lbl">${idx % step === 0 || idx === points.length - 1 ? escapeHtml(p.label) : ""}</div>`,
    )
    .join("");

  return `
    <div class="chart-bars">${colsHtml}</div>
    <div class="chart-labels">${labelsHtml}</div>
  `;
}

export function renderApp(state: UiState): string {
  if (!state.authStatus) {
    return `
      <div class="auth-shell">
        <div class="card" style="padding:36px 48px;text-align:center">
          ${state.error ? `<p style="color:var(--danger)">❌ ${escapeHtml(state.error)}</p><button class="btn btn-primary" data-action="refresh">重试</button>` : "正在验证安全会话..."}
        </div>
      </div>
    `;
  }

  // Gate 1: Brand new board -> First-boot admin username + password setup
  if (!state.authStatus.initialized && !state.authStatus.authenticated) {
    return renderSetupScreen(state, state.authStatus);
  }

  // Gate 2: Unauthenticated visitor -> Username + Password Login page
  if (!state.authStatus.authenticated) {
    return renderLoginScreen(state, state.authStatus);
  }

  const board = state.board;
  const now = Date.now();
  const periodLabel =
    state.period === "today" ? "近 24 小时" : state.period === "7d" ? "近 7 天" : "近 30 天";

  if (!board) {
    return `
      <div class="container">
        <div class="card" style="text-align:center;padding:48px">
          ${state.error ? `<p style="color:var(--danger)">❌ ${escapeHtml(state.error)}</p><button class="btn btn-primary" data-action="refresh">重试</button>` : "正在加载家庭组看板数据..."}
        </div>
      </div>
    `;
  }

  const isAdmin = board.viewer.scope === "admin";
  const trendSeries = board.trends[state.trendGranularity];

  const membersRowsHtml =
    board.members.length === 0
      ? `<tr><td colspan="${isAdmin ? 7 : 6}" style="text-align:center;color:var(--text-muted);padding:28px">暂无家庭成员，请在下方管理台创建第一位成员并复制入组命令。</td></tr>`
      : board.members
          .map((m) => {
            const acctBadge =
              m.accountStatus === "verified"
                ? `<span class="pill ok">✓ 家庭组号</span>`
                : m.accountStatus === "mismatch"
                  ? `<span class="pill warn">⏸ 非家庭号免计</span>`
                  : m.hasBoundEmail
                    ? `<span class="pill">待校验邮箱</span>`
                    : `<span class="pill">未限邮箱</span>`;

            const adminActions = isAdmin
              ? `<td>
                   <button class="btn" style="padding:4px 8px;font-size:12px" data-action="rotate-token" data-id="${escapeHtml(m.id)}" title="重置并生成新邀请码">重置邀请码</button>
                   <button class="btn btn-danger" style="padding:4px 8px;font-size:12px" data-action="remove-member" data-id="${escapeHtml(m.id)}" data-name="${escapeHtml(m.name)}">移除</button>
                 </td>`
              : "";

            return `
              <tr>
                <td>
                  <div style="display:flex;align-items:center;gap:8px">
                    <span class="dot" style="width:10px;height:10px;background:${escapeHtml(m.color)}"></span>
                    <div>
                      <div style="font-weight:700">${escapeHtml(m.name)} ${m.role === "admin" ? `<span class="pill">管理员</span>` : ""} ${board.viewer.memberId === m.id ? `<span class="pill tier">我</span>` : ""}</div>
                      <div style="font-size:11.5px;color:var(--text-muted)">${m.emailHint ? escapeHtml(m.emailHint) : "未绑定邮箱提示"} · ${formatRelativeAgo(m.lastSeenAt, now)}</div>
                    </div>
                  </div>
                </td>
                <td>
                  <span class="pill ${m.online ? "ok" : ""}">${m.online ? "● 在线" : "○ 离线"}</span>
                  ${acctBadge}
                </td>
                <td>
                  <div class="share-mini-bar">
                    <div style="height:100%;width:${Math.min(100, m.sharePct)}%;background:${escapeHtml(m.color)}"></div>
                  </div>
                  <strong>${m.sharePct.toFixed(1)}%</strong>
                </td>
                <td class="num">
                  <div><strong>${formatTokens(m.totalTokens)}</strong></div>
                  <div style="font-size:11.5px;color:var(--text-muted)">入 ${formatTokens(m.inputTokens)} / 出 ${formatTokens(m.outputTokens)} / 缓存 ${formatTokens(m.cacheReadTokens)}</div>
                </td>
                <td class="num">${m.steps.toLocaleString()}</td>
                <td class="num"><strong>${formatUsd(m.estUsd)}</strong></td>
                ${adminActions}
              </tr>
            `;
          })
          .join("");

  const modelsHtml =
    board.models.length === 0
      ? `<div style="color:var(--text-muted);font-size:13px;padding:12px 0">当前时间窗口内暂无模型调用记录</div>`
      : board.models
          .slice(0, 8)
          .map(
            (mod) => `
              <div style="margin-bottom:11px">
                <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:3px">
                  <span style="font-weight:600">${escapeHtml(mod.model)}</span>
                  <span style="color:var(--text-muted)">${formatTokens(mod.tokens)} · ${formatUsd(mod.estUsd)} (${mod.sharePct.toFixed(1)}%)</span>
                </div>
                <div style="height:6px;background:var(--surface-subtle);border-radius:999px;overflow:hidden">
                  <div style="height:100%;width:${Math.min(100, mod.sharePct)}%;background:${mod.family === "thirdParty" ? "var(--third-party)" : "var(--gemini)"}"></div>
                </div>
              </div>
            `,
          )
          .join("");

  const latestInviteHtml = state.latestInvite
    ? (() => {
        const joinCmd = `agy-board join "${state.latestInvite.inviteUri}"`;
        return `
          <div class="invite-box">
            <div style="font-weight:700;font-size:13.5px">
              🎉 已为「${escapeHtml(state.latestInvite.member.name)}」生成专属入组凭证${state.latestInvite.webUsername ? `（已同步开通网页登录账号：<code>${escapeHtml(state.latestInvite.webUsername)}</code>）` : ""}：
            </div>
            <div class="code-line">
              <code>${escapeHtml(joinCmd)}</code>
              <button class="btn btn-primary" style="padding:5px 11px;font-size:12px;flex-shrink:0" data-copy="${escapeHtml(joinCmd)}">一键复制入组命令</button>
            </div>
          </div>
        `;
      })()
    : "";

  const webUsersRowsHtml = state.webUsers
    .map(
      (u) => `
        <tr>
          <td><strong>${escapeHtml(u.username)}</strong> ${board.viewer.username === u.username ? `<span class="pill tier">当前登录</span>` : ""}</td>
          <td><span class="pill">${u.role === "admin" ? "管理员" : "家庭成员"}</span></td>
          <td>${u.memberName ? escapeHtml(u.memberName) : `<span style="color:var(--text-muted)">仅看板查看</span>`}</td>
          <td>
            ${
              board.viewer.username === u.username
                ? `<span style="font-size:12px;color:var(--text-muted)">使用上方「修改密码」</span>`
                : `<button class="btn btn-danger" style="padding:3px 8px;font-size:12px" data-action="delete-web-user" data-id="${escapeHtml(u.id)}" data-username="${escapeHtml(u.username)}">删除账号</button>`
            }
          </td>
        </tr>
      `,
    )
    .join("");

  const memberSelectOptions = board.members
    .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`)
    .join("");

  const adminPanelHtml = isAdmin
    ? `
      <div class="card" style="margin-top:20px">
        <div class="section-head">
          <h2>🛠️ 家庭成员与 CLI 邀请管理</h2>
          <form id="title-form" style="display:flex;gap:8px;align-items:center">
            <input type="text" name="boardTitle" value="${escapeHtml(board.boardTitle)}" placeholder="看板标题" style="padding:6px 10px;border-radius:8px;border:1px solid var(--border);background:var(--surface-subtle);color:var(--text);font-size:13px" />
            <button type="submit" class="btn" style="padding:6px 11px;font-size:12.5px">保存标题</button>
          </form>
        </div>
        <form id="invite-form" class="form-row">
          <div class="field">
            <label>成员昵称 *</label>
            <input type="text" name="name" required maxlength="40" placeholder="例如：小林" />
          </div>
          <div class="field">
            <label>绑定家庭组 Gmail（可选 · 仅存 SHA-256）</label>
            <input type="email" name="email" placeholder="member@gmail.com" />
          </div>
          <div class="field" style="max-width:150px">
            <label>角色</label>
            <select name="role">
              <option value="member" selected>成员 (member)</option>
              <option value="admin">管理员 (admin)</option>
            </select>
          </div>
          <div class="field">
            <label>网页登录用户名（可选）</label>
            <input type="text" name="webUsername" maxlength="32" placeholder="例如：xiaolin" />
          </div>
          <div class="field">
            <label>网页初始密码（可选，>=8位）</label>
            <input type="password" name="webPassword" minlength="8" maxlength="128" placeholder="留空则仅用 CLI open 登录" />
          </div>
          <button type="submit" class="btn btn-primary">创建成员并生成入组命令</button>
        </form>
        ${latestInviteHtml}
      </div>

      <div class="card" style="margin-top:16px">
        <div class="section-head">
          <h2>🔐 网页登录账号与密码管理</h2>
          <span style="font-size:12px;color:var(--text-muted)">输入已有用户名提交可直接重置该账号密码</span>
        </div>
        <form id="web-user-form" class="form-row" style="margin-bottom:14px">
          <div class="field">
            <label>登录用户名 *</label>
            <input type="text" name="username" required minlength="2" maxlength="32" placeholder="新用户名或待重置用户名" />
          </div>
          <div class="field">
            <label>新密码 *（至少 8 位）</label>
            <input type="password" name="password" required minlength="8" maxlength="128" placeholder="输入至少 8 位密码" />
          </div>
          <div class="field" style="max-width:150px">
            <label>权限角色</label>
            <select name="role">
              <option value="member" selected>成员只读看板</option>
              <option value="admin">管理员</option>
            </select>
          </div>
          <div class="field" style="max-width:180px">
            <label>关联成员（可选）</label>
            <select name="memberId">
              <option value="">不关联特定成员</option>
              ${memberSelectOptions}
            </select>
          </div>
          <button type="submit" class="btn btn-primary">新增 / 重置密码</button>
        </form>
        ${
          state.webUsers.length > 0
            ? `<div class="table-wrap">
                 <table>
                   <thead>
                     <tr>
                       <th>网页登录用户名</th>
                       <th>角色</th>
                       <th>关联家庭成员</th>
                       <th>操作</th>
                     </tr>
                   </thead>
                   <tbody>${webUsersRowsHtml}</tbody>
                 </table>
               </div>`
            : ""
        }
      </div>
    `
    : "";

  const passwordModalHtml = state.showPasswordModal
    ? `
      <div class="card" style="margin-bottom:20px;border-color:var(--accent)">
        <div class="section-head">
          <h2>🔒 修改当前账号 (${escapeHtml(board.viewer.username)}) 登录密码</h2>
          <button class="btn" data-action="toggle-password-modal">取消</button>
        </div>
        <form id="password-form" class="form-row">
          <div class="field">
            <label>当前密码 *</label>
            <input type="password" name="currentPassword" required autocomplete="current-password" />
          </div>
          <div class="field">
            <label>新密码 *（至少 8 位）</label>
            <input type="password" name="newPassword" required minlength="8" maxlength="128" autocomplete="new-password" />
          </div>
          <div class="field">
            <label>确认新密码 *</label>
            <input type="password" name="confirmPassword" required minlength="8" maxlength="128" autocomplete="new-password" />
          </div>
          <button type="submit" class="btn btn-primary">更新密码</button>
        </form>
      </div>
    `
    : "";

  const viewerLabel =
    board.viewer.username ||
    board.viewer.memberName ||
    (board.viewer.scope === "admin" ? "管理员" : "成员");

  return `
    <div class="container">
      <header class="topbar">
        <div class="brand">
          <div class="brand-logo">AG</div>
          <div>
            <h1>${escapeHtml(board.boardTitle)}</h1>
            <div class="brand-sub">
              <span>100% Google ToS 合规 · 无主号共享池单调共识</span>
              ${board.sharedQuota.planTier ? `<span class="pill tier">${escapeHtml(board.sharedQuota.planTier)}</span>` : ""}
              ${board.sharedQuota.observedAt ? `<span>额度更新于 ${formatRelativeAgo(board.sharedQuota.observedAt, now)}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="toolbar">
          <div class="seg-group">
            <button class="seg-btn ${state.period === "today" ? "active" : ""}" data-period="today">今日 (24h)</button>
            <button class="seg-btn ${state.period === "7d" ? "active" : ""}" data-period="7d">近 7 天</button>
            <button class="seg-btn ${state.period === "30d" ? "active" : ""}" data-period="30d">近 30 天</button>
          </div>
          <button class="btn" data-action="refresh" title="刷新实时看板">${state.loading ? "刷新中..." : "⟳ 刷新"}</button>
          <button class="btn" data-action="toggle-theme" title="切换亮/暗色主题">${state.theme === "dark" ? "☀ 亮色" : "☾ 暗色"}</button>
          ${board.viewer.username ? `<button class="btn" data-action="toggle-password-modal">🔒 修改密码</button>` : ""}
          <button class="btn" data-action="logout">退出 (${escapeHtml(viewerLabel)})</button>
        </div>
      </header>

      ${state.error ? `<div class="card" style="margin-bottom:16px;border-color:var(--danger);color:var(--danger)">⚠️ ${escapeHtml(state.error)}</div>` : ""}
      ${passwordModalHtml}
      ${!isAdmin && state.latestInvite ? latestInviteHtml : ""}

      <section class="kpi-grid">
        <div class="card">
          <div class="kpi-label">家庭组成员 (${periodLabel})</div>
          <div class="kpi-value">${board.summary.onlineCount} / ${board.summary.memberCount} <span style="font-size:13px;font-weight:500;color:var(--text-muted)">在线 (上限 6 人)</span></div>
          <div class="kpi-sub">账号密码保护已启用 · 邮箱零明文</div>
        </div>
        <div class="card">
          <div class="kpi-label">${periodLabel}总 Tokens</div>
          <div class="kpi-value">${formatTokens(board.summary.totalTokens)}</div>
          <div class="kpi-sub">累计 ${board.summary.totalSteps.toLocaleString()} 个计费对话步骤</div>
        </div>
        <div class="card">
          <div class="kpi-label">${periodLabel}参考 API 等值成本</div>
          <div class="kpi-value">${formatUsd(board.summary.totalUsd)}</div>
          <div class="kpi-sub">仅用于家庭组内部公平比例对账</div>
        </div>
      </section>

      <div class="section-head">
        <h2>⚡ 官方 4 大共享额度池实时余量与周期掉点分摊</h2>
        <span style="font-size:12px;color:var(--text-muted)">基于 <code>agy usage --json</code> + <code>statusLine</code> · ±10m 同周期单调共识</span>
      </div>
      <section class="pools-grid">
        ${board.sharedQuota.pools.map((p) => renderPoolCard(p, now)).join("")}
      </section>

      <section class="grid-2col">
        <div class="card">
          <div class="section-head">
            <h2>📈 用量与参考美金趋势</h2>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <div class="seg-group">
                <button class="seg-btn ${state.trendGranularity === "hourly" ? "active" : ""}" data-granularity="hourly">小时 (24h)</button>
                <button class="seg-btn ${state.trendGranularity === "daily" ? "active" : ""}" data-granularity="daily">日 (14d)</button>
                <button class="seg-btn ${state.trendGranularity === "weekly" ? "active" : ""}" data-granularity="weekly">周 (4w)</button>
              </div>
              <div class="seg-group">
                <button class="seg-btn ${state.trendMetric === "tokens" ? "active" : ""}" data-metric="tokens">Tokens</button>
                <button class="seg-btn ${state.trendMetric === "usd" ? "active" : ""}" data-metric="usd">参考 $USD</button>
              </div>
            </div>
          </div>
          ${renderTrendChart(trendSeries, state.trendMetric)}
          <div style="display:flex;gap:16px;margin-top:10px;font-size:12px;color:var(--text-muted)">
            <span><i class="dot" style="background:var(--gemini)"></i>Gemini 模型池</span>
            <span><i class="dot" style="background:var(--third-party)"></i>Claude & GPT 模型池</span>
          </div>
        </div>

        <div class="card">
          <div class="section-head">
            <h2>🧩 模型消耗分布 (${periodLabel})</h2>
          </div>
          ${modelsHtml}
        </div>
      </section>

      <section class="card">
        <div class="section-head">
          <h2>👥 家庭成员对账明细 (${periodLabel})</h2>
          <span style="font-size:12px;color:var(--text-muted)">单调只增保护已启用（清理本地旧会话不丢历史账）</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>成员</th>
                <th>在线与账号校验</th>
                <th>周期消耗占比</th>
                <th class="num">Tokens (入/出/缓存)</th>
                <th class="num">步骤数</th>
                <th class="num">参考等值美金</th>
                ${isAdmin ? `<th>管理</th>` : ""}
              </tr>
            </thead>
            <tbody>
              ${membersRowsHtml}
            </tbody>
          </table>
        </div>
      </section>

      ${adminPanelHtml}
    </div>
    ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ""}
  `;
}
