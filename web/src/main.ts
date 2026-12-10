import {
  changeOwnPassword,
  createMember,
  deleteWebUser,
  fetchAuthStatus,
  fetchBoard,
  fetchWebUsers,
  loginWithCredentials,
  logoutSession,
  refreshModelPricing,
  removeMember,
  rotateMemberToken,
  setupInitialAdmin,
  updateBoardSettings,
  updateMember,
  upsertWebUser,
} from "./api";
import { renderApp, type LangMode, type UiState } from "./render";
import "./styles.css";
import { applyTheme, detectInitialTheme } from "./theme";
import type {
  AdminTab,
  BoardPayload,
  BoardPeriod,
  GuideOsTab,
  SortField,
  SourceFilter,
  TrendGranularity,
} from "./types";

const root = document.getElementById("app")!;

function detectDefaultGuideOs(): GuideOsTab {
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("win")) return "win-x64";
  if (ua.includes("linux")) return "linux-x64";
  return "darwin-arm64";
}

function nowClockText(): string {
  return new Date().toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

const savedLang = (localStorage.getItem("agy-board-lang") as LangMode | null) || "zh";
const savedRefresh = Number(localStorage.getItem("agy-board-refresh-sec") ?? "30");

const state: UiState = {
  authStatus: null,
  board: null,
  webUsers: [],
  period: "today",
  sourceFilter: "all",
  trendGranularity: "hourly",
  sortBy: "share",
  expandedMembers: new Set<string>(),
  refreshSec: [0, 15, 30, 60].includes(savedRefresh) ? savedRefresh : 30,
  lastSyncedClock: "",
  hoveredTrendText: "",
  lang: savedLang === "en" ? "en" : "zh",
  theme: detectInitialTheme(),
  loading: false,
  error: null,
  useAdminKeyLogin: false,
  showManageModal: false,
  adminTab: "members",
  editingMemberId: null,
  showGuideModal: false,
  guideOs: detectDefaultGuideOs(),
  pendingConfirmKey: null,
  latestInvite: null,
  toast: null,
};

applyTheme(state.theme);

let confirmTimer: number | undefined;
function armPendingConfirm(key: string): boolean {
  if (state.pendingConfirmKey === key) {
    state.pendingConfirmKey = null;
    if (confirmTimer) window.clearTimeout(confirmTimer);
    return true;
  }
  state.pendingConfirmKey = key;
  paint();
  if (confirmTimer) window.clearTimeout(confirmTimer);
  confirmTimer = window.setTimeout(() => {
    state.pendingConfirmKey = null;
    paint();
  }, 3500);
  return false;
}

async function copyTextReliable(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

let toastTimer: number | undefined;
function showToast(msg: string): void {
  state.toast = msg;
  paint();
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    paint();
  }, 2800);
}

function paint(): void {
  root.innerHTML = renderApp(state);
}

let autoRefreshTimer: number | undefined;
function resetAutoRefreshTimer(): void {
  if (autoRefreshTimer) {
    window.clearInterval(autoRefreshTimer);
    autoRefreshTimer = undefined;
  }
  if (state.refreshSec > 0) {
    autoRefreshTimer = window.setInterval(() => {
      if (
        !document.hidden &&
        !state.loading &&
        state.authStatus?.authenticated &&
        !state.showManageModal &&
        !state.showGuideModal
      ) {
        void refreshAll(true);
      }
    }, state.refreshSec * 1000);
  }
}

async function refreshAll(silent = false): Promise<void> {
  state.loading = true;
  if (!silent) state.error = null;
  paint();
  try {
    const status = await fetchAuthStatus();
    state.authStatus = status;
    document.title = `${status.boardTitle} · agy-board`;

    if (!status.authenticated) {
      state.board = null;
      state.webUsers = [];
      return;
    }

    const [board, users] = await Promise.all([
      fetchBoard(state.period, state.sourceFilter),
      status.scope === "admin" ? fetchWebUsers().catch(() => []) : Promise.resolve([]),
    ]);
    state.board = board;
    state.webUsers = users;
    state.lastSyncedClock = nowClockText();
    document.title = `${board.boardTitle} · agy-board`;
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 401) {
      if (state.authStatus) state.authStatus.authenticated = false;
      state.board = null;
    } else {
      state.error = err instanceof Error ? err.message : String(err);
    }
  } finally {
    state.loading = false;
    paint();
  }
}

