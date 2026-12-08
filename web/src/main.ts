import {
  changeOwnPassword,
  createMember,
  deleteWebUser,
  fetchAuthStatus,
  fetchBoard,
  fetchWebUsers,
  loginWithCredentials,
  logoutSession,
  removeMember,
  rotateMemberToken,
  setupInitialAdmin,
  updateBoardTitle,
  upsertWebUser,
} from "./api";
import { renderApp, type UiState } from "./render";
import "./styles.css";
import { applyTheme, detectInitialTheme } from "./theme";
import type { BoardPeriod, TrendGranularity } from "./types";

const root = document.getElementById("app")!;

const state: UiState = {
  authStatus: null,
  board: null,
  webUsers: [],
  period: "today",
  trendGranularity: "hourly",
  trendMetric: "tokens",
  theme: detectInitialTheme(),
  loading: false,
  error: null,
  useAdminKeyLogin: false,
  showPasswordModal: false,
  latestInvite: null,
  toast: null,
};

applyTheme(state.theme);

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

async function refreshAll(): Promise<void> {
  state.loading = true;
  state.error = null;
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
      fetchBoard(state.period),
      status.scope === "admin" ? fetchWebUsers().catch(() => []) : Promise.resolve([]),
    ]);
    state.board = board;
    state.webUsers = users;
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

root.addEventListener("click", async (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLElement>(
    "[data-period],[data-granularity],[data-metric],[data-action],[data-copy]",
  );
  if (!target) return;

  if (target.dataset.period) {
    state.period = target.dataset.period as BoardPeriod;
    await refreshAll();
    return;
  }

  if (target.dataset.granularity) {
    state.trendGranularity = target.dataset.granularity as TrendGranularity;
    paint();
    return;
  }

  if (target.dataset.metric) {
    state.trendMetric = target.dataset.metric as "tokens" | "usd";
    paint();
    return;
  }

  if (target.dataset.copy) {
    const text = target.dataset.copy;
    try {
      await navigator.clipboard.writeText(text);
      showToast("✅ 已复制一键入组命令到剪贴板");
    } catch {
      showToast("请手动选中命令复制");
    }
    return;
  }

  const action = target.dataset.action;
  if (action === "refresh") {
    await refreshAll();
  } else if (action === "toggle-theme") {
    state.theme = state.theme === "dark" ? "light" : "dark";
    applyTheme(state.theme);
    paint();
  } else if (action === "toggle-adminkey-mode") {
    state.useAdminKeyLogin = !state.useAdminKeyLogin;
    state.error = null;
    paint();
  } else if (action === "toggle-password-modal") {
    state.showPasswordModal = !state.showPasswordModal;
    paint();
  } else if (action === "logout") {
    await logoutSession();
    state.board = null;
    state.webUsers = [];
    state.latestInvite = null;
    state.showPasswordModal = false;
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
          color: member?.color || "#3b82f6",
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
    if (!window.confirm(`确定要移除成员「${name}」及其关联网页会话吗？`)) return;
    try {
      await removeMember(target.dataset.id);
      showToast(`已移除成员「${name}」`);
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (action === "delete-web-user" && target.dataset.id) {
    const uname = target.dataset.username || "该账号";
    if (!window.confirm(`确定要删除网页登录账号「${uname}」吗？`)) return;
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
      await loginWithCredentials(
        adminKey ? { adminKey } : { username, password },
      );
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
      state.showPasswordModal = false;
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
  } else if (form.id === "title-form") {
    ev.preventDefault();
    const fd = new FormData(form);
    const title = String(fd.get("boardTitle") || "").trim();
    if (!title) return;
    try {
      await updateBoardTitle(title);
      showToast("✅ 已更新看板标题");
      await refreshAll();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  }
});

void refreshAll();
window.setInterval(() => {
  if (!document.hidden && !state.loading && state.authStatus?.authenticated) {
    void refreshAll();
  }
}, 60_000);
