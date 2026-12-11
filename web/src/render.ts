import type { ThemeMode } from "./theme";
import type {
  AdminTab,
  AuthStatusPayload,
  BoardMemberSummary,
  BoardPayload,
  BoardPeriod,
  CreateMemberResponse,
  GuideOsTab,
  MissingSyncMember,
  SharedPoolStatus,
  SortField,
  SourceFilter,
  TrendGranularity,
  TrendPoint,
  WebUserSummary,
} from "./types";

export type LangMode = "zh" | "en";

export interface UiState {
  authStatus: AuthStatusPayload | null;
  board: BoardPayload | null;
  webUsers: WebUserSummary[];
  period: BoardPeriod;
  sourceFilter: SourceFilter;
  trendGranularity: TrendGranularity;
  sortBy: SortField;
  expandedMembers: Set<string>;
  refreshSec: number;
  lastSyncedClock: string;
  hoveredTrendText: string;
  lang: LangMode;
  theme: ThemeMode;
  loading: boolean;
  error: string | null;
  useAdminKeyLogin: boolean;
  showManageModal: boolean;
  adminTab: AdminTab;
  editingMemberId: string | null;
  showGuideModal: boolean;
  guideOs: GuideOsTab;
  pendingConfirmKey: string | null;
  latestInvite: CreateMemberResponse | null;
  toast: string | null;
}

const BRAND_MARK_SVG = `<svg viewBox="0 0 32 32" fill="none" aria-hidden="true"><rect x="0.75" y="0.75" width="30.5" height="30.5" rx="7.5" fill="#26251e" stroke="#454339" stroke-width="1.5"/><path d="M9.2 22.8L16 8.2L22.8 22.8" stroke="#f7f7f4" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="16" cy="20.4" r="2.7" fill="#f54e00"/></svg>`;

const REFRESH_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7"/><path d="M13.5 2v2.6h-2.6"/></svg>`;

const GITHUB_ICON_SVG = `<svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0.2a7.8 7.8 0 0 0-2.47 15.2c.39.07.53-.17.53-.38v-1.33c-2.17.47-2.63-1.05-2.63-1.05-.35-.9-.87-1.14-.87-1.14-.71-.49.05-.48.05-.48.79.06 1.2.81 1.2.81.7 1.2 1.83.85 2.28.65.07-.51.27-.85.5-1.05-1.73-.2-3.55-.87-3.55-3.85 0-.85.3-1.55.8-2.1-.08-.2-.35-.99.08-2.07 0 0 .65-.21 2.15.8a7.44 7.44 0 0 1 3.92 0c1.5-1.01 2.15-.8 2.15-.8.43 1.08.16 1.87.08 2.07.5.55.8 1.25.8 2.1 0 2.99-1.82 3.65-3.56 3.85.28.24.53.72.53 1.45v2.15c0 .21.14.46.54.38A7.8 7.8 0 0 0 8 0.2Z"/></svg>`;

const MODEL_COLORS = ["#f54e00", "#1f8a65", "#3b82f6", "#8b5cf6", "#c08532", "#cf2d56"];

export function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatTokens(n: number): string {
  const v = Number(n) || 0;
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

export function formatUsd(n: number): string {
  return `$${(Number(n) || 0).toFixed(2)}`;
}

export function formatShortCd(resetAt: number | null, now: number): string {
  if (!resetAt || resetAt <= now) return "";
  const mins = Math.ceil((resetAt - now) / 60_000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h < 24) return m > 0 ? `${h}h${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh > 0 ? `${d}d${rh}h` : `${d}d`;
}

function formatResetClockHint(resetAt: number | null, includeDate: boolean): string {
  if (!resetAt) return "";
  const d = new Date(resetAt);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (!includeDate) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `${mo}/${da} ${hh}:${mm}`;
}

/** A member who synced this recently is probably mid-session and will sync again soon. */
const RECENTLY_ACTIVE_MS = 30 * 60_000;

/**
 * Who the sync check still waits for, grouped by what is likely going on: active recently (a sync
 * should follow soon), quiet for a while (if they have not used it since, none of their usage is
 * missing), and never synced.
 */
function describePendingSync(missing: MissingSyncMember[], now: number, zh: boolean): string {
  const lang = zh ? "zh" : "en";
  const name = (d: MissingSyncMember, withAge: boolean) => {
    const notes = [
      d.devices.map((x) => `${x.platform} ${x.tag}`).join(zh ? "、" : ", "),
      withAge ? formatRelativeAgo(d.lastSeenAt, now, lang) : "",
    ].filter(Boolean);
    if (notes.length === 0) return d.memberName;
    return zh ? `${d.memberName}（${notes.join(" · ")}）` : `${d.memberName} (${notes.join(" · ")})`;
  };
  const names = (ds: MissingSyncMember[], withAge: boolean) => {
    const shown = ds.slice(0, 3).map((d) => name(d, withAge)).join(zh ? "、" : ", ");
    return ds.length > 3 ? (zh ? `${shown} 等 ${ds.length} 人` : `${shown} +${ds.length - 3}`) : shown;
  };
  // Chinese text keeps a space after a Latin name, but none after a full-width bracket
  const gap = (s: string) => (s.endsWith("）") ? "" : " ");
  const recent = missing.filter((d) => d.lastSeenAt !== null && now - d.lastSeenAt < RECENTLY_ACTIVE_MS);
  const quiet = missing.filter((d) => d.lastSeenAt !== null && now - d.lastSeenAt >= RECENTLY_ACTIVE_MS);
  const never = missing.filter((d) => d.lastSeenAt === null);
  const parts: string[] = [];
  if (recent.length > 0) {
    const s = names(recent, false);
    parts.push(zh ? `${s}${gap(s)}刚活跃过，等待同步` : `Waiting for ${s}, active recently`);
  }
  if (quiet.length > 0) {
    const s = names(quiet, true);
    parts.push(
      zh
        ? `${s}${gap(s)}有一段时间没同步，如果之后没再用，就没有漏掉的用量`
        : `${s} not synced for a while — if unused since, none of their usage is missing`,
    );
  }
  if (never.length > 0) {
    const s = names(never, false);
    parts.push(zh ? `${s}${gap(s)}还没同步过` : `${s} never synced`);
  }
  if (parts.length === 0) return zh ? "等待成员同步" : "Waiting for members to sync";
  // Names keep their own case: only the "Waiting for" group starts with a fixed word
  return parts.join(zh ? "；" : "; ");
}

/** "Gemini 周" / "Claude 5h" style pool name for inline notes. */
function poolShortLabel(p: SharedPoolStatus, zh: boolean): string {
  return `${p.family === "gemini" ? "Gemini" : "Claude"} ${p.window === "5h" ? "5h" : zh ? "周" : "Wk"}`;
}

/** A pin saved over the allowed total is shown scaled down; the admin should still see the value they set. */
function isScaledPin(m: BoardMemberSummary): boolean {
  return m.isCustomQuota && m.customQuotaPct !== null && Math.abs(m.customQuotaPct - m.allocatedPct) >= 0.05;
}

/** "限额 25% (指定)" / "限额 50%（指定 60%，已缩放）" / "限额 33.3%" for the member table. */
function formatCapLabel(m: BoardMemberSummary, zh: boolean): string {
  const cap = `${zh ? "限额" : "Cap"} ${Number(m.allocatedPct.toFixed(1))}%`;
  if (!m.isCustomQuota) return cap;
  if (isScaledPin(m)) {
    const pinned = Number((m.customQuotaPct ?? 0).toFixed(1));
    return `${cap}${zh ? `（指定 ${pinned}%，已缩放）` : ` (pinned ${pinned}%, scaled)`}`;
  }
  return `${cap}${zh ? " (指定)" : " (pin)"}`;
}

/** Which weekly pool a member's estimate comes from: "Gemini 周" / "Claude 周" (empty when both are 0). */
function weeklySourceLabel(m: BoardMemberSummary, zh: boolean): string {
  if (!m.weeklyPoolSource) return "";
  return `${m.weeklyPoolSource === "3p-weekly" ? "Claude" : "Gemini"} ${zh ? "周" : "Wk"}`;
}

export function formatRelativeAgo(ts: number | null, now: number, lang: LangMode): string {
  if (!ts) return lang === "en" ? "never" : "从未同步";
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 60) return lang === "en" ? "just now" : "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return lang === "en" ? `${min}m ago` : `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return lang === "en" ? `${hr}h ago` : `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  return lang === "en" ? `${day}d ago` : `${day} 天前`;
}

function quotaTone(pct: number | null): "ok" | "warn" | "over" {
  if (pct === null) return "ok";
  if (pct <= 10) return "over";
  if (pct <= 25) return "warn";
  return "ok";
}

function renderQuotaMiniCell(
  prefix: string,
  pool: SharedPoolStatus | undefined,
  now: number,
): string {
  const pct = pool?.remainingPct ?? null;
  const cd = formatShortCd(pool?.resetAt ?? null, now);
  const tone = quotaTone(pct);
  const pctStr = pct !== null ? `${Math.round(pct)}%` : "—";
  const widthPct = pct !== null ? Math.max(2, Math.min(100, pct)) : 0;
  const dropHint = pool?.partialCycle && (pool.consumedPct ?? 0) > 0.1
    ? ` (本周期已用 ${(pool.consumedPct ?? 0).toFixed(1)}%，${
        pool.baselineObservedAt === null
          ? "待起算后读数"
          : pool.dropPct
            ? `起算后掉点 -${pool.dropPct.toFixed(1)}%`
            : "起算后未掉点"
      })`
    : pool?.dropPct
      ? ` (周期掉点 -${pool.dropPct.toFixed(1)}%)`
      : "";
  return `
    <div class="mq-cell" title="${escapeHtml(pool?.label || prefix)} · ${pct !== null ? `${pct.toFixed(1)}%` : "未采集"}${dropHint}">
      <div class="mq-cell-top">
        <span>${escapeHtml(prefix)}${cd ? ` ${escapeHtml(cd)}` : ""}</span>
        <span class="mq-pct ${tone}">${pctStr}</span>
      </div>
      <div class="mq-track">
        <div class="mq-fill ${tone}" style="width:${widthPct}%"></div>
      </div>
    </div>
  `;
}

function renderRhythmSvgChart(
  points: readonly TrendPoint[],
  members: readonly BoardMemberSummary[],
): string {
  const W = 560;
  const H = 148;
  const padL = 34;
  const padR = 8;
  const padT = 10;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const colorMap = new Map(members.map((m) => [m.id, m.color]));
  const nameMap = new Map(members.map((m) => [m.id, m.name]));
  const maxTokens = Math.max(...points.map((p) => p.tokens), 1);

  const n = Math.max(1, points.length);
  const slotW = plotW / n;
  const barW = Math.max(6, Math.min(22, slotW * 0.66));

  const gridLines = [0, 0.5, 1]
    .map((frac) => {
      const y = (padT + plotH * (1 - frac)).toFixed(1);
      const lbl = `${Math.round(frac * 100)}%`;
      return `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--hairline)" stroke-dasharray="${frac === 0 ? "none" : "3 3"}" stroke-width="1" />
        <text x="${padL - 6}" y="${Number(y) + 3.5}" text-anchor="end" font-size="9.5" fill="var(--muted)" class="mono">${lbl}</text>
      `;
    })
    .join("");

  const labelStep = n > 16 ? 4 : n > 10 ? 2 : 1;

  const barsSvg = points
    .map((p, idx) => {
      const cx = padL + idx * slotW + slotW / 2;
      const x = cx - barW / 2;
      let curBottom = padT + plotH;

      const slices =
        p.byMember.length > 0
          ? [...p.byMember].sort((a, b) => b.tokens - a.tokens)
          : p.tokens > 0
            ? [{ memberId: "", tokens: p.tokens, estUsd: p.estUsd }]
            : [];

      const rects = slices
        .map((s) => {
          const h = Math.max(1.5, (s.tokens / maxTokens) * plotH);
          const y = curBottom - h;
          curBottom = y;
          const fill = colorMap.get(s.memberId) || "var(--primary)";
          return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${escapeHtml(fill)}" />`;
        })
        .join("");

      const topBreakdown = slices
        .slice(0, 3)
        .map((s) => {
          const nm = nameMap.get(s.memberId) || "Family";
          const pct = p.tokens > 0 ? Math.round((s.tokens / p.tokens) * 100) : 0;
          return `${nm} ${pct}%`;
        })
        .join(" · ");
      const tipText =
        p.tokens > 0
          ? `${p.label} · ${formatUsd(p.estUsd)} · ${formatTokens(p.tokens)}${topBreakdown ? ` · ${topBreakdown}` : ""}`
          : `${p.label} · $0.00 · 0 Tokens`;

      const showLbl = idx % labelStep === 0 || idx === n - 1;
      const xAxisText = showLbl
        ? `<text x="${cx.toFixed(1)}" y="${H - 5}" text-anchor="middle" font-size="9.5" fill="var(--muted)" class="mono">${escapeHtml(p.label)}</text>`
        : "";

      return `
        <g class="h-bar-g" data-chart-tip="${escapeHtml(tipText)}" style="cursor:pointer">
          <rect x="${(padL + idx * slotW).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent" />
          ${rects}
          ${xAxisText}
        </g>
      `;
    })
    .join("");

  return `
    <svg class="svg-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      ${gridLines}
      ${barsSvg}
    </svg>
  `;
}

