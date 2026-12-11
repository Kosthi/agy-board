use clap::{Parser, Subcommand, ValueEnum};

#[derive(Debug, Parser)]
#[command(
    name = "agy-board",
    version,
    about = "100% 符合 Google ToS、极致低开销的 Antigravity 家庭组共享额度记账与对账看板客户端"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Debug, Subcommand)]
pub enum Commands {
    /// 通过邀请链接加入家庭组看板并执行首次同步
    Join {
        /// 管理员生成的邀请链接 (agyboard://join?d=...)
        invite_uri: String,
        /// 可选：同时保存管理员密钥以便本机执行 invite 管理操作
        #[arg(long, env = "AGY_BOARD_ADMIN_KEY")]
        admin_key: Option<String>,
        /// 加入后不自动安装无感同步 Hook
        #[arg(long)]
        no_hook: bool,
    },
    /// 查看本机 Token 扫描统计、官方 5h/周剩余额度与家庭组实时看板状态
    Status {
        /// 统计窗口 (today | 7d | 30d)
        #[arg(long, default_value = "today")]
        period: String,
        /// 仅展示本地会话与官方 CLI 额度，不请求远端看板
        #[arg(long)]
        local: bool,
    },
    /// 扫描本地会话数据库增量小时桶并同步至家庭组看板
    Sync {
        /// 忽略增量指纹缓存，全量重新扫描并上报近 31 天小时桶
        #[arg(long)]
        full: bool,
        /// 强制调用 `agy usage --json` 刷新 5h/周官方剩余额度
        #[arg(long)]
        refresh_quota: bool,
        /// 仅在本地构建并打印脱敏上报 JSON 载荷，不发送网络请求
        #[arg(long)]
        dry_run: bool,
        /// 后台静默模式（供 Stop Hook 无窗口派生使用）
        #[arg(long, hide = true)]
        bg: bool,
        /// 尾缘补发：等到这个时间（毫秒时间戳）节流窗口结束后再同步，期间已有别的同步就跳过（供 Hook 派生使用）
        #[arg(long, hide = true)]
        trailing_due_ms: Option<i64>,
    },
    /// 从 GitHub Release 更新客户端（校验 SHA-256 后替换；后台同步每天也会自动检查一次）
    Update {
        /// 只检查有没有新版本，不安装
        #[arg(long)]
        check: bool,
        /// 开启或关闭后台自动更新 (on | off)
        #[arg(long, value_enum)]
        auto: Option<AutoUpdateToggle>,
    },
    /// 管理 Antigravity 无阻塞 Hook (`~/.gemini/config/hooks.json`) 与 `statusLine` 串联
    Hook {
        /// 操作类型：on（开启）、off（关闭）、status（查看状态，默认）
        #[arg(value_enum, default_value_t = HookAction::Status)]
        action: HookAction,
    },
    /// 创建家庭组成员并生成一键入组邀请链接（需管理员权限或 Admin Key）
    Invite {
        /// 成员显示名称
        name: String,
        /// 可选：绑定成员的家庭组 Gmail（本地仅计算并上传 SHA-256 哈希与脱敏提示，明文绝不出本机）
        #[arg(long)]
        email: Option<String>,
        /// 成员角色 (member | admin)
        #[arg(long, value_enum, default_value_t = MemberRoleArg::Member)]
        role: MemberRoleArg,
        /// 可选：看板地址（未 join 时可直接指定）
        #[arg(long, env = "AGY_BOARD_URL")]
        url: Option<String>,
        /// 可选：管理员密钥（使用 admin 角色成员 Token 时可省略）
        #[arg(long, env = "AGY_BOARD_ADMIN_KEY")]
        admin_key: Option<String>,
    },
    /// 签发一次性免密登录链接并在默认浏览器打开家庭组 Web 看板
    Open {
        /// 仅打印免密登录链接，不自动拉起系统浏览器
        #[arg(long)]
        print_only: bool,
    },
    /// 内部 Hook 事件执行入口（供 Antigravity PreInvocation / Stop / statusLine 调用）
    HookRun {
        #[arg(value_enum)]
        event: HookEventArg,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum HookAction {
    On,
    Off,
    Status,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum AutoUpdateToggle {
    On,
    Off,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum MemberRoleArg {
    Member,
    Admin,
}

impl MemberRoleArg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Member => "member",
            Self::Admin => "admin",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum HookEventArg {
    PreInvocation,
    Stop,
    Statusline,
}

impl HookEventArg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PreInvocation => "pre-invocation",
            Self::Stop => "stop",
            Self::Statusline => "statusline",
        }
    }
}
