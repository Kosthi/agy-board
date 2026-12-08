import {
  createMember,
  fetchBoard,
  loginWithSecret,
  logoutSession,
  removeMember,
  rotateMemberToken,
  updateBoardTitle,
} from "./api";
import { renderApp, type UiState } from "./render";
import "./styles.css";
import { applyTheme, detectInitialTheme } from "./theme";
import type { BoardPeriod, TrendGranularity } from "./types";

const root = document.getElementById("app")!;

const state: UiState = {
  board: null,
  period: "today",
  trendGranularity: "hourly",
  trendMetric: "tokens",
  theme: detectInitialTheme(),
  loading: false,
  error: null,
  showLoginModal: false,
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
  }, 2600);
}

function paint(): void {
  root.innerHTML = renderApp(state);
}

async function refreshBoard(): Promise<void> {
  state.loading = true;
  state.error = null;
  paint();
  try {
    state.board = await fetchBoard(state.period);
    document.title = `${state.board.boardTitle} · agy-board`;
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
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
    await refreshBoard();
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
    await refreshBoard();
  } else if (action === "toggle-theme") {
    state.theme = state.theme === "dark" ? "light" : "dark";
    applyTheme(state.theme);
    paint();
  } else if (action === "toggle-login") {
    state.showLoginModal = !state.showLoginModal;
    paint();
  } else if (action === "logout") {
    await logoutSession();
    state.latestInvite = null;
    showToast("已退出登录会话");
    await refreshBoard();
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
    if (!window.confirm(`确定要移除成员「${name}」吗？`)) return;
    try {
      await removeMember(target.dataset.id);
      showToast(`已移除成员「${name}」`);
      await refreshBoard();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  }
});

root.addEventListener("submit", async (ev) => {
  const form = ev.target as HTMLFormElement;
  if (form.id === "login-form") {
    ev.preventDefault();
    const fd = new FormData(form);
    const secret = String(fd.get("secret") || "");
    try {
      await loginWithSecret(secret);
      state.showLoginModal = false;
      showToast("✅ 登录成功");
      await refreshBoard();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (form.id === "invite-form") {
    ev.preventDefault();
    const fd = new FormData(form);
    const name = String(fd.get("name") || "").trim();
    const email = String(fd.get("email") || "").trim();
    const role = String(fd.get("role") || "member") === "admin" ? "admin" : "member";
    if (!name) return;
    try {
      const created = await createMember({
        name,
        ...(email ? { email } : {}),
        role,
      });
      state.latestInvite = created;
      form.reset();
      showToast(`✅ 已创建成员「${created.member.name}」`);
      await refreshBoard();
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
      await refreshBoard();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  }
});

void refreshBoard();
window.setInterval(() => {
  if (!document.hidden && !state.loading) {
    void refreshBoard();
  }
}, 60_000);
