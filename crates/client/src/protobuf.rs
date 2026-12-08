/// Zero-copy `&[u8]` Protobuf wire-type scanner (~80 lines of core wire decoding)
/// for Antigravity `gen_metadata` and `steps` metadata blobs.
///
/// PRIVACY INVARIANT: Never inspects or decodes any prompt, reply, file path, or workspace text.
/// Only extracts numeric timestamps, model names/IDs, request dedupe keys, and token counters.
use agy_board_protocol::{is_concrete_model, normalize_raw_model_name};

#[derive(Debug, Clone, Copy)]
enum WireVal<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

fn read_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut val = 0u64;
    let mut shift = 0u32;
    while shift < 70 {
        let b = *buf.get(*pos)?;
        *pos += 1;
        if shift == 63 && b > 1 {
            return None;
        }
        val |= ((b & 0x7f) as u64) << shift;
        if b < 0x80 {
            return Some(val);
        }
        shift += 7;
    }
    None
}

fn iter_wanted<'a, F: FnMut(u32, WireVal<'a>)>(buf: &'a [u8], wanted: &[u32], mut on_field: F) -> Option<()> {
    let mut pos = 0usize;
    while pos < buf.len() {
        let tag = read_varint(buf, &mut pos)?;
        let field_no = (tag >> 3) as u32;
        if field_no == 0 {
            return None;
        }
        match tag & 0x07 {
            0 => {
                let v = read_varint(buf, &mut pos)?;
                if wanted.contains(&field_no) {
                    on_field(field_no, WireVal::Varint(v));
                }
            }
            1 => pos = pos.checked_add(8).filter(|&p| p <= buf.len())?,
            5 => pos = pos.checked_add(4).filter(|&p| p <= buf.len())?,
            2 => {
                let len = usize::try_from(read_varint(buf, &mut pos)?).ok()?;
                let end = pos.checked_add(len).filter(|&p| p <= buf.len())?;
                if wanted.contains(&field_no) {
                    on_field(field_no, WireVal::Bytes(&buf[pos..end]));
                }
                pos = end;
            }
            _ => return None,
        }
    }
    Some(())
}

