use crate::types::normalize_sha256_hex;
use base64::Engine;
use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};

pub const INVITE_SCHEME: &str = "agyboard://join";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InvitePayload {
    pub url: String,
    pub token: String,
    pub member_name: String,
    pub board_title: String,
    pub expected_email_hash: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct WireInvite {
    #[serde(default = "default_v")]
    v: u32,
    #[serde(alias = "url")]
    u: String,
    #[serde(alias = "token")]
    t: String,
    #[serde(default, alias = "memberName", skip_serializing_if = "String::is_empty")]
    m: String,
    #[serde(default, alias = "boardTitle", skip_serializing_if = "String::is_empty")]
    b: String,
    #[serde(
        default,
        alias = "expectedEmailHash",
        skip_serializing_if = "Option::is_none"
    )]
    e: Option<String>,
}

fn default_v() -> u32 {
    1
}

/// Validates and normalizes a board HTTP/HTTPS base URL, rejecting credentials, query/fragment,
/// and cloud metadata / link-local hosts.
pub fn normalize_base_url(raw_url: &str) -> Result<String, String> {
    let trimmed = raw_url.trim().trim_end_matches('/');
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https://", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http://", r)
    } else {
        return Err(format!("看板地址必须以 http:// 或 https:// 开头: {raw_url}"));
    };

    if rest.is_empty() || rest.contains('?') || rest.contains('#') {
        return Err("看板地址不能包含查询参数或锚点".to_string());
    }
    let authority_end = rest.find('/').unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let path = &rest[authority_end..];
    if authority.is_empty() || authority.contains('@') {
        return Err("看板地址不能包含认证凭据".to_string());
    }

    let host = if authority.starts_with('[') {
        let end = authority
            .find(']')
            .ok_or_else(|| "无效的 IPv6 地址格式".to_string())?;
        &authority[1..end]
    } else {
        authority.split(':').next().unwrap_or("")
    };
    let host_low = host.trim_end_matches('.').to_ascii_lowercase();
    if host_low.is_empty()
        || host_low == "metadata"
        || host_low == "metadata.goog"
        || host_low == "metadata.google.internal"
        || host_low == "instance-data"
        || host_low.starts_with("169.254.")
        || host_low.starts_with("fe80:")
        || host_low.starts_with("fe90:")
        || host_low.starts_with("fea0:")
        || host_low.starts_with("feb0:")
        || host_low.starts_with("::ffff:169.254.")
    {
        return Err(format!("禁止连接链路本地或云元数据主机: {host}"));
    }

    Ok(format!("{scheme}{authority}{path}")
        .trim_end_matches('/')
        .to_string())
}

pub fn encode_invite_uri(invite: &InvitePayload) -> Result<String, String> {
    let clean_url = normalize_base_url(&invite.url)?;
    let clean_token = invite.token.trim().to_string();
    if clean_token.is_empty() {
        return Err("邀请 Token 不能为空".to_string());
    }
    let clean_hash = invite
        .expected_email_hash
        .as_deref()
        .and_then(normalize_sha256_hex);

    let wire = WireInvite {
        v: 1,
        u: clean_url,
        t: clean_token,
        m: invite.member_name.trim().chars().take(40).collect(),
        b: invite.board_title.trim().chars().take(60).collect(),
        e: clean_hash,
    };
    let json = serde_json::to_string(&wire).map_err(|e| e.to_string())?;
    let encoded = URL_SAFE_NO_PAD.encode(json.as_bytes());
    Ok(format!("{INVITE_SCHEME}?d={encoded}"))
}

fn decode_base64url(input: &str) -> Result<Vec<u8>, String> {
    let clean = input.trim().replace('+', "-").replace('/', "_");
    let unpadded = clean.trim_end_matches('=');
    URL_SAFE_NO_PAD
        .decode(unpadded)
        .or_else(|_| URL_SAFE.decode(&clean))
        .map_err(|_| "邀请码 Base64URL 解码失败".to_string())
}

pub fn decode_invite_input(raw_input: &str) -> Result<InvitePayload, String> {
    let text = raw_input.trim();
    if text.is_empty() {
        return Err("邀请码不能为空".to_string());
    }

    // Format 1: agyboard://join?d=<base64url> or agyfam://join?d=<base64url>
    if text.starts_with("agyboard://") || text.starts_with("agyfam://") {
        let query = text
            .split_once('?')
            .map(|(_, q)| q)
            .ok_or_else(|| "邀请链接缺少 ?d= 参数".to_string())?;
        let query_clean = query.split('#').next().unwrap_or(query);
        let mut d_param = None;
        for pair in query_clean.split('&') {
            if let Some((k, v)) = pair.split_once('=')
                && k == "d"
            {
                d_param = Some(v);
                break;
            }
        }
        let encoded = d_param.ok_or_else(|| "邀请链接缺少参数 d".to_string())?;
        let decoded_bytes = decode_base64url(encoded)?;
        let wire: WireInvite = serde_json::from_slice(&decoded_bytes)
            .map_err(|_| "邀请码载荷 JSON 解析失败".to_string())?;
        return wire_to_payload(wire);
    }

    // Format 2: Raw JSON object
    if text.starts_with('{') {
        let wire: WireInvite =
            serde_json::from_str(text).map_err(|_| "JSON 邀请载荷格式无效".to_string())?;
        return wire_to_payload(wire);
    }

    // Format 3: "<url> <token>"
    let parts: Vec<&str> = text.split_whitespace().collect();
    if parts.len() >= 2 && (parts[0].starts_with("https://") || parts[0].starts_with("http://")) {
        let url = normalize_base_url(parts[0])?;
        let token = parts[1].trim().to_string();
        if token.is_empty() {
            return Err("邀请 Token 不能为空".to_string());
        }
        return Ok(InvitePayload {
            url,
            token,
            member_name: String::new(),
            board_title: String::new(),
            expected_email_hash: None,
        });
    }

    Err("无法识别邀请码格式，请粘贴管理员生成的 agyboard://join?d=... 邀请链接".to_string())
}

fn wire_to_payload(wire: WireInvite) -> Result<InvitePayload, String> {
    let url = normalize_base_url(&wire.u)?;
    let token = wire.t.trim().to_string();
    if token.is_empty() {
        return Err("邀请码缺少有效的成员 Token".to_string());
    }
    let expected_email_hash = wire.e.as_deref().and_then(normalize_sha256_hex);
    Ok(InvitePayload {
        url,
        token,
        member_name: wire.m.trim().to_string(),
        board_title: wire.b.trim().to_string(),
        expected_email_hash,
    })
}