function renderExpandedMemberDetail(
  m: BoardMemberSummary,
  board: BoardPayload,
  now: number,
  zh: boolean,
): string {
  // Col 1: 4 shared pools attribution + reconciliation + Token KV grid
  const poolRows = board.sharedQuota.pools
    .map((p) => {
      const sh = p.memberShares.find((s) => s.memberId === m.id);
      const uPct = sh?.usageSharePct ?? 0;
      const dPct = sh?.attributedDropPct ?? 0;
      // Shares only count usage up to the first reading of the pool's current value; later usage waits
      // until the pool drops again. Only shown with an attributable drop: a partial cycle without one may
      // have its current value first read before its baseline.
      const readHint =
        p.observedAt && (p.dropPct ?? 0) > 0
          ? ` · ${
              zh
                ? now - p.observedAt < 60_000
                  ? "分摊截至刚刚"
                  : `分摊截至 ${formatRelativeAgo(p.observedAt, now, "zh")}`
                : `shares as of ${formatRelativeAgo(p.observedAt, now, "en")}`
            }`
          : "";
      // Cycles that began before tracking start only attribute the drop since their baseline reading
      const baselineHint =
        p.partialCycle && (p.consumedPct ?? 0) > 0.1
          ? ` · ${
              p.baselineObservedAt !== null
                ? zh
                  ? `自 ${formatResetClockHint(p.baselineObservedAt, true)} 读数起分摊`
                  : `attributed since ${formatResetClockHint(p.baselineObservedAt, true)} reading`
                : zh
                  ? "待起算后首次读数"
                  : "awaiting first reading since tracking start"
            }`
          : "";
      const capHint = `${p.impliedTotalPoolUsd ? ` · 100%≈${formatUsd(p.impliedTotalPoolUsd)}` : ""}${readHint}${baselineHint}`;
      return `
        <div style="margin-bottom:4px">
          <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:2px">
            <span style="color:var(--body)">${escapeHtml(p.label)} <span class="mono" style="font-size:10px;color:var(--muted)">${escapeHtml(capHint)}</span></span>
            <span class="mono" style="color:var(--ink)">${dPct > 0 ? `-${dPct.toFixed(1)}%` : "0%"} <span style="color:var(--muted)">(${zh ? "同池" : "pool"} ${uPct.toFixed(1)}%)</span></span>
          </div>
          <div class="meter-track" style="height:4px">
            <div class="meter-fill ok" style="width:${Math.min(100, uPct)}%;background:${escapeHtml(m.color)}"></div>
          </div>
        </div>
      `;
    })
    .join("");

  // Col 2: 7-day personal daily bars
  const max7d = Math.max(...m.daily7d.map((d) => d.tokens), 1);
  const sum7dTok = m.daily7d.reduce((s, d) => s + d.tokens, 0);
  const sum7dUsd = m.daily7d.reduce((s, d) => s + d.estUsd, 0);
  const bars7d = m.daily7d
    .map((d) => {
      const hPct = d.tokens > 0 ? Math.max(6, Math.round((d.tokens / max7d) * 100)) : 3;
      const aria = `${d.label} ${formatUsd(d.estUsd)} (${formatTokens(d.tokens)} Tokens, ${d.steps} ${zh ? "轮" : "turns"})`;
      const meta =
        d.tokens > 0
          ? `${d.label} · ${formatTokens(d.tokens)}${d.steps > 0 ? ` · ${d.steps}${zh ? "轮" : "t"}` : ""}`
          : `${d.label} · 0 Tokens`;
      return `
        <div class="d7-col" aria-label="${escapeHtml(aria)}">
          <div class="d7-bar-track">
            <div class="d7-bar" style="height:${hPct}%;background:${d.tokens > 0 ? escapeHtml(m.color) : "var(--surface-strong)"}">
              <div class="d7-tip" role="tooltip">
                <div class="d7-tip-usd">${formatUsd(d.estUsd)}</div>
                <div class="d7-tip-meta">${escapeHtml(meta)}</div>
              </div>
            </div>
          </div>
          <span class="d7-lbl">${escapeHtml(d.label)}</span>
        </div>
      `;
    })
    .join("");

  // Col 3: Member's models + synced devices
  const memberModelsHtml =
    m.models.length === 0
      ? `<div style="font-size:11px;color:var(--muted)">${zh ? "当前周期无模型调用" : "No model activity"}</div>`
      : m.models
          .slice(0, 4)
          .map(
            (mm) => `
              <div style="margin-bottom:4px">
                <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:2px">
                  <span style="font-weight:500;color:var(--ink)">${escapeHtml(mm.label)}</span>
                  <span class="mono" style="color:var(--muted)">${formatTokens(mm.tokens)} · ${formatUsd(mm.estUsd)}</span>
                </div>
                <div class="meter-track" style="height:4px">
                  <div class="meter-fill" style="width:${Math.min(100, mm.sharePct)}%;background:${mm.family === "thirdParty" ? "#8b5cf6" : "var(--primary)"}"></div>
                </div>
              </div>
            `,
          )
          .join("");

  const devsHtml =
    m.devices.length === 0
      ? `<div style="font-size:10.5px;color:var(--muted)">${zh ? "暂无同步设备" : "No synced devices"}</div>`
      : m.devices
          .slice(0, 3)
          .map(
            (d) => `
              <div style="display:flex;justify-content:space-between;align-items:center;font-size:10.5px;padding:4px 7px;background:var(--canvas-soft);border:1px solid var(--hairline-soft);border-radius:5px">
                <span><strong class="mono">${escapeHtml(d.tag)}</strong> · ${escapeHtml(d.platform)} <span class="mono" style="color:var(--muted)">v${escapeHtml(d.clientVersion)}</span></span>
                <span style="color:var(--muted)">${formatRelativeAgo(d.lastSeenAt, now, zh ? "zh" : "en")}</span>
              </div>
            `,
          )
          .join("");

  return `
    <div class="detail-grid">
      <div class="detail-col">
        <div class="detail-col-head">
          <h4>${zh ? "共享池周期掉点分摊" : "Pool Cycle Drop Attribution"}</h4>
          <span class="mono" style="font-size:10.5px;color:var(--muted)">±10m ${zh ? "共识" : "consensus"}</span>
        </div>
        <div>${poolRows}</div>
        <div class="detail-kv-grid">
          <div class="detail-kv-tile"><div class="detail-kv-lbl">${zh ? "未缓存输入" : "Input"}</div><div class="detail-kv-val">${formatTokens(m.inputTokens)}</div></div>
          <div class="detail-kv-tile"><div class="detail-kv-lbl">${zh ? "输出生成" : "Output"}</div><div class="detail-kv-val">${formatTokens(m.outputTokens)}</div></div>
          <div class="detail-kv-tile"><div class="detail-kv-lbl">${zh ? "缓存命中" : "Cache Read"}</div><div class="detail-kv-val">${formatTokens(m.cacheReadTokens)} (${m.cacheHitPct}%)</div></div>
          <div class="detail-kv-tile"><div class="detail-kv-lbl">${zh ? "思考推理" : "Thinking"}</div><div class="detail-kv-val">${formatTokens(m.thinkingTokens)}</div></div>
        </div>
      </div>

      <div class="detail-col">
        <div class="detail-col-head">
          <h4>${zh ? "近 7 日个人用量走势" : "7-Day Personal Trend"}</h4>
          <span class="mono" style="font-size:10.5px;color:var(--muted)">${formatTokens(sum7dTok)} · ${formatUsd(sum7dUsd)}</span>
        </div>
        <div class="d7-plot">${bars7d}</div>
      </div>

      <div class="detail-col">
        <div class="detail-col-head">
          <h4>${zh ? "模型分布与设备" : "Models & Devices"}</h4>
          <span class="mono" style="font-size:10.5px;color:var(--muted)">IDE ${m.desktopPct}% · CLI ${m.cliPct}%</span>
        </div>
        <div>${memberModelsHtml}</div>
        <div style="margin-top:auto;padding-top:6px;border-top:1px solid var(--hairline-soft);display:flex;flex-direction:column;gap:4px">
          ${devsHtml}
        </div>
      </div>
    </div>
  `;
}