#[derive(Debug, Clone, Default)]
pub struct RawUsageSlice {
    pub model_id: u64,
    pub uncached_input: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub output: u64,
    pub thinking: u64,
    pub dedupe_keys: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedTurnMeta {
    pub model: String,
    pub model_id: u64,
    pub timestamp_ms: Option<i64>,
    pub usages: Vec<RawUsageSlice>,
}

pub fn decode_timestamp_ms(buf: &[u8]) -> Option<i64> {
    let mut sec = 0u64;
    let mut nanos = 0u64;
    iter_wanted(buf, &[1, 2], |f, v| {
        if let WireVal::Varint(n) = v {
            if f == 1 {
                sec = n;
            } else if f == 2 {
                nanos = n;
            }
        }
    })?;
    (sec > 0).then(|| (sec as i64) * 1000 + (nanos / 1_000_000) as i64)
}

pub fn decode_trajectory_timestamp_ms(buf: &[u8]) -> Option<i64> {
    let mut ts = None;
    iter_wanted(buf, &[2], |_, v| {
        if let WireVal::Bytes(b) = v
            && ts.is_none()
        {
            ts = decode_timestamp_ms(b);
        }
    })?;
    ts
}

fn decode_usage_slice(buf: &[u8]) -> Option<RawUsageSlice> {
    let (mut m_id, mut inp, mut out_raw, mut cw, mut cr, mut f9, mut f10) = (0, 0, 0, 0, 0, 0, 0);
    let mut keys = Vec::new();
    iter_wanted(buf, &[1, 2, 3, 4, 5, 7, 9, 10, 11, 12], |f, v| match (f, v) {
        (1, WireVal::Varint(n)) => m_id = n,
        (2, WireVal::Varint(n)) => inp = n,
        (3, WireVal::Varint(n)) => out_raw = n,
        (4, WireVal::Varint(n)) => cw = n,
        (5, WireVal::Varint(n)) => cr = n,
        (9, WireVal::Varint(n)) => f9 = n,
        (10, WireVal::Varint(n)) => f10 = n,
        (7 | 11 | 12, WireVal::Bytes(b)) => {
            if let Ok(s) = std::str::from_utf8(b) {
                let t = s.trim();
                if !t.is_empty() {
                    keys.push(format!("{f}:{t}"));
                }
            }
        }
        _ => {}
    })?;
    let output = out_raw.max(f9.saturating_add(f10));
    let thinking = if f9 > 0 { output.min(f9) } else { output.min(f10) };
    Some(RawUsageSlice {
        model_id: m_id,
        uncached_input: inp,
        cache_write: cw,
        cache_read: cr,
        output,
        thinking,
        dedupe_keys: keys,
    })
}

pub fn decode_turn_metadata(blob: &[u8], is_step: bool) -> Option<DecodedTurnMeta> {
    let data = if is_step {
        blob
    } else {
        let mut inner = None;
        iter_wanted(blob, &[1], |_, v| {
            if let WireVal::Bytes(b) = v {
                inner = Some(b);
            }
        })?;
        inner?
    };

    let (mut primary_usage, mut ts1, mut ts8, mut ts9_wrap, mut step_m24) = (None, None, None, None, None);
    let (mut gen_m_id, mut gen_n19, mut gen_n21) = (0u64, String::new(), String::new());
    let mut retry_blobs = Vec::new();
    let wanted: &[u32] = if is_step { &[1, 8, 9, 24, 28] } else { &[3, 4, 9, 17, 19, 21] };

    iter_wanted(data, wanted, |f, v| match (is_step, f, v) {
        (true, 1, WireVal::Bytes(b)) => ts1 = decode_timestamp_ms(b),
        (true, 8, WireVal::Bytes(b)) => ts8 = decode_timestamp_ms(b),
        (true, 9, WireVal::Bytes(b)) | (false, 4, WireVal::Bytes(b)) => primary_usage = Some(b),
        (true, 24, WireVal::Bytes(b)) => step_m24 = Some(b),
        (true, 28, WireVal::Bytes(b)) | (false, 17, WireVal::Bytes(b)) => retry_blobs.push(b),
        (false, 3, WireVal::Varint(n)) => gen_m_id = n,
        (false, 9, WireVal::Bytes(b)) => ts9_wrap = Some(b),
        (false, 19, WireVal::Bytes(b)) => {
            if let Ok(s) = std::str::from_utf8(b) {
                gen_n19 = normalize_raw_model_name(s);
            }
        }
        (false, 21, WireVal::Bytes(b)) => {
            if let Ok(s) = std::str::from_utf8(b) {
                gen_n21 = normalize_raw_model_name(s);
            }
        }
        _ => {}
    })?;

    let (mut model_id, mut name_a, mut name_b) = (gen_m_id, gen_n19, gen_n21);
    if let Some(m24) = step_m24 {
        iter_wanted(m24, &[1, 8, 12], |f, v| match (f, v) {
            (1, WireVal::Varint(n)) => model_id = n,
            (12, WireVal::Bytes(b)) => {
                if let Ok(s) = std::str::from_utf8(b) {
                    name_a = normalize_raw_model_name(s);
                }
            }
            (8, WireVal::Bytes(b)) => {
                if let Ok(s) = std::str::from_utf8(b) {
                    name_b = normalize_raw_model_name(s);
                }
            }
            _ => {}
        })?;
    }

    let mut usages = Vec::new();
    if let Some(u_bytes) = primary_usage
        && let Some(u) = decode_usage_slice(u_bytes)
    {
        if model_id == 0 {
            model_id = u.model_id;
        }
        usages.push(u);
    }
    for rb in retry_blobs {
        let mut inner_u = None;
        iter_wanted(rb, &[2], |_, v| {
            if let WireVal::Bytes(b) = v {
                inner_u = Some(b);
            }
        })?;
        if let Some(ub) = inner_u
            && let Some(u) = decode_usage_slice(ub)
        {
            usages.push(u);
        }
    }

    let model = [&name_a, &name_b]
        .into_iter()
        .find(|n| is_concrete_model(n))
        .or_else(|| {
            [&name_a, &name_b]
                .into_iter()
                .find(|n| !n.is_empty() && !n.starts_with("model-") && !n.starts_with("model_"))
        })
        .cloned()
        .unwrap_or_default();

    let timestamp_ms = if is_step {
        ts8.or(ts1)
    } else {
        ts9_wrap.and_then(|w| {
            let mut ts = None;
            let _ = iter_wanted(w, &[4], |_, v| {
                if let WireVal::Bytes(b) = v {
                    ts = decode_timestamp_ms(b);
                }
            });
            ts
        })
    };

    Some(DecodedTurnMeta {
        model,
        model_id,
        timestamp_ms,
        usages,
    })
}
