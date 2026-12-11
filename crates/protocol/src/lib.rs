pub mod invite;
pub mod models;
pub mod types;

pub use invite::*;
pub use models::*;
pub use types::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_request_marks_only_batches_followed_by_more() {
        let mut req: SyncRequest = serde_json::from_value(serde_json::json!({
            "schemaVersion": 1,
            "syncMode": "delta",
            "deviceId": "dev-0001",
            "client": { "kind": "cli", "version": "0.1.3" },
            "account": { "emailHash": null, "source": "none", "status": "unknown" },
            "syncedAt": 0,
            "lookbackDays": 31,
            "buckets": []
        }))
        .unwrap();
        // Requests from older clients carry no flag: each one is a whole sync
        let json = |r: &SyncRequest| serde_json::to_string(r).unwrap();
        assert!(!req.more_batches);
        assert!(!json(&req).contains("moreBatches"));
        req.more_batches = true;
        assert!(json(&req).contains("\"moreBatches\":true"));
    }

    #[test]
    fn shared_pool_status_reads_boards_with_and_without_partial_cycles() {
        let pool = |extra: serde_json::Value| {
            let mut v = serde_json::json!({
                "pool": "gemini-weekly", "label": "Gemini Weekly", "family": "gemini", "window": "weekly",
                "remainingPct": 50.0, "previousPct": null, "dropPct": 10.0, "resetAt": null, "observedAt": 1
            });
            v.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value::<SharedPoolStatus>(v).unwrap()
        };
        // Older workers send neither field
        let old = pool(serde_json::json!({}));
        assert!(!old.partial_cycle);
        assert_eq!(old.baseline_observed_at, None);
        let partial = pool(serde_json::json!({ "partialCycle": true, "baselineObservedAt": 7 }));
        assert!(partial.partial_cycle);
        assert_eq!(partial.baseline_observed_at, Some(7));
    }

    #[test]
    fn email_hash_and_mask_never_leak_plaintext() {
        let h = hash_email_sha256("  Alice.Family@Gmail.com ").unwrap();
        assert_eq!(h.len(), 64);
        assert_eq!(h, hash_email_sha256("alice.family@gmail.com").unwrap());
        assert_eq!(
            mask_email_hint("Alice.Family@Gmail.com").as_deref(),
            Some("al***@gmail.com")
        );
        assert_eq!(mask_email_hint("a@b.co").as_deref(), Some("***@b.co"));
        assert!(normalize_email("not-an-email").is_none());
    }

    #[test]
    fn invite_uri_roundtrip_and_compat() {
        let expected_hash = hash_email_sha256("member@gmail.com");
        let payload = InvitePayload {
            url: "https://agy-board.example.workers.dev/".to_string(),
            token: "agm_test_token_123456".to_string(),
            member_name: "小林".to_string(),
            board_title: "家庭共享组".to_string(),
            expected_email_hash: expected_hash.clone(),
        };
        let uri = encode_invite_uri(&payload).unwrap();
        assert!(uri.starts_with("agyboard://join?d="));
        let decoded = decode_invite_input(&uri).unwrap();
        assert_eq!(decoded.url, "https://agy-board.example.workers.dev");
        assert_eq!(decoded.token, "agm_test_token_123456");
        assert_eq!(decoded.member_name, "小林");
        assert_eq!(decoded.board_title, "家庭共享组");
        assert_eq!(decoded.expected_email_hash, expected_hash);

        // Compatible with agyfam:// scheme
        let compat_uri = uri.replacen("agyboard://", "agyfam://", 1);
        assert_eq!(decode_invite_input(&compat_uri).unwrap(), decoded);

        // Reject SSRF metadata host
        assert!(normalize_base_url("http://169.254.169.254/latest").is_err());
        assert!(normalize_base_url("http://metadata.google.internal").is_err());
    }

    #[test]
    fn model_normalization_and_pricing() {
        assert_eq!(
            normalize_raw_model_name("Gemini 4 Carbon (Medium)"),
            "gemini-4-carbon-medium"
        );
        assert_eq!(rate_model("Gemini 4 Carbon (Medium)"), "gemini-4-carbon");
        assert_eq!(
            normalize_raw_model_name("Claude 4.6 Sonnet"),
            "claude-sonnet-4-6"
        );
        assert_eq!(classify_model_family("gemini-4-neon"), "gemini");
        assert_eq!(classify_model_family("claude-opus-5-5"), "thirdParty");
        assert_eq!(classify_model_family("gpt-oss-120b"), "thirdParty");

        // 1M input ($4.0) + 500k output ($10.0) + 1M cache_read ($0.2) = $14.2
        let usd = estimate_usage_usd("gemini-4-carbon-high", 1_000_000, 500_000, 1_000_000, 0);
        assert!((usd - 14.2).abs() < 1e-6);
    }
}