function renderGuideModal(state: UiState): string {
  if (!state.showGuideModal) return "";
  const zh = state.lang === "zh";
  const cmds: Record<GuideOsTab, string> = {
    "darwin-arm64": `mkdir -p ~/.local/bin && curl -fL https://github.com/Kosthi/agy-board/releases/latest/download/agy-board-darwin-arm64 -o ~/.local/bin/agy-board && chmod +x ~/.local/bin/agy-board`,
    "darwin-x64": `mkdir -p ~/.local/bin && curl -fL https://github.com/Kosthi/agy-board/releases/latest/download/agy-board-darwin-x64 -o ~/.local/bin/agy-board && chmod +x ~/.local/bin/agy-board`,
    "linux-x64": `mkdir -p ~/.local/bin && curl -fL https://github.com/Kosthi/agy-board/releases/latest/download/agy-board-linux-x64-musl -o ~/.local/bin/agy-board && chmod +x ~/.local/bin/agy-board`,
    "linux-arm64": `mkdir -p ~/.local/bin && curl -fL https://github.com/Kosthi/agy-board/releases/latest/download/agy-board-linux-arm64 -o ~/.local/bin/agy-board && chmod +x ~/.local/bin/agy-board`,
    "win-x64": `irm https://github.com/Kosthi/agy-board/releases/latest/download/agy-board-windows-x64.exe -OutFile agy-board.exe`,
  };
  const installCmd = cmds[state.guideOs];

  return `
    <div class="overlay" data-overlay-close="guide">
      <div class="modal-card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
          <div>
            <h3 style="font-size:15px;font-weight:600">${zh ? "家庭成员 30 秒无感接入指南" : "30-Second Member Onboarding Guide"}</h3>
            <div style="font-size:11.5px;color:var(--muted)">${zh ? "单文件约 2.5MB · 零运行时依赖 · 100% 符合 Google ToS" : "~2.5MB single binary · zero runtime dependencies · 100% ToS compliant"}</div>
          </div>
          <button type="button" class="btn btn-sm" data-action="close-guide">✕</button>
        </div>

        <div style="font-size:12.5px;font-weight:600;margin-bottom:6px">1. ${zh ? "下载对应系统单二进制客户端" : "Install the single-binary CLI"}</div>
        <div class="seg-group" style="margin-bottom:8px;flex-wrap:wrap;height:auto;padding:3px">
          <button type="button" class="${state.guideOs === "darwin-arm64" ? "active" : ""}" style="padding:5px 8px" data-guide-os="darwin-arm64">macOS Apple Silicon</button>
          <button type="button" class="${state.guideOs === "darwin-x64" ? "active" : ""}" style="padding:5px 8px" data-guide-os="darwin-x64">macOS Intel</button>
          <button type="button" class="${state.guideOs === "linux-x64" ? "active" : ""}" style="padding:5px 8px" data-guide-os="linux-x64">Linux x64</button>
          <button type="button" class="${state.guideOs === "linux-arm64" ? "active" : ""}" style="padding:5px 8px" data-guide-os="linux-arm64">Linux ARM64</button>
          <button type="button" class="${state.guideOs === "win-x64" ? "active" : ""}" style="padding:5px 8px" data-guide-os="win-x64">Windows x64</button>
        </div>
        <div class="code-line" style="margin-bottom:14px">
          <code>${escapeHtml(installCmd)}</code>
          <button type="button" class="btn btn-sm btn-primary" data-copy="${escapeHtml(installCmd)}">${zh ? "复制" : "Copy"}</button>
        </div>

        <div style="font-size:12.5px;font-weight:600;margin-bottom:4px">2. ${zh ? "粘贴管理员发来的专属入组命令" : "Run your invite join command"}</div>
        <div style="font-size:12px;color:var(--body);margin-bottom:6px">${zh ? "自动完成身份绑定、安装零阻塞 Stop Hook 与 CLI statusLine 链式串联，并完成首次同步：" : "Automatically binds identity, installs zero-blocking hooks & statusLine tap, and runs initial sync:"}</div>
        <div class="code-line" style="margin-bottom:14px">
          <code>agy-board join "agyboard://join?d=..."</code>
        </div>

        <div style="font-size:12.5px;font-weight:600;margin-bottom:4px">3. ${zh ? "日常零打扰使用" : "Everyday commands"}</div>
        <div style="font-size:12px;color:var(--body);line-height:1.6">
          • ${zh ? "在 Antigravity 对话框直接输入" : "Type"} <code class="mono">/family</code> — ${zh ? "本地 <2ms 零 Token 查看 4 池余量快照" : "0-token instant quota snapshot"}<br/>
          • ${zh ? "终端执行" : "Run"} <code class="mono">agy-board open</code> — ${zh ? "签发一次性免密票据直接打开网页看板" : "Passwordless 1-click browser login"}<br/>
          • ${zh ? "切到自己的个人/公司非家庭组账号时，本时段增量会自动记入本地差额账本免计，绝不串账。" : "Non-family account turns are automatically excluded locally."}
        </div>
      </div>
    </div>
  `;
}