function exportBoardCsv(board: BoardPayload): void {
  const header = [
    "Member",
    "Role",
    "AccountStatus",
    "EmailHint",
    "UsageSharePct",
    "WeeklyDropSharePct",
    "WeeklyDropPool",
    "TotalTokens",
    "InputTokens",
    "OutputTokens",
    "CacheReadTokens",
    "ThinkingTokens",
    "CacheHitPct",
    "Steps",
    "EstUsd",
    "TopModel",
  ];
  const esc = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const lines = [
    header.join(","),
    ...board.members.map((m) =>
      [
        esc(m.name),
        esc(m.role),
        esc(m.accountStatus),
        esc(m.emailHint || ""),
        m.sharePct.toFixed(1),
        m.weeklyPoolDropSharePct.toFixed(1),
        esc(m.weeklyPoolSource ?? ""),
        m.totalTokens,
        m.inputTokens,
        m.outputTokens,
        m.cacheReadTokens,
        m.thinkingTokens,
        m.cacheHitPct.toFixed(1),
        m.steps,
        m.estUsd.toFixed(4),
        esc(m.topModel?.label || ""),
      ].join(","),
    ),
  ];
  const blob = new Blob([`\uFEFF${lines.join("\r\n")}\r\n`], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `agy-board-${board.period}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Chart hover tooltip delegation (zero full re-render on mouseover!)
root.addEventListener("mouseover", (ev) => {
  const g = (ev.target as Element).closest?.("[data-chart-tip]") as HTMLElement | null;
  const tipEl = document.getElementById("chart-hover-tip");
  if (g && tipEl) {
    const text = g.getAttribute("data-chart-tip") || "";
    state.hoveredTrendText = text;
    tipEl.textContent = text;
    tipEl.style.display = text ? "" : "none";
  }
});

root.addEventListener("mouseout", (ev) => {
  const g = (ev.target as Element).closest?.("[data-chart-tip]");
  if (g) {
    const tipEl = document.getElementById("chart-hover-tip");
    state.hoveredTrendText = "";
    if (tipEl) tipEl.style.display = "none";
  }
});

root.addEventListener("change", (ev) => {
  const sel = ev.target as HTMLSelectElement;
  if (sel.id === "refresh-interval-select") {
    state.refreshSec = Number(sel.value) || 0;
    localStorage.setItem("agy-board-refresh-sec", String(state.refreshSec));
    resetAutoRefreshTimer();
    paint();
  }
});

root.addEventListener("click", async (ev) => {
  const el = ev.target instanceof Element ? ev.target : null;
  if (!el) return;

  const overlayEl = el.closest<HTMLElement>("[data-overlay-close]");
  if (overlayEl && el === overlayEl) {
    if (overlayEl.dataset.overlayClose === "guide") state.showGuideModal = false;
    if (overlayEl.dataset.overlayClose === "manage") {
      state.showManageModal = false;
      state.editingMemberId = null;
    }
    state.pendingConfirmKey = null;
    paint();
    return;
  }

  const target = el.closest<HTMLElement>(
    "[data-period],[data-source],[data-granularity],[data-sort],[data-toggle-member],[data-admin-tab],[data-guide-os],[data-action],[data-copy]",
  );
  if (!target) return;

  if (target.dataset.period) {
    state.period = target.dataset.period as BoardPeriod;
    await refreshAll();
    return;
  }

  if (target.dataset.source) {
    state.sourceFilter = target.dataset.source as SourceFilter;
    await refreshAll();
    return;
  }

  if (target.dataset.granularity) {
    state.trendGranularity = target.dataset.granularity as TrendGranularity;
    paint();
    return;
  }

  if (target.dataset.sort) {
    state.sortBy = target.dataset.sort as SortField;
    paint();
    return;
  }

  if (target.dataset.toggleMember) {
    const id = target.dataset.toggleMember;
    if (state.expandedMembers.has(id)) state.expandedMembers.delete(id);
    else state.expandedMembers.add(id);
    paint();
    return;
  }

  if (target.dataset.adminTab) {
    state.adminTab = target.dataset.adminTab as AdminTab;
    state.pendingConfirmKey = null;
    paint();
    return;
  }

  if (target.dataset.guideOs) {
    state.guideOs = target.dataset.guideOs as GuideOsTab;
    paint();
    return;
  }

  if (target.dataset.copy) {
    const ok = await copyTextReliable(target.dataset.copy);
    showToast(
      ok
        ? state.lang === "en"
          ? "Copied to clipboard"
          : "✅ 已复制到剪贴板"
        : "请手动选中命令复制",
    );
    return;
  }

  const action = target.dataset.action;
  if (action === "refresh") {
    await refreshAll();
  } else if (action === "toggle-theme") {
    state.theme = state.theme === "dark" ? "light" : "dark";
    applyTheme(state.theme);
    paint();
  } else if (action === "toggle-lang") {
    state.lang = state.lang === "zh" ? "en" : "zh";
    localStorage.setItem("agy-board-lang", state.lang);
    paint();
  } else if (action === "export-csv") {
    if (state.board) {
      exportBoardCsv(state.board);
      showToast(state.lang === "en" ? "CSV exported" : "✅ 已导出对账 CSV");
    }
  } else if (action === "open-guide") {
    state.showGuideModal = true;
    paint();
  } else if (action === "close-guide") {
    state.showGuideModal = false;
    paint();
  } else if (action === "open-manage") {
    state.showManageModal = true;
    if (state.board?.viewer.scope !== "admin") state.adminTab = "password";
    paint();
  } else if (action === "close-manage") {
    state.showManageModal = false;
    state.editingMemberId = null;
    state.pendingConfirmKey = null;
    paint();
  } else if (action === "jump-edit-member" && target.dataset.id) {
    state.showManageModal = true;
    state.adminTab = "members";
    state.editingMemberId = target.dataset.id;
    state.pendingConfirmKey = null;
    paint();
  } else if (action === "toggle-edit-member" && target.dataset.id) {
    state.editingMemberId = state.editingMemberId === target.dataset.id ? null : target.dataset.id;
    state.pendingConfirmKey = null;
    paint();
  } else if (action === "cancel-edit-member") {
    state.editingMemberId = null;
    paint();
  } else if (action === "reset-member-quota" && target.dataset.id) {
    try {
      await updateMember(target.dataset.id, { quotaPct: null });
      state.editingMemberId = null;
      showToast(state.lang === "en" ? "✅ Quota reset to auto equal" : "✅ 已恢复自动均分配额");
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (action === "dismiss-invite") {
    state.latestInvite = null;
    paint();
  } else if (action === "toggle-adminkey-mode") {
    state.useAdminKeyLogin = !state.useAdminKeyLogin;
    state.error = null;
    paint();
  } else if (action === "logout") {
    await logoutSession();
    state.board = null;
    state.webUsers = [];
    state.latestInvite = null;
    state.showManageModal = false;
    state.pendingConfirmKey = null;
    showToast("已安全退出登录");
    await refreshAll();
  } else if (action === "rotate-token" && target.dataset.id) {
    try {
      const res = await rotateMemberToken(target.dataset.id);
      const member = state.board?.members.find((m) => m.id === target.dataset.id);
      state.latestInvite = {
        ok: true,
        boardTitle: state.board?.boardTitle || "",
        member: {
          id: target.dataset.id,
          name: member?.name || "成员",
          role: member?.role || "member",
          color: member?.color || "#f54e00",
          expectedEmailHash: null,
          emailHint: member?.emailHint || null,
        },
        token: res.token,
        inviteUri: res.inviteUri,
      };
      showToast("✅ 已重置该成员邀请码");
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (action === "remove-member" && target.dataset.id) {
    const name = target.dataset.name || "该成员";
    if (!armPendingConfirm(`member:${target.dataset.id}`)) return;
    try {
      await removeMember(target.dataset.id);
      showToast(`已移除成员「${name}」`);
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (action === "refresh-pricing") {
    try {
      showToast(state.lang === "en" ? "Syncing model pricing..." : "正在拉取最新模型定价...");
      const res = await refreshModelPricing();
      showToast(
        state.lang === "en"
          ? `✅ Synced ${res.modelCount} models from OpenRouter`
          : `✅ 已从 OpenRouter 同步 ${res.modelCount} 个模型最新定价`,
      );
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (action === "delete-web-user" && target.dataset.id) {
    const uname = target.dataset.username || "该账号";
    if (!armPendingConfirm(`user:${target.dataset.id}`)) return;
    try {
      await deleteWebUser(target.dataset.id);
      showToast(`已删除网页登录账号「${uname}」`);
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  }
});

root.addEventListener("submit", async (ev) => {
  const form = ev.target as HTMLFormElement;

  if (form.id === "setup-form") {
    ev.preventDefault();
    const fd = new FormData(form);
    const username = String(fd.get("username") || "").trim();
    const password = String(fd.get("password") || "");
    const confirmPassword = String(fd.get("confirmPassword") || "");
    const boardTitle = String(fd.get("boardTitle") || "").trim();
    const memberName = String(fd.get("memberName") || "").trim();
    const email = String(fd.get("email") || "").trim();
    const adminKey = String(fd.get("adminKey") || "").trim();

    if (password !== confirmPassword) {
      state.error = "两次输入的密码不一致";
      paint();
      return;
    }

    try {
      state.error = null;
      const res = await setupInitialAdmin({
        username,
        password,
        ...(boardTitle ? { boardTitle } : {}),
        ...(memberName ? { memberName } : {}),
        ...(email ? { email } : {}),
        ...(adminKey ? { adminKey } : {}),
      });
      if (res.member && res.token && res.inviteUri) {
        state.latestInvite = {
          ok: true,
          boardTitle: res.boardTitle,
          member: res.member,
          webUsername: res.username,
          token: res.token,
          inviteUri: res.inviteUri,
        };
      }
      showToast(`✅ 管理员账号「${res.username}」创建成功`);
      await refreshAll();
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
      paint();
    }
  } else if (form.id === "login-form") {
    ev.preventDefault();
    const fd = new FormData(form);
    const username = String(fd.get("username") || "").trim();
    const password = String(fd.get("password") || "");
    const adminKey = String(fd.get("adminKey") || "").trim();

    try {
      state.error = null;
      await loginWithCredentials(adminKey ? { adminKey } : { username, password });
      showToast("✅ 登录成功");
      await refreshAll();
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
      paint();
    }
  } else if (form.id === "password-form") {
    ev.preventDefault();
    const fd = new FormData(form);
    const currentPassword = String(fd.get("currentPassword") || "");
    const newPassword = String(fd.get("newPassword") || "");
    const confirmPassword = String(fd.get("confirmPassword") || "");

    if (newPassword !== confirmPassword) {
      showToast("❌ 两次输入的新密码不一致");
      return;
    }

    try {
      await changeOwnPassword({ currentPassword, newPassword });
      form.reset();
      showToast("✅ 密码修改成功，旧登录会话已自动失效");
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (form.id === "invite-form") {
    ev.preventDefault();
    const fd = new FormData(form);
    const name = String(fd.get("name") || "").trim();
    const email = String(fd.get("email") || "").trim();
    const role = String(fd.get("role") || "member") === "admin" ? "admin" : "member";
    const rawQuota = String(fd.get("quotaPct") || "").trim();
    const quotaPct = rawQuota ? Number(rawQuota) : undefined;
    const webUsername = String(fd.get("webUsername") || "").trim();
    const webPassword = String(fd.get("webPassword") || "");
    if (!name) return;
    if ((webUsername && !webPassword) || (!webUsername && webPassword)) {
      showToast("❌ 如需开通网页登录，请同时填写网页用户名和初始密码");
      return;
    }
    try {
      const created = await createMember({
        name,
        ...(email ? { email } : {}),
        role,
        ...(quotaPct && Number.isFinite(quotaPct) && quotaPct > 0 ? { quotaPct } : {}),
        ...(webUsername && webPassword ? { webUsername, webPassword } : {}),
      });
      state.latestInvite = created;
      form.reset();
      showToast(`✅ 已创建成员「${created.member.name}」`);
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (form.id === "web-user-form") {
    ev.preventDefault();
    const fd = new FormData(form);
    const username = String(fd.get("username") || "").trim();
    const password = String(fd.get("password") || "");
    const role = String(fd.get("role") || "member") === "admin" ? "admin" : "member";
    const memberId = String(fd.get("memberId") || "").trim();
    if (!username || !password) return;
    try {
      const res = await upsertWebUser({
        username,
        password,
        role,
        ...(memberId ? { memberId } : {}),
      });
      form.reset();
      showToast(
        res.updated
          ? `✅ 已重置账号「${res.username}」的登录密码`
          : `✅ 已新增网页登录账号「${res.username}」`,
      );
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (form.dataset.editMemberId) {
    ev.preventDefault();
    const memberId = form.dataset.editMemberId;
    const fd = new FormData(form);
    const name = String(fd.get("name") || "").trim();
    const role = String(fd.get("role") || "member") === "admin" ? "admin" : "member";
    const rawQuota = String(fd.get("quotaPct") || "").trim();
    const quotaPct = rawQuota === "" ? null : Number(rawQuota);
    const email = String(fd.get("email") || "").trim();
    const clearEmail = fd.get("clearEmail") === "1";

    if (!name) {
      showToast("❌ 成员昵称不能为空");
      return;
    }
    if (quotaPct !== null && (!Number.isFinite(quotaPct) || quotaPct < 1 || quotaPct > 100)) {
      showToast("❌ 配额比例需在 1% ~ 100% 之间，或留空恢复自动均分");
      return;
    }

    try {
      await updateMember(memberId, {
        name,
        role,
        quotaPct,
        ...(clearEmail ? { clearEmail: true } : email ? { email } : {}),
      });
      state.editingMemberId = null;
      showToast(state.lang === "en" ? "✅ Member updated" : `✅ 已更新成员「${name}」配额与设置`);
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (form.id === "title-form") {
    ev.preventDefault();
    const fd = new FormData(form);
    const title = String(fd.get("boardTitle") || "").trim();
    const rawTracking = String(fd.get("trackingStartLocal") || "").trim();
    const purgeBeforeTrackingStart = fd.get("purgeBeforeTrackingStart") === "1";
    if (!title) return;
    let trackingStartAt: number | null = null;
    if (rawTracking) {
      const parsed = new Date(rawTracking).getTime();
      if (!Number.isFinite(parsed)) {
        showToast("❌ 无效的起算时间格式");
        return;
      }
      trackingStartAt = parsed;
    }
    try {
      const res = await updateBoardSettings({
        boardTitle: title,
        trackingStartAt,
        purgeBeforeTrackingStart,
      });
      showToast(
        res.purgedBuckets > 0
          ? `✅ 设置已保存，已清理 ${res.purgedBuckets} 个旧历史小时桶`
          : "✅ 看板设置已保存",
      );
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && (state.showGuideModal || state.showManageModal)) {
    state.showGuideModal = false;
    state.showManageModal = false;
    state.editingMemberId = null;
    paint();
  }
});

resetAutoRefreshTimer();
void refreshAll();