function renderManageModal(state: UiState, board: BoardPayload): string {
  if (!state.showManageModal) return "";
  const zh = state.lang === "zh";
  const isAdmin = board.viewer.scope === "admin";
  const activeTab: AdminTab = !isAdmin ? "password" : state.adminTab;

  const latestInviteHtml = state.latestInvite
    ? (() => {
        const joinCmd = `agy-board join "${state.latestInvite.inviteUri}"`;
        return `
          <div class="invite-box">
            <div style="font-weight:600;font-size:12.5px">
              🎉 ${zh ? `已为「${escapeHtml(state.latestInvite.member.name)}」生成入组命令` : `Invite ready for ${escapeHtml(state.latestInvite.member.name)}`}${state.latestInvite.webUsername ? ` (Web: <code class="mono">${escapeHtml(state.latestInvite.webUsername)}</code>)` : ""}
            </div>
            <div class="code-line">
              <code>${escapeHtml(joinCmd)}</code>
              <button type="button" class="btn btn-sm btn-primary" data-copy="${escapeHtml(joinCmd)}">${zh ? "一键复制" : "Copy"}</button>
            </div>
          </div>
        `;
      })()
    : "";

  let paneTitle = "";
  let paneBody = "";

  if (activeTab === "members" && isAdmin) {
    paneTitle = zh ? "家庭组成员与配额管理" : "Family Members & Quotas";
    const rows = board.members
      .map((m) => {
        const confirming = state.pendingConfirmKey === `member:${m.id}`;
        const editing = state.editingMemberId === m.id;
        const quotaBadge = !m.isCustomQuota
          ? `${zh ? "限额" : "Cap"} ${Number(m.allocatedPct.toFixed(1))}% (${zh ? "均分" : "auto"})`
          : isScaledPin(m)
            ? `${zh ? "限额" : "Cap"} ${Number(m.allocatedPct.toFixed(1))}% (${zh ? `指定 ${Number((m.customQuotaPct ?? 0).toFixed(1))}%，超额已按比例缩放` : `pinned ${Number((m.customQuotaPct ?? 0).toFixed(1))}%, over total so scaled down`})`
            : `${zh ? "限额" : "Cap"} ${Number(m.allocatedPct.toFixed(1))}% (${zh ? "指定" : "pinned"})`;
        return `
          <div style="padding:9px 11px;border:1px solid ${editing ? "var(--primary)" : "var(--hairline)"};border-radius:8px;background:var(--canvas-soft);margin-bottom:7px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
              <div style="display:flex;align-items:center;gap:8px;min-width:0">
                <span class="dot" style="width:9px;height:9px;background:${escapeHtml(m.color)}"></span>
                <div>
                  <div style="font-weight:600;font-size:13px;display:flex;align-items:center;gap:5px;flex-wrap:wrap">
                    <span>${escapeHtml(m.name)}</span>
                    ${m.role === "admin" ? `<span class="ntag ntag-gray">${zh ? "管理员" : "admin"}</span>` : ""}
                    <span class="ntag ${m.isCustomQuota ? "ntag-tier" : "ntag-gray"} mono">${escapeHtml(quotaBadge)}</span>
                  </div>
                  <div style="font-size:11px;color:var(--muted);margin-top:2px">${m.emailHint ? escapeHtml(m.emailHint) : zh ? "未限定邮箱" : "unbound email"} · <span class="mono">${formatTokens(m.totalTokens)} (${formatUsd(m.estUsd)})</span></div>
                </div>
              </div>
              <div style="display:flex;gap:6px;flex-shrink:0">
                <button type="button" class="btn btn-sm ${editing ? "btn-primary" : ""}" data-action="toggle-edit-member" data-id="${escapeHtml(m.id)}">${editing ? (zh ? "收起" : "Close") : zh ? "编辑配额" : "Edit"}</button>
                <button type="button" class="btn btn-sm" data-action="rotate-token" data-id="${escapeHtml(m.id)}">${zh ? "重置邀请码" : "Reset Invite"}</button>
                <button type="button" class="btn btn-sm ${confirming ? "btn-primary" : "btn-danger"}" data-action="remove-member" data-id="${escapeHtml(m.id)}" data-name="${escapeHtml(m.name)}">${confirming ? (zh ? "确认移除?" : "Confirm?") : zh ? "移除" : "Remove"}</button>
              </div>
            </div>
            ${
              editing
                ? `<form class="form-grid" data-edit-member-id="${escapeHtml(m.id)}" style="margin-top:10px;padding-top:10px;border-top:1px dashed var(--hairline)">
                     <div class="field">
                       <label>${zh ? "约定周限额比例 %（留空则自动均分剩余份额）" : "Allocated Weekly Share % (blank = auto equal)"}</label>
                       <input type="number" name="quotaPct" min="1" max="100" step="0.1" value="${m.isCustomQuota && m.customQuotaPct !== null ? escapeHtml(String(Number(m.customQuotaPct.toFixed(1)))) : ""}" placeholder="${zh ? "留空 = 自动均分" : "Blank = auto equal"}" />
                     </div>
                     <div class="field">
                       <label>${zh ? "成员昵称" : "Member Name"}</label>
                       <input type="text" name="name" required maxlength="40" value="${escapeHtml(m.name)}" />
                     </div>
                     <div class="field">
                       <label>${zh ? "角色权限" : "Role"}</label>
                       <select name="role">
                         <option value="member" ${m.role !== "admin" ? "selected" : ""}>${zh ? "家庭成员 (member)" : "Member"}</option>
                         <option value="admin" ${m.role === "admin" ? "selected" : ""}>${zh ? "管理员 (admin)" : "Admin"}</option>
                       </select>
                     </div>
                     <div class="field">
                       <label>${zh ? "改绑家庭组 Gmail（留空保持不变）" : "Update Bound Gmail (blank = keep current)"}</label>
                       <input type="email" name="email" placeholder="${m.emailHint ? escapeHtml(`${zh ? "当前" : "Current"}: ${m.emailHint}`) : "member@gmail.com"}" />
                     </div>
                     ${
                       m.hasBoundEmail
                         ? `<div class="field span-2" style="flex-direction:row;align-items:center;gap:6px">
                              <input type="checkbox" id="clear-email-${escapeHtml(m.id)}" name="clearEmail" value="1" style="width:auto;height:auto" />
                              <label for="clear-email-${escapeHtml(m.id)}" style="cursor:pointer">${zh ? `解除当前邮箱限制 (${escapeHtml(m.emailHint || "")})` : "Unbind current email restriction"}</label>
                            </div>`
                         : ""
                     }
                     <div class="field span-2" style="flex-direction:row;justify-content:flex-end;gap:6px">
                       ${
                         m.isCustomQuota
                           ? `<button type="button" class="btn btn-sm" data-action="reset-member-quota" data-id="${escapeHtml(m.id)}">${zh ? "恢复自动均分" : "Reset to Auto Equal"}</button>`
                           : ""
                       }
                       <button type="button" class="btn btn-sm" data-action="cancel-edit-member">${zh ? "取消" : "Cancel"}</button>
                       <button type="submit" class="btn btn-sm btn-primary">${zh ? "保存修改" : "Save Changes"}</button>
                     </div>
                   </form>`
                : ""
            }
          </div>
        `;
      })
      .join("");

    paneBody = `
      <form id="invite-form" class="form-grid" style="margin-bottom:14px">
        <div class="field">
          <label>${zh ? "成员昵称 *" : "Member Name *"}</label>
          <input type="text" name="name" required maxlength="40" placeholder="${zh ? "例如：nanmugege / 小林" : "e.g. Alice"}" />
        </div>
        <div class="field">
          <label>${zh ? "绑定家庭组 Gmail（可选 · 仅存 SHA-256）" : "Bound Family Gmail (optional, SHA-256 only)"}</label>
          <input type="email" name="email" placeholder="member@gmail.com" />
        </div>
        <div class="field">
          <label>${zh ? "角色权限" : "Role"}</label>
          <select name="role">
            <option value="member" selected>${zh ? "家庭成员 (member)" : "Member"}</option>
            <option value="admin">${zh ? "管理员 (admin)" : "Admin"}</option>
          </select>
        </div>
        <div class="field">
          <label>${zh ? "约定周限额比例 %（留空自动均分）" : "Allocated Weekly Share % (blank = auto equal)"}</label>
          <input type="number" name="quotaPct" min="1" max="100" step="0.1" placeholder="${zh ? "例如：25" : "e.g. 25"}" />
        </div>
        <div class="field">
          <label>${zh ? "顺便开通网页登录用户名（可选）" : "Web Username (optional)"}</label>
          <input type="text" name="webUsername" maxlength="32" placeholder="${zh ? "留空则仅用 CLI open 登录" : "optional"}" />
        </div>
        <div class="field">
          <label>${zh ? "网页登录初始密码（≥8位）" : "Initial Web Password (>= 8 chars)"}</label>
          <input type="password" name="webPassword" minlength="8" maxlength="128" placeholder="${zh ? "填写了网页用户名时必填" : "Required if username set"}" />
        </div>
        <div class="field span-2">
          <button type="submit" class="btn btn-primary" style="height:34px">${zh ? "+ 创建成员并生成一键入组命令" : "+ Create Member & Generate Invite"}</button>
        </div>
      </form>
      ${latestInviteHtml}
      <div style="margin-top:16px">
        <div style="font-size:12px;font-weight:600;color:var(--muted);margin-bottom:8px">${zh ? `已登记成员 (${board.members.length}/6)` : `Active Members (${board.members.length}/6)`}</div>
        ${rows || `<div style="font-size:12px;color:var(--muted)">${zh ? "暂无成员" : "No members yet"}</div>`}
      </div>
    `;
  } else if (activeTab === "web-users" && isAdmin) {
    paneTitle = zh ? "网页登录账号与密码管理" : "Web Login Accounts";
    const memberOpts = board.members
      .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`)
      .join("");
    const userRows = state.webUsers
      .map((u) => {
        const confirming = state.pendingConfirmKey === `user:${u.id}`;
        return `
          <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 11px;border:1px solid var(--hairline);border-radius:8px;background:var(--canvas-soft);margin-bottom:6px">
            <div>
              <strong class="mono">${escapeHtml(u.username)}</strong>
              <span class="ntag ntag-gray" style="margin-left:6px">${u.role === "admin" ? (zh ? "管理员" : "admin") : zh ? "只读成员" : "member"}</span>
              ${u.memberName ? `<span style="font-size:11.5px;color:var(--muted);margin-left:6px">→ ${escapeHtml(u.memberName)}</span>` : ""}
            </div>
            ${
              board.viewer.username === u.username
                ? `<span class="ntag ntag-tier">${zh ? "当前会话" : "Current"}</span>`
                : `<button type="button" class="btn btn-sm ${confirming ? "btn-primary" : "btn-danger"}" data-action="delete-web-user" data-id="${escapeHtml(u.id)}" data-username="${escapeHtml(u.username)}">${confirming ? (zh ? "确认删除?" : "Confirm?") : zh ? "删除" : "Delete"}</button>`
            }
          </div>
        `;
      })
      .join("");

    paneBody = `
      <div style="font-size:12px;color:var(--muted);margin-bottom:12px">${zh ? "可为家人创建独立网页查看账号；输入已存在的用户名提交即可直接重置其密码。" : "Create web viewer accounts or submit an existing username to reset its password."}</div>
      <form id="web-user-form" class="form-grid" style="margin-bottom:16px">
        <div class="field">
          <label>${zh ? "登录用户名 *" : "Username *"}</label>
          <input type="text" name="username" required minlength="2" maxlength="32" placeholder="username" />
        </div>
        <div class="field">
          <label>${zh ? "登录密码 *（≥8位）" : "Password * (>=8 chars)"}</label>
          <input type="password" name="password" required minlength="8" maxlength="128" placeholder="••••••••" />
        </div>
        <div class="field">
          <label>${zh ? "权限角色" : "Role"}</label>
          <select name="role">
            <option value="member" selected>${zh ? "成员只读" : "Member (Read-only)"}</option>
            <option value="admin">${zh ? "管理员" : "Admin"}</option>
          </select>
        </div>
        <div class="field">
          <label>${zh ? "关联成员（可选）" : "Linked Member"}</label>
          <select name="memberId">
            <option value="">${zh ? "不关联特定成员" : "None"}</option>
            ${memberOpts}
          </select>
        </div>
        <div class="field span-2">
          <button type="submit" class="btn btn-primary" style="height:34px">${zh ? "保存网页账号 / 重置密码" : "Save Account / Reset Password"}</button>
        </div>
      </form>
      <div>${userRows}</div>
    `;
  } else if (activeTab === "settings" && isAdmin) {
    paneTitle = zh ? "看板通用设置" : "Board Settings";
    const trackingLocalVal = (() => {
      if (!board.trackingStartAt) return "";
      const d = new Date(board.trackingStartAt);
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    })();
    paneBody = `
      <form id="title-form" class="auth-stack" style="margin-top:0;max-width:460px">
        <div class="field">
          <label>${zh ? "家庭组看板标题" : "Board Title"}</label>
          <input type="text" name="boardTitle" required maxlength="60" value="${escapeHtml(board.boardTitle)}" />
        </div>
        <div class="field">
          <label>${zh ? "家庭组统计起算时间（本地时间，可选）" : "Tracking Start Time (Local, Optional)"}</label>
          <input type="datetime-local" name="trackingStartLocal" value="${escapeHtml(trackingLocalVal)}" />
          <div style="font-size:11px;color:var(--muted);margin-top:4px;line-height:1.45">
            ${
              zh
                ? "起始整点早于该时间的历史会话桶将自动拒收与隐藏，防止新设备或旧家庭组 31 天历史记录混入。用量按整点分桶，非整点时间从下一个整点开始统计。留空则不限制。"
                : "Hourly buckets starting before this time are rejected and hidden, preventing pre-group 31d history from polluting stats. Usage is bucketed by hour, so a mid-hour time takes effect from the next full hour. Leave empty for no cutoff."
            }
          </div>
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--body);cursor:pointer">
          <input type="checkbox" name="purgeBeforeTrackingStart" value="1" />
          <span>${zh ? "同时从数据库永久清理早于该起算时间的已上传历史记录" : "Also permanently purge already-uploaded buckets before this time"}</span>
        </label>
        <button type="submit" class="btn btn-primary" style="align-self:flex-start;height:34px">${zh ? "保存设置" : "Save Settings"}</button>
      </form>
      <hr class="auth-divider" style="margin:18px 0" />
      <div style="max-width:460px">
        <div style="font-size:12.5px;font-weight:600;margin-bottom:4px">${zh ? "模型价格自动同步" : "Automatic Model Pricing Sync"}</div>
        <div style="font-size:11.5px;color:var(--muted);line-height:1.5;margin-bottom:10px">
          ${
            board.pricingMeta?.updatedAt
              ? zh
                ? `已从 OpenRouter 同步 ${board.pricingMeta.modelCount} 个模型最新费率（更新于 ${formatRelativeAgo(board.pricingMeta.updatedAt, Date.now(), "zh")}），服务端每日自动刷新并实时重算参考费用。`
                : `Synced ${board.pricingMeta.modelCount} models from OpenRouter (${formatRelativeAgo(board.pricingMeta.updatedAt, Date.now(), "en")}). Auto-refreshes daily and recalculates USD live.`
              : zh
                ? "当前使用内置参考费率；服务端将每日自动从 OpenRouter 拉取最新模型官方定价并实时重算。"
                : "Using built-in rates; server automatically syncs latest official pricing daily from OpenRouter."
          }
        </div>
        <button type="button" class="btn btn-sm" data-action="refresh-pricing">${zh ? "立即同步最新模型定价" : "Sync Latest Model Pricing Now"}</button>
      </div>
    `;
  } else {
    paneTitle = zh ? "修改我的登录密码" : "Change My Password";
    paneBody = board.viewer.username
      ? `
        <form id="password-form" class="auth-stack" style="margin-top:0;max-width:380px">
          <div class="field">
            <label>${zh ? `当前登录账号：${board.viewer.username}` : `Account: ${board.viewer.username}`}</label>
          </div>
          <div class="field">
            <label>${zh ? "当前密码 *" : "Current Password *"}</label>
            <input type="password" name="currentPassword" required autocomplete="current-password" />
          </div>
          <div class="field">
            <label>${zh ? "新密码 *（至少 8 位）" : "New Password * (>= 8 chars)"}</label>
            <input type="password" name="newPassword" required minlength="8" maxlength="128" autocomplete="new-password" />
          </div>
          <div class="field">
            <label>${zh ? "确认新密码 *" : "Confirm New Password *"}</label>
            <input type="password" name="confirmPassword" required minlength="8" maxlength="128" autocomplete="new-password" />
          </div>
          <button type="submit" class="btn btn-primary" style="align-self:flex-start;height:34px">${zh ? "更新密码（自动注销旧会话）" : "Update Password"}</button>
        </form>
      `
      : `<div style="font-size:12.5px;color:var(--body)">${zh ? "当前会话通过 CLI 免密票据或 ADMIN_KEY 登录，未绑定个人网页用户名。如需管理网页账号请切至「网页登录账号」标签页。" : "Logged in via CLI ticket or ADMIN_KEY."}</div>`;
  }

  const viewerName =
    board.viewer.username || board.viewer.memberName || (isAdmin ? "Admin" : "Member");

  return `
    <div class="overlay" data-overlay-close="manage">
      <div class="settings-modal">
        <aside class="settings-sidebar">
          <div>
            <div class="sidebar-head">
              <div class="sidebar-title">${zh ? "家庭组管理" : "Family Admin"}</div>
              <div class="sidebar-sub">${escapeHtml(viewerName)} · ${isAdmin ? (zh ? "管理员" : "Admin") : zh ? "成员" : "Member"}</div>
            </div>
            <nav class="sidebar-nav">
              ${
                isAdmin
                  ? `<button type="button" class="${activeTab === "members" ? "active" : ""}" data-admin-tab="members"><span>${zh ? "成员与邀请" : "Members & Invites"}</span><span class="mono" style="font-size:11px;color:var(--muted)">${board.members.length}/6</span></button>
                     <button type="button" class="${activeTab === "web-users" ? "active" : ""}" data-admin-tab="web-users"><span>${zh ? "网页登录账号" : "Web Accounts"}</span><span class="mono" style="font-size:11px;color:var(--muted)">${state.webUsers.length}</span></button>
                     <button type="button" class="${activeTab === "settings" ? "active" : ""}" data-admin-tab="settings"><span>${zh ? "看板设置" : "Board Settings"}</span></button>`
                  : ""
              }
              <button type="button" class="${activeTab === "password" ? "active" : ""}" data-admin-tab="password"><span>${zh ? "修改密码" : "Password"}</span></button>
            </nav>
          </div>
          <div>
            <button type="button" class="btn btn-danger" style="width:100%;justify-content:center;border:1px solid var(--hairline)" data-action="logout">${zh ? "退出登录" : "Sign Out"}</button>
            <div style="font-size:10.5px;color:var(--muted);text-align:center;margin-top:8px" class="mono">agy-board v${escapeHtml(board.serverVersion)}</div>
          </div>
        </aside>
        <div class="settings-main">
          <div class="settings-topbar">
            <span class="settings-pane-title">${paneTitle}</span>
            <button type="button" class="btn btn-sm" data-action="close-manage">✕</button>
          </div>
          <div class="settings-body">
            ${paneBody}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderSetupScreen(state: UiState, status: AuthStatusPayload): string {
  return `
    <div class="auth-shell">
      <div class="auth-card" style="max-width:480px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
          <div class="brand-cluster">
            <span class="brand-mark">${BRAND_MARK_SVG}</span>
            <div>
              <div style="font-size:16px;font-weight:600">首次部署安全初始化</div>
              <div style="font-size:11.5px;color:var(--muted)">设置管理员登录账号与密码（PBKDF2-SHA256 加密存储）</div>
            </div>
          </div>
          <button class="btn btn-icon" data-action="toggle-theme">${state.theme === "dark" ? "☀" : "☾"}</button>
        </div>

        ${state.error ? `<div style="margin-top:12px;padding:9px 11px;border-radius:8px;background:var(--danger-bg);color:var(--danger);font-size:12.5px">${escapeHtml(state.error)}</div>` : ""}

        <form id="setup-form" class="auth-stack">
          ${
            status.requiresAdminKeyForSetup
              ? `<div class="field">
                   <label>校验 ADMIN_KEY（检测到已配置 ADMIN_KEY Secret）*</label>
                   <input type="password" name="adminKey" required placeholder="输入配置的 ADMIN_KEY" />
                 </div>`
              : ""
          }
          <div class="field">
            <label>家庭组看板名称</label>
            <input type="text" name="boardTitle" maxlength="60" value="${escapeHtml(status.boardTitle)}" />
          </div>
          <div class="field">
            <label>管理员登录用户名 *（2~32 位字母/数字/下划线）</label>
            <input type="text" name="username" required minlength="2" maxlength="32" autocomplete="username" placeholder="例如：admin" />
          </div>
          <div class="form-grid">
            <div class="field">
              <label>登录密码 *（≥8位）</label>
              <input type="password" name="password" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="至少 8 位密码" />
            </div>
            <div class="field">
              <label>确认登录密码 *</label>
              <input type="password" name="confirmPassword" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="再次输入密码" />
            </div>
          </div>
          <hr class="auth-divider" />
          <div style="font-size:11.5px;color:var(--muted)">可选：顺便创建你自己的家庭组成员并生成 CLI 入组命令</div>
          <div class="form-grid">
            <div class="field">
              <label>我的成员昵称（可选）</label>
              <input type="text" name="memberName" maxlength="40" placeholder="例如：Koschei" />
            </div>
            <div class="field">
              <label>家庭组 Gmail（仅存 SHA-256）</label>
              <input type="email" name="email" placeholder="family@gmail.com" />
            </div>
          </div>
          <button type="submit" class="btn btn-primary" style="height:36px;margin-top:4px">
            完成初始化并进入看板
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
          <div class="brand-cluster">
            <span class="brand-mark">${BRAND_MARK_SVG}</span>
            <div>
              <div style="font-size:16px;font-weight:600">${escapeHtml(status.boardTitle)}</div>
              <div style="font-size:11.5px;color:var(--muted)">受保护的家庭组共享额度看板</div>
            </div>
          </div>
          <button class="btn btn-icon" data-action="toggle-theme" title="切换主题">${state.theme === "dark" ? "☀" : "☾"}</button>
        </div>

        ${state.error ? `<div style="margin-top:12px;padding:9px 11px;border-radius:8px;background:var(--danger-bg);color:var(--danger);font-size:12.5px">${escapeHtml(state.error)}</div>` : ""}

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
          <button type="submit" class="btn btn-primary" style="height:36px;margin-top:2px">
            登录看板
          </button>
        </form>

        <hr class="auth-divider" />
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:11.5px;color:var(--muted)">
          <span>终端运行 <code class="mono">agy-board open</code> 可免密进入</span>
          ${
            status.hasAdminKeyConfigured
              ? `<button class="btn btn-sm" data-action="toggle-adminkey-mode">
                   ${showAdminKeyMode ? "账号密码登录" : "ADMIN_KEY 登录"}
                 </button>`
              : ""
          }
        </div>
      </div>
      ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ""}
    </div>
  `;
}

export function renderApp(state: UiState): string {
  if (!state.authStatus) {
    return `
      <div class="auth-shell">
        <div class="auth-card" style="text-align:center;padding:36px">
          ${state.error ? `<p style="color:var(--danger);margin-bottom:12px">${escapeHtml(state.error)}</p><button class="btn btn-primary" data-action="refresh">重试</button>` : `<span class="mono" style="color:var(--muted)">正在连接 agy-board...</span>`}
        </div>
      </div>
    `;
  }

  if (!state.authStatus.initialized && !state.authStatus.authenticated) {
    return renderSetupScreen(state, state.authStatus);
  }

  if (!state.authStatus.authenticated) {
    return renderLoginScreen(state, state.authStatus);
  }

  const board = state.board;
  if (!board) {
    return `
      <div class="auth-shell">
        <div class="auth-card" style="text-align:center;padding:36px">
          ${state.error ? `<p style="color:var(--danger);margin-bottom:12px">${escapeHtml(state.error)}</p><button class="btn btn-primary" data-action="refresh">重试</button>` : `<span class="mono" style="color:var(--muted)">正在加载看板数据...</span>`}
        </div>
      </div>
    `;
  }

  const now = Date.now();
  const zh = state.lang === "zh";
  const todayMd = (() => {
    const d = new Date(now);
    return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;
  })();

  const poolMap = new Map(board.sharedQuota.pools.map((p) => [p.pool, p]));
  const g5 = poolMap.get("gemini-5h");
  const gw = poolMap.get("gemini-weekly");
  const tp5 = poolMap.get("3p-5h");
  const tpw = poolMap.get("3p-weekly");

  const tierShort = board.sharedQuota.planTier
    .replace(/^Google AI\s+/i, "")
    .trim();
  const quotaStale = Boolean(
    board.sharedQuota.observedAt && now - board.sharedQuota.observedAt > 2 * 3_600_000,
  );

  // Upcoming resets of one window across both families. Gemini and Claude pools run separate cycles:
  // label each one, and collapse to a single unlabeled entry only when both reset together.
  const windowResets = (gem: typeof g5, third: typeof g5): Array<{ label: string; at: number }> => {
    const live = [
      { label: "Gemini", at: gem?.resetAt ?? 0 },
      { label: "Claude", at: third?.resetAt ?? 0 },
    ].filter((r) => r.at > now);
    if (live.length === 2 && Math.abs(live[0]!.at - live[1]!.at) < 60_000) {
      return [{ label: "", at: Math.min(live[0]!.at, live[1]!.at) }];
    }
    return live;
  };
  const withLabel = (label: string, text: string) => (label ? `${label} ${text}` : text);

  // Active reset window hint string for KPI Card 2 header
  const resetHints: string[] = [];
  for (const r of windowResets(g5, tp5)) {
    resetHints.push(withLabel(r.label, `5h ${formatShortCd(r.at, now)} (${formatResetClockHint(r.at, false)})`));
  }
  for (const r of windowResets(gw, tpw)) {
    resetHints.push(
      withLabel(r.label, `${zh ? "周" : "Wk"} ${formatShortCd(r.at, now)} (${formatResetClockHint(r.at, true)})`),
    );
  }
  const weeklyResets = windowResets(gw, tpw);
  const weeklyResetCaption =
    weeklyResets.length > 0
      ? ` · 周额度 ${weeklyResets.map((r) => withLabel(r.label, formatShortCd(r.at, now))).join("、")} 后自动重置`
      : "";

  // Both weekly pools' used share for KPI Card 1 footer (they are separate pools with separate readings)
  const weeklyUsedParts = [
    { label: "Gemini", p: gw },
    { label: "Claude", p: tpw },
  ].filter((x) => x.p?.consumedPct !== null && x.p?.consumedPct !== undefined);
  const weeklyUsedText =
    weeklyUsedParts.length === 0
      ? zh
        ? "周池暂无读数"
        : "No weekly reading"
      : `${zh ? "周池已用" : "Wk used"} ${weeklyUsedParts
          .map((x) => {
            const used = `${x.label} ${(x.p?.consumedPct ?? 0).toFixed(1)}%`;
            if (!x.p?.partialCycle || (x.p.consumedPct ?? 0) <= 0.1) return used;
            // Cycle began before tracking start: say how much of it can be attributed, which is
            // unknown until the first reading since the start
            if (x.p.baselineObservedAt === null) {
              return zh ? `${used}（待起算后读数）` : `${used} (awaiting reading since tracking start)`;
            }
            const since = (x.p.dropPct ?? 0).toFixed(1);
            return zh ? `${used}（起算后 ${since}%）` : `${used} (${since}% since tracking start)`;
          })
          .join(" · ")}`;

  // Overall quota & reconciliation status for KPI Card 3 ("是不是都统计到位了")
  const sq = board.sharedQuota;
  const activeImpliedPool =
    [gw, tpw].find((p) => p?.impliedTotalPoolUsd !== null && (p?.impliedTotalPoolUsd ?? 0) > 0) ||
    [g5, tp5].find((p) => p?.impliedTotalPoolUsd !== null && (p?.impliedTotalPoolUsd ?? 0) > 0);

  let statusBadge = "";
  let reconciliationSub = "";

  if (!sq.configured) {
    statusBadge = `<span class="ntag ntag-gray">${zh ? "待采集总周限额" : "Awaiting Quota Sync"}</span>`;
    reconciliationSub = zh
      ? "任一成员执行 agy-board sync 即自动读取官方总周限额"
      : "Run agy-board sync on any member machine to read official limits";
  } else if (sq.reconciliationStatus === "unattributed") {
    statusBadge = `<span class="ntag ntag-over">${zh ? "⚠️ 掉点未归因" : "Unattributed Drop"}</span>`;
    reconciliationSub = zh
      ? "官方周限额已有消耗，但未收到同模型池本地会话（请检查漏装客户端的设备）"
      : "Official pool dropped with 0 reported tokens; check for unsynced devices";
  } else if (sq.reconciliationStatus === "pending_sync") {
    statusBadge = `<span class="ntag ntag-warn">${zh ? `⏳ 待核对 (${sq.coveredMembers}/${sq.memberCount} 已对齐)` : `Pending (${sq.coveredMembers}/${sq.memberCount})`}</span>`;
    reconciliationSub = describePendingSync(sq.missingDetails, now, zh);
  } else if (sq.reconciliationStatus === "idle") {
    // In a cycle that began before tracking start, "idle" means no drop since then, not a full pool
    const evalUiPools = [gw, tpw].some((p) => p?.remainingPct !== null && p?.remainingPct !== undefined)
      ? [gw, tpw]
      : [g5, tp5];
    const partialPools = evalUiPools.filter(
      (p): p is SharedPoolStatus => Boolean(p?.partialCycle && (p.consumedPct ?? 0) > 0.1),
    );
    if (partialPools.length > 0) {
      // Name every such pool: each has its own used share, and some may still await a first reading.
      // What is left out is everything used before the first reading after the start, not only before the start.
      const used = partialPools.map((p) => `${poolShortLabel(p, zh)} ${(p.consumedPct ?? 0).toFixed(1)}%`);
      const awaiting = partialPools.filter((p) => p.baselineObservedAt === null).map((p) => poolShortLabel(p, zh));
      // Until a pool has its first reading after the start, nothing is known about its drop since then
      statusBadge =
        awaiting.length > 0
          ? `<span class="ntag ntag-gray">${zh ? "⏳ 待起算后读数" : "Awaiting reading since tracking start"}</span>`
          : `<span class="ntag ntag-good">${zh ? "✓ 起算后未消耗" : "✓ No drop since tracking start"}</span>`;
      reconciliationSub = zh
        ? `本周期始于统计起算之前，起算后首次读数前已用的 ${used.join("、")} 不参与分摊${
            awaiting.length > 0 ? `；${awaiting.join("、")} 还在等这次读数` : ""
          }`
        : `Cycle began before tracking start; ${used.join(", ")} used before the first reading after it ${
            used.length > 1 ? "are" : "is"
          } not attributed${
            awaiting.length > 0 ? `; ${awaiting.join(", ")} ${awaiting.length > 1 ? "are" : "is"} still awaiting that reading` : ""
          }`;
    } else {
      statusBadge = `<span class="ntag ntag-good">${zh ? "✓ 满额未消耗 (100%)" : "✓ Full (100%)"}</span>`;
      reconciliationSub = zh
        ? `本轮官方周限额尚未掉点（在线 ${board.summary.onlineCount}/${board.summary.memberCount}）`
        : "0% official pool drop in current cycle";
    }
  } else {
    statusBadge = `<span class="ntag ntag-good">${zh ? `✓ 全员统计到位 (${sq.coveredMembers}/${sq.memberCount})` : `✓ Reconciled (${sq.coveredMembers}/${sq.memberCount})`}</span>`;
    reconciliationSub = activeImpliedPool?.impliedTotalPoolUsd
      ? zh
        ? `反推 ${activeImpliedPool.label} 100% 总池 ≈ ${formatUsd(activeImpliedPool.impliedTotalPoolUsd)} ($${(activeImpliedPool.usdPerPct ?? 0).toFixed(2)}/1%)`
        : `Implied 100% ${activeImpliedPool.label} ≈ ${formatUsd(activeImpliedPool.impliedTotalPoolUsd)}`
      : zh
        ? "全员同步水位已覆盖官方额度采样点，账实对齐"
        : "All members synced past quota observation timestamp";
  }

  // Sort members according to active column
  const sortedMembers = [...board.members].sort((a, b) => {
    if (state.sortBy === "tokens") return b.totalTokens - a.totalTokens || b.estUsd - a.estUsd;
    if (state.sortBy === "drop") return b.weeklyPoolDropSharePct - a.weeklyPoolDropSharePct || b.sharePct - a.sharePct;
    return b.sharePct - a.sharePct || b.totalTokens - a.totalTokens;
  });

  const activeShareMembers = sortedMembers.filter((m) => m.sharePct > 0);
  const ribbonSegments =
    activeShareMembers.length > 0
      ? activeShareMembers
          .map(
            (m) =>
              `<div class="ribbon-seg" style="width:${m.sharePct}%;background:${escapeHtml(m.color)}" data-toggle-member="${escapeHtml(m.id)}" title="${escapeHtml(m.name)} ${m.sharePct.toFixed(1)}%"></div>`,
          )
          .join("")
      : `<div class="ribbon-seg" style="width:100%;background:var(--surface-strong)"></div>`;

  // Removed members' in-cycle usage still explains part of each pool's drop: show where it went,
  // otherwise current members' shares visibly fall short of the pool's used percentage.
  // Keyed by member id: names are not unique, two removed "Carol"s must not merge.
  const removedShares = new Map<string, { name: string; parts: string[] }>();
  for (const p of board.sharedQuota.pools) {
    for (const sh of p.memberShares) {
      if (!sh.removed || sh.attributedDropPct <= 0) continue;
      const poolLabel = poolShortLabel(p, zh);
      const entry = removedShares.get(sh.memberId) ?? { name: sh.memberName, parts: [] };
      entry.parts.push(`${poolLabel} ${sh.attributedDropPct.toFixed(1)}%`);
      removedShares.set(sh.memberId, entry);
    }
  }
  const removedSharesNote =
    removedShares.size > 0
      ? `<div class="mono" style="font-size:11px;color:var(--muted);padding:8px 14px 10px">${escapeHtml(
          zh
            ? `已移除成员本周期的用量仍计入分摊：${[...removedShares.values()].map((r) => `${r.name}（${r.parts.join("、")}）`).join("；")}`
            : `Removed members' usage this cycle still counts: ${[...removedShares.values()].map((r) => `${r.name} (${r.parts.join(", ")})`).join("; ")}`,
        )}</div>`
      : "";
  // Weekly estimates are only as fresh as the oldest reading behind a weekly pool that has a drop
  const weeklyReadTimes = sq.configured
    ? [gw, tpw].flatMap((p) => (p?.observedAt && (p.dropPct ?? 0) > 0 ? [p.observedAt] : []))
    : [];
  const weeklyReadAt = weeklyReadTimes.length > 0 ? Math.min(...weeklyReadTimes) : null;
  const weeklyReadHint =
    weeklyReadAt === null
      ? ""
      : zh
        ? now - weeklyReadAt < 60_000
          ? " · 周池估算截至刚刚读数"
          : ` · 周池估算截至 ${formatRelativeAgo(weeklyReadAt, now, "zh")}的读数`
        : ` · Wk estimates as of reading ${formatRelativeAgo(weeklyReadAt, now, "en")}`;

  const ribbonLegend =
    activeShareMembers.length > 0
      ? activeShareMembers
          .map(
            (m) =>
              `<span class="legend-item" data-toggle-member="${escapeHtml(m.id)}"><i class="dot" style="background:${escapeHtml(m.color)}"></i>${escapeHtml(m.name)} <strong class="mono">${m.sharePct.toFixed(1)}%</strong></span>`,
          )
          .join("")
      : `<span style="color:var(--muted)">${zh ? "当前窗口暂无已上报 Token 用量" : "No usage reported in this window"}</span>`;

  const memberTableContent =
    sortedMembers.length === 0
      ? `
        <div class="empty-pane">
          <h3>${zh ? "欢迎使用 agy-board 家庭组看板" : "Welcome to agy-board"}</h3>
          <p style="font-size:12.5px;color:var(--body);margin-bottom:12px">${zh ? "点击右上角「家庭组管理」创建家庭成员，复制生成的入组命令在终端运行即可完成零配置自动同步：" : "Click Family Admin at top-right to create your first member and copy the join command:"}</p>
          <button class="btn btn-primary" data-action="open-manage">${zh ? "打开家庭组管理创建成员" : "Open Family Admin"}</button>
        </div>
      `
      : `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>${zh ? "家庭成员" : "Member"}</th>
                <th class="sortable ${state.sortBy === "drop" ? "active-sort" : ""}" data-sort="drop">${zh ? "分配份额与进度" : "Allocation & Drop"}${state.sortBy === "drop" ? `<span class="sort-ind">↓</span>` : ""}</th>
                <th class="r sortable ${state.sortBy === "share" ? "active-sort" : ""}" data-sort="share">${zh ? "已上报用量占比" : "Usage Share"}${state.sortBy === "share" ? `<span class="sort-ind">↓</span>` : ""}</th>
                <th class="r sortable ${state.sortBy === "tokens" ? "active-sort" : ""}" data-sort="tokens">${zh ? "Tokens / 轮次" : "Tokens / Turns"}${state.sortBy === "tokens" ? `<span class="sort-ind">↓</span>` : ""}</th>
                <th class="c">${zh ? "主要模型与端" : "Top Model & Surface"}</th>
              </tr>
            </thead>
            <tbody>
              ${sortedMembers
                .map((m) => {
                  const expanded = state.expandedMembers.has(m.id);
                  const isMe = board.viewer.memberId === m.id;
                  const primaryDev = m.devices[0];
                  const progressRatio = Math.min(100, m.personalQuotaUsedPct);
                  const meterTone =
                    m.personalQuotaUsedPct >= 100
                      ? "over"
                      : m.personalQuotaUsedPct >= 80
                        ? "warn"
                        : "ok";

                  const acctPill =
                    m.accountStatus === "mismatch"
                      ? `<span class="ntag ntag-warn">${zh ? "非家庭组号 · 免计" : "Non-family · Excluded"}</span>`
                      : "";

                  const emailSpan = m.emailHint
                    ? `<span style="color:var(--body)">${m.accountStatus === "verified" ? `<span style="color:var(--good)">✓</span> ` : ""}${escapeHtml(m.emailHint)}</span>`
                    : "";

                  const surfLabel =
                    m.totalTokens === 0
                      ? "—"
                      : m.desktopPct >= m.cliPct
                        ? `IDE ${m.desktopPct.toFixed(0)}%`
                        : `CLI ${m.cliPct.toFixed(0)}%`;

                  return `
                    <tr class="member-row ${isMe ? "is-me" : ""} ${expanded ? "is-expanded" : ""}" data-toggle-member="${escapeHtml(m.id)}">
                      <td>
                        <div class="member-cell">
                          <span class="toggle-tri ${expanded ? "open" : ""}">▸</span>
                          <div>
                            <div class="member-name-row">
                              <i class="dot" style="background:${escapeHtml(m.color)}"></i>
                              <span class="member-name">${escapeHtml(m.name)}</span>
                              ${m.role === "admin" ? `<span class="ntag ntag-gray">${zh ? "管理员" : "Admin"}</span>` : ""}
                              ${isMe ? `<span class="ntag ntag-tier">${zh ? "我" : "Me"}</span>` : ""}
                              ${m.lastClientVersion ? `<span class="ntag ntag-ver">CLI v${escapeHtml(m.lastClientVersion)}</span>` : ""}
                            </div>
                            ${acctPill ? `<div style="margin-top:4px">${acctPill}</div>` : ""}
                            <div class="member-sub">
                              <span><i class="live-dot ${m.online ? "on" : "off"}"></i> ${m.online ? (zh ? "在线" : "Online") : zh ? "离线" : "Offline"} ${formatRelativeAgo(m.lastSeenAt, now, state.lang)}</span>
                              ${emailSpan}
                            </div>
                            ${
                              primaryDev
                                ? `<div class="member-dev-row">
                                     <span class="dev-tag-chip">${escapeHtml(primaryDev.tag)}</span>
                                     <span style="color:var(--body);font-weight:500">${escapeHtml(primaryDev.platform)}</span>
                                     <span class="dev-cnt-chip">${m.devices.length} ${zh ? "台" : "dev"}</span>
                                   </div>`
                                : ""
                            }
                          </div>
                        </div>
                      </td>
                      <td>
                        <div class="meter-box" title="${zh ? `个人限额进度 ${m.personalQuotaUsedPct.toFixed(1)}%（占${weeklySourceLabel(m, true) ? ` ${weeklySourceLabel(m, true)}池 ` : "周池 "}${m.weeklyPoolDropSharePct.toFixed(1)}% / 限额 ${Number(m.allocatedPct.toFixed(1))}%）` : `Personal quota progress ${m.personalQuotaUsedPct.toFixed(1)}% (${weeklySourceLabel(m, false) ? `${weeklySourceLabel(m, false)} pool ` : ""}${m.weeklyPoolDropSharePct.toFixed(1)}% / ${Number(m.allocatedPct.toFixed(1))}%)`}">
                          <div class="meter-top">
                            <span class="mono" style="font-weight:600">${
                              sq.configured
                                ? `${zh ? "估算" : "Est."}${weeklySourceLabel(m, zh) ? ` ${weeklySourceLabel(m, zh)}` : ""} ${m.weeklyPoolDropSharePct.toFixed(1)}%`
                                : `${zh ? "占比" : "Share"} ${m.sharePct.toFixed(1)}%`
                            }</span>
                            ${
                              board.viewer.scope === "admin"
                                ? `<button type="button" data-action="jump-edit-member" data-id="${escapeHtml(m.id)}" title="${zh ? "点击调整该成员配额比例" : "Click to edit member quota"}" style="background:none;border:0;padding:0;color:var(--muted);font-size:11px;cursor:pointer;text-decoration:underline dotted;text-underline-offset:2px">${escapeHtml(formatCapLabel(m, zh))} ✎</button>`
                                : `<span style="color:var(--muted);font-size:11px">${escapeHtml(formatCapLabel(m, zh))}</span>`
                            }
                          </div>
                          <div class="meter-track">
                            <div class="meter-fill ${meterTone}" style="width:${progressRatio.toFixed(1)}%"></div>
                          </div>
                          ${
                            sq.configured && m.personalQuotaUsedPct > 0
                              ? `<div style="font-size:10.5px;color:var(--muted);margin-top:3px" class="mono">${zh ? `已用个人份额 ${m.personalQuotaUsedPct.toFixed(1)}%` : `${m.personalQuotaUsedPct.toFixed(1)}% of personal cap`}</div>`
                              : ""
                          }
                        </div>
                      </td>
                      <td class="r">
                        <div class="spend-cell">${m.sharePct.toFixed(1)}%</div>
                        ${sq.configured ? `<div class="sub-cell mono">${weeklySourceLabel(m, zh) ? (zh ? `占 ${weeklySourceLabel(m, true)}池` : `${weeklySourceLabel(m, false)} pool`) : zh ? "占周池" : "Wk pool"} ${m.weeklyPoolDropSharePct.toFixed(1)}%</div>` : ""}
                        <div class="sub-cell mono">${zh ? "参考" : "Est."} ${formatUsd(m.estUsd)}</div>
                      </td>
                      <td class="r">
                        <div class="spend-cell">${formatTokens(m.totalTokens)}</div>
                        <div class="sub-cell mono">${m.steps} ${zh ? "轮" : "turns"}${m.totalTokens > 0 ? ` · ${m.cacheHitPct.toFixed(1)}% ${zh ? "缓存" : "cache"}` : ""}</div>
                      </td>
                      <td class="c">
                        <div style="font-size:12.5px;font-weight:500;color:var(--ink)">${m.topModel ? `${escapeHtml(m.topModel.label)}${m.models.length > 1 ? ` <span class="mono" style="font-size:11px;color:var(--muted)">${m.topModel.sharePct.toFixed(0)}%</span>` : ""}` : "—"}</div>
                        <div class="sub-cell mono">${surfLabel}</div>
                      </td>
                    </tr>
                    ${
                      expanded
                        ? `<tr class="detail-row"><td colspan="5">${renderExpandedMemberDetail(m, board, now, zh)}</td></tr>`
                        : ""
                    }
                  `;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      `;

  // Right Column: Models + Pastel Token Composition Strip
  const modelsListHtml =
    board.models.length === 0
      ? `<div style="font-size:12px;color:var(--muted);padding:12px 0">${zh ? "当前窗口暂无模型消耗数据" : "No model usage in this window"}</div>`
      : board.models
          .slice(0, 5)
          .map((mod, idx) => {
            const c = MODEL_COLORS[idx % MODEL_COLORS.length]!;
            return `
              <div>
                <div class="model-row">
                  <span class="model-name"><i class="dot" style="background:${c}"></i>${escapeHtml(mod.label)}</span>
                  <span class="mono" style="font-weight:600">${mod.sharePct.toFixed(1)}% <span style="color:var(--muted);font-weight:400">(${formatUsd(mod.estUsd)})</span></span>
                </div>
                <div class="meter-track" style="height:4px">
                  <div class="meter-fill" style="width:${Math.max(2, Math.min(100, mod.sharePct))}%;background:${c}"></div>
                </div>
                <div class="model-meta">
                  <span>${formatTokens(mod.tokens)} · ${mod.steps} ${zh ? "轮" : "turns"}</span>
                  <span>${escapeHtml(mod.rateLabel)}</span>
                </div>
              </div>
            `;
          })
          .join("");

  const s = board.summary;
  const tokPartsSum = Math.max(1, s.cacheReadTokens + s.inputTokens + s.outputTokens + s.thinkingTokens);
  const pCache = (s.cacheReadTokens / tokPartsSum) * 100;
  const pInput = (s.inputTokens / tokPartsSum) * 100;
  const pOut = (s.outputTokens / tokPartsSum) * 100;
  const pThink = (s.thinkingTokens / tokPartsSum) * 100;

  const periodTitle =
    state.period === "today"
      ? zh
        ? "今日家庭组总用量"
        : "Today's Family Usage"
      : state.period === "7d"
        ? zh
          ? "近 7 天家庭组总用量"
          : "7-Day Family Usage"
        : zh
          ? "近 30 天家庭组总用量"
          : "30-Day Family Usage";

  const trendSeries = board.trends[state.trendGranularity];

  return `
    <div class="app-frame">
      <header class="topbar">
        <div class="brand-cluster">
          <span class="brand-mark">${BRAND_MARK_SVG}</span>
          <span class="brand-title">${escapeHtml(board.boardTitle)}</span>
          <button type="button" class="version-pill" data-action="open-guide" style="cursor:pointer">v${escapeHtml(board.serverVersion)}</button>
          <div class="sync-pill">
            <span class="sync-dot ${state.loading ? "fetching" : state.refreshSec === 0 ? "paused" : ""}"></span>
            <span>${escapeHtml(state.lastSyncedClock || "--:--:--")}</span>
            <span style="opacity:0.4">·</span>
            <select class="sync-select" id="refresh-interval-select" aria-label="自动刷新间隔">
              <option value="15" ${state.refreshSec === 15 ? "selected" : ""}>15s</option>
              <option value="30" ${state.refreshSec === 30 ? "selected" : ""}>30s</option>
              <option value="60" ${state.refreshSec === 60 ? "selected" : ""}>60s</option>
              <option value="0" ${state.refreshSec === 0 ? "selected" : ""}>${zh ? "暂停" : "Off"}</option>
            </select>
            <button type="button" class="icon-refresh ${state.loading ? "spinning" : ""}" data-action="refresh" title="${zh ? "立即刷新" : "Refresh now"}">${REFRESH_ICON_SVG}</button>
          </div>
        </div>

        <div class="header-controls">
          <div class="seg-group">
            <button type="button" class="${state.period === "today" ? "active" : ""}" data-period="today">${zh ? `今日 · ${todayMd}` : `Today · ${todayMd}`}</button>
            <button type="button" class="${state.period === "7d" ? "active" : ""}" data-period="7d">${zh ? "近 7 天" : "7 Days"}</button>
            <button type="button" class="${state.period === "30d" ? "active" : ""}" data-period="30d">${zh ? "近 30 天" : "30 Days"}</button>
          </div>
          <div class="seg-group">
            <button type="button" class="${state.sourceFilter === "all" ? "active" : ""}" data-source="all">${zh ? "全部" : "All"}</button>
            <button type="button" class="${state.sourceFilter === "desktop" ? "active" : ""}" data-source="desktop">${zh ? "桌面 IDE" : "Desktop IDE"}</button>
            <button type="button" class="${state.sourceFilter === "cli" ? "active" : ""}" data-source="cli">CLI</button>
          </div>
        </div>

        <div class="header-actions">
          <button type="button" class="btn" data-action="open-guide">${zh ? "加入指南" : "Join Guide"}</button>
          <button type="button" class="btn" data-action="export-csv">↓ ${zh ? "导出 CSV" : "Export CSV"}</button>
          <button type="button" class="btn" style="padding:0 8px" data-action="toggle-lang">${zh ? "EN" : "中文"}</button>
          <button type="button" class="btn btn-icon" data-action="toggle-theme" title="${zh ? "切换亮/暗色主题" : "Toggle theme"}">${state.theme === "dark" ? "☀" : "☾"}</button>
          <a class="btn btn-icon" href="https://github.com/Kosthi/agy-board" target="_blank" rel="noreferrer" title="GitHub">${GITHUB_ICON_SVG}</a>
          <button type="button" class="btn btn-primary" data-action="open-manage">${zh ? "家庭组管理" : "Family Admin"}</button>
        </div>
      </header>

      <main class="shell">
        ${
          state.latestInvite && !state.showManageModal
            ? `<div class="invite-box" style="margin-top:0;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
                 <span style="font-size:12.5px">🎉 <strong>${escapeHtml(state.latestInvite.member.name)}</strong> ${zh ? "入组命令已就绪：" : "join command:"} <code class="mono">agy-board join "${escapeHtml(state.latestInvite.inviteUri)}"</code></span>
                 <div style="display:flex;gap:6px">
                   <button class="btn btn-sm btn-primary" data-copy="agy-board join &quot;${escapeHtml(state.latestInvite.inviteUri)}&quot;">${zh ? "一键复制" : "Copy"}</button>
                   <button class="btn btn-sm" data-action="dismiss-invite">✕</button>
                 </div>
               </div>`
            : ""
        }

        <!-- Row 1: 4 Crisp Hairline KPI Cards -->
        <section class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-head">
              <span>${zh ? "共享订阅额度" : "Shared Subscription Quota"}</span>
              <span style="display:inline-flex;align-items:center;gap:5px">
                ${tierShort ? `<span class="ntag ntag-tier">${escapeHtml(tierShort)}</span>` : ""}
                <span>${board.sharedQuota.observedAt ? formatRelativeAgo(board.sharedQuota.observedAt, now, state.lang) : zh ? "待同步" : "pending"}</span>
              </span>
            </div>
            <div class="mq-rows">
              <div class="mq-family-row">
                <span class="mq-fam-lbl">Gemini</span>
                ${renderQuotaMiniCell("5h", g5, now)}
                ${renderQuotaMiniCell(zh ? "周" : "Wk", gw, now)}
              </div>
              <div class="mq-family-row">
                <span class="mq-fam-lbl">Claude</span>
                ${renderQuotaMiniCell("5h", tp5, now)}
                ${renderQuotaMiniCell(zh ? "周" : "Wk", tpw, now)}
              </div>
            </div>
            <div class="kpi-sub" style="display:flex;justify-content:space-between;gap:8px">
              <span class="mono">${escapeHtml(
                s.consensusAccountLabel ||
                  (sq.latestContributorName
                    ? zh
                      ? `由 ${sq.latestContributorName} 同步 (${sq.contributorCount} 人校验)`
                      : `Synced by ${sq.latestContributorName}`
                    : zh
                      ? "待成员同步 agy usage"
                      : "Pending agy usage sync"),
              )}</span>
              <span style="color:${quotaStale ? "var(--warn)" : "var(--muted)"}">${
                !sq.configured
                  ? zh
                    ? "未采集"
                    : "Unconfigured"
                  : quotaStale
                    ? zh
                      ? "缓存偏旧 · 待后台刷新"
                      : "Stale · awaiting sync"
                    : weeklyUsedText
              }</span>
            </div>
          </div>

          <div class="kpi-card">
            <div class="kpi-head">
              <span>${periodTitle}</span>
              <span class="mono" style="font-size:10.5px">${escapeHtml(resetHints.join(" · "))}</span>
            </div>
            <div class="kpi-val">${formatTokens(s.totalTokens)} <span style="font-size:17px;color:var(--body)">Tokens</span></div>
            <div class="kpi-sub mono">${s.totalSteps.toLocaleString()} ${zh ? "轮" : "turns"} · ${zh ? "参考" : "Est."} ${formatUsd(s.totalUsd)}</div>
          </div>

          <div class="kpi-card">
            <div class="kpi-head">
              <span>${zh ? "总周限额对账状态" : "Quota Reconciliation"}</span>
              <span class="mono">${zh ? "在线" : "Online"} ${s.onlineCount}/${s.memberCount} (${s.maxMembers})</span>
            </div>
            <div>${statusBadge}</div>
            <div class="kpi-sub">${escapeHtml(reconciliationSub)}</div>
          </div>

          <div class="kpi-card">
            <div class="kpi-head">
              <span>${zh ? "缓存命中与端侧" : "Cache Hit & Surface"}</span>
              <span class="mono">IDE ${s.desktopPct.toFixed(0)}% · CLI ${s.cliPct.toFixed(0)}%</span>
            </div>
            <div class="kpi-val">${s.cacheHitPct.toFixed(1)}%</div>
            <div class="kpi-sub mono">${zh ? "省约参考" : "Saved"} ${formatUsd(s.cacheSavedUsd)} · ${zh ? "思考" : "Think"} ${formatTokens(s.thinkingTokens)}</div>
          </div>
        </section>

        <!-- Row 2: Two-Pane Workspace Grid -->
        <section class="workspace-grid">
          <div class="panel-card">
            <div class="panel-head">
              <div class="panel-title-wrap">
                <h2 class="panel-h2">${zh ? "成员配额与已上报用量" : "Member Quota & Reported Usage"}</h2>
                <span class="panel-caption">${zh ? `上限 ${s.maxMembers} 人${weeklyResetCaption}（历史用量单调保留）${weeklyReadHint} · 点击成员展开` : `Max ${s.maxMembers} seats · monotonic history preserved${weeklyReadHint} · click row to expand`}</span>
              </div>
            </div>
            <div class="ribbon-strip">
              <div class="ribbon-track">${ribbonSegments}</div>
              <div class="legend-list">
                <span style="color:var(--muted)">${zh ? "已上报用量占比" : "Usage Share"}</span>
                ${ribbonLegend}
              </div>
            </div>
            ${memberTableContent}
            ${removedSharesNote}
          </div>

          <div class="telemetry-col">
            <div class="panel-card">
              <div class="panel-head">
                <h2 class="panel-h2">${
                  state.trendGranularity === "hourly"
                    ? zh
                      ? "最近 24 小时用量占比节律"
                      : "24-Hour Usage Rhythm"
                    : state.trendGranularity === "daily"
                      ? zh
                        ? "近 14 日家庭用量走势"
                        : "14-Day Daily Trend"
                      : zh
                        ? "近 4 周家庭用量走势"
                        : "4-Week Trend"
                }</h2>
                <div class="seg-group">
                  <button class="${state.trendGranularity === "hourly" ? "active" : ""}" data-granularity="hourly">${zh ? "24 小时" : "24h"}</button>
                  <button class="${state.trendGranularity === "daily" ? "active" : ""}" data-granularity="daily">${zh ? "按日走势" : "Daily"}</button>
                  <button class="${state.trendGranularity === "weekly" ? "active" : ""}" data-granularity="weekly">${zh ? "按周" : "Weekly"}</button>
                </div>
              </div>
              <div class="panel-body">
                <div class="svg-wrap">
                  <div class="chart-tip" id="chart-hover-tip" style="${state.hoveredTrendText ? "" : "display:none"}">${escapeHtml(state.hoveredTrendText)}</div>
                  ${renderRhythmSvgChart(trendSeries, board.members)}
                </div>
              </div>
            </div>

            <div class="panel-card">
              <div class="panel-head">
                <h2 class="panel-h2">${zh ? "模型使用占比" : "Model Mix"}</h2>
                <span class="panel-caption mono">${zh ? "校准定价" : "Calibrated"} · $/1M In/Out/Cache</span>
              </div>
              <div class="panel-body">
                <div class="model-list">${modelsListHtml}</div>
                <div class="tok-strip">
                  <div class="tok-strip-head">
                    <span style="font-weight:600;color:var(--ink)">${zh ? "Token 构成" : "Token Mix"}</span>
                    <span class="mono" style="color:var(--good)">${s.cacheHitPct.toFixed(1)}% ${zh ? "缓存命中" : "cache hit"}</span>
                  </div>
                  <div class="tok-bar">
                    ${pCache > 0 ? `<span style="width:${pCache.toFixed(1)}%;background:var(--tl-cache)"></span>` : ""}
                    ${pInput > 0 ? `<span style="width:${pInput.toFixed(1)}%;background:var(--tl-input)"></span>` : ""}
                    ${pOut > 0 ? `<span style="width:${pOut.toFixed(1)}%;background:var(--tl-output)"></span>` : ""}
                    ${pThink > 0 ? `<span style="width:${pThink.toFixed(1)}%;background:var(--tl-think)"></span>` : ""}
                  </div>
                  <div class="tok-legend">
                    <span><i class="dot" style="background:var(--tl-cache)"></i>${zh ? "缓存" : "Cache"} ${formatTokens(s.cacheReadTokens)}</span>
                    <span><i class="dot" style="background:var(--tl-input)"></i>${zh ? "输入" : "In"} ${formatTokens(s.inputTokens)}</span>
                    <span><i class="dot" style="background:var(--tl-output)"></i>${zh ? "输出" : "Out"} ${formatTokens(s.outputTokens)}</span>
                    <span><i class="dot" style="background:var(--tl-think)"></i>${zh ? "思考" : "Think"} ${formatTokens(s.thinkingTokens)}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <footer class="foot">
          <span>${zh ? "隐私承诺：客户端仅只读扫描本地 SQLite 数值元数据并调用官方 agy usage，绝不上传 Prompt、代码、文件路径或 Google 凭据。" : "Privacy Guarantee: Read-only numeric SQLite scan & official agy usage CLI only. Zero prompts, paths, or Google credentials ever leave your device."}</span>
          <span class="mono">
            <a class="foot-link" href="https://github.com/Kosthi/agy-board" target="_blank" rel="noreferrer">GitHub</a> · agy-board v${escapeHtml(board.serverVersion)} · MIT
          </span>
        </footer>
      </main>

      ${renderGuideModal(state)}
      ${renderManageModal(state, board)}
      ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ""}
    </div>
  `;
}
