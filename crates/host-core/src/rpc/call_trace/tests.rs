use crate::rpc::{handle_request, AppState, JsonRpcError};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tokio::sync::{mpsc, Mutex};

type Host = Arc<Mutex<AppState>>;
fn open(path: &Path) -> Host {
    let mut app = AppState::open(path).unwrap();
    app.handshook = true;
    Arc::new(Mutex::new(app))
}
async fn rpc(host: &Host, method: &str, args: Value) -> Result<Value, JsonRpcError> {
    handle_request(host.clone(), method, args, mpsc::unbounded_channel().0).await
}
async fn turn(host: &Host) -> Value {
    let session = rpc(
        host,
        "session.create",
        json!({"mode":"agent","title":"trace test"}),
    )
    .await
    .unwrap();
    let session = &session["session"]["id"];
    let turn = rpc(host, "session.beginTurn", json!({"sessionId":session}))
        .await
        .unwrap();
    json!({"sessionId":session,"turnId":turn["turnId"]})
}
fn entry(scope: &Value, id: &str, kind: &str, body: &str) -> Value {
    let mut e = json!({"id":id,"kind":kind,"attempt":1,"at":1000,"format":"text","state":"complete","body":body});
    e.as_object_mut()
        .unwrap()
        .extend(scope.as_object().unwrap().clone());
    e
}
async fn read(host: &Host, scope: &Value, id: &str) -> Value {
    let mut args = scope.clone();
    args["id"] = json!(id);
    rpc(host, "session.readCallTrace", args).await.unwrap()
}
async fn settings(host: &Host) -> Value {
    rpc(host, "settings.get", json!({})).await.unwrap()["callTrace"].clone()
}
async fn patch(host: &Host, patch: Value) {
    rpc(host, "settings.set", json!({"callTrace":patch}))
        .await
        .unwrap();
}

#[tokio::test]
async fn call_trace_partial_settings_and_one_shot_claim_are_atomic() {
    let dir = tempfile::tempdir().unwrap();
    let host = open(dir.path());
    assert_eq!(
        settings(&host).await,
        json!({"enabled":true,"rawNextTurn":false,"allowReferencedInspection":false,"maxEntryKiB":256,"quotaMiB":128})
    );
    for bad in [
        json!(null),
        json!([]),
        json!({"rawNextTurn":null}),
        json!({"allowReferencedInspection":null}),
        json!({"allowReferencedInspection":"true"}),
        json!({"allowReferencedInspection":1}),
        json!({"enabled":1}),
        json!({"unknown":false}),
        json!({"maxEntryKiB":0}),
        json!({"maxEntryKiB":1025}),
        json!({"quotaMiB":1.5}),
        json!({"quotaMiB":4097}),
    ] {
        let err = rpc(
            &host,
            "settings.set",
            json!({"theme":"light","callTrace":bad}),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1002);
    }
    assert_eq!(
        rpc(&host, "settings.get", json!({})).await.unwrap()["theme"],
        "dark"
    );
    patch(
        &host,
        json!({"rawNextTurn":true,"enabled":false,"allowReferencedInspection":true}),
    )
    .await;
    let disabled = turn(&host).await;
    assert_eq!(
        rpc(&host, "session.callTracePolicy", disabled.clone())
            .await
            .unwrap()["rawEvents"],
        false
    );
    assert_eq!(settings(&host).await["rawNextTurn"], true);
    patch(&host, json!({"enabled":true,"quotaMiB":4096})).await;
    assert_eq!(
        rpc(
            &host,
            "session.appendCallTrace",
            entry(&disabled, "a", "request", "denied")
        )
        .await
        .unwrap()["ok"],
        false
    );
    let first = turn(&host).await;
    let second = turn(&host).await;
    let (a, b) = tokio::join!(
        rpc(&host, "session.callTracePolicy", first.clone()),
        rpc(&host, "session.callTracePolicy", second.clone())
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_ne!(a["rawEvents"], b["rawEvents"]);
    assert_eq!(
        rpc(&host, "session.callTracePolicy", first.clone())
            .await
            .unwrap(),
        a
    );
    for (target, expected) in [(&first, &a), (&second, &b)] {
        let written = rpc(
            &host,
            "session.appendCallTrace",
            entry(target, "raw", "raw", "observation"),
        )
        .await
        .unwrap();
        assert_eq!(written["ok"], expected["rawEvents"]);
    }
    patch(&host, json!({"maxEntryKiB":1})).await;
    drop(host);
    let host = open(dir.path());
    assert_eq!(
        settings(&host).await,
        json!({"enabled":true,"rawNextTurn":false,"allowReferencedInspection":true,"maxEntryKiB":1,"quotaMiB":4096})
    );
    assert!(host
        .lock()
        .await
        .db
        .get_setting("app")
        .unwrap()
        .unwrap_or(Value::Null)
        .get("callTrace")
        .is_none());
}

#[tokio::test]
async fn call_trace_legacy_settings_do_not_allow_referenced_inspection() {
    let dir = tempfile::tempdir().unwrap();
    let host = open(dir.path());
    let legacy = json!({"enabled":false,"rawNextTurn":true,"maxEntryKiB":8,"quotaMiB":16});
    host.lock()
        .await
        .db
        .conn()
        .execute(
            "UPDATE call_trace_store SET settings=?1 WHERE singleton=1",
            [legacy.to_string()],
        )
        .unwrap();
    drop(host);

    let host = open(dir.path());
    let mut expected = legacy;
    expected["allowReferencedInspection"] = json!(false);
    assert_eq!(settings(&host).await, expected);
    patch(&host, json!({"allowReferencedInspection":true})).await;
    patch(&host, json!({"allowReferencedInspection":false})).await;
    assert_eq!(settings(&host).await, expected);
}

#[tokio::test]
async fn call_trace_preserves_retry_bodies_order_and_session_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let host = open(dir.path());
    let owner = turn(&host).await;
    let other = turn(&host).await;
    let mut forged = owner.clone();
    forged["sessionId"] = other["sessionId"].clone();
    patch(&host, json!({"rawNextTurn":true})).await;
    assert!(rpc(&host, "session.callTracePolicy", forged.clone())
        .await
        .is_err());
    assert_eq!(settings(&host).await["rawNextTurn"], true);
    assert_eq!(
        rpc(
            &host,
            "session.appendCallTrace",
            entry(&owner, "before", "request", "before grant")
        )
        .await
        .unwrap()["ok"],
        false
    );
    rpc(&host, "session.callTracePolicy", owner.clone())
        .await
        .unwrap();
    let shared = "trace-private-\\\"-λ".repeat(100);
    let make_body = |n| {
        json!({"system":shared,"tools":[{"description":shared}],"messages":[{"content":shared},{"content":n}]}).to_string()
    };
    for n in [1, 2] {
        let mut e = entry(&owner, &n.to_string(), "request", &make_body(n));
        e["attempt"] = json!(n);
        e["format"] = json!("json");
        e["at"] = json!(1000 - n); // A wall-clock correction must not reorder retries.
        rpc(&host, "session.appendCallTrace", e.clone())
            .await
            .unwrap();
        rpc(&host, "session.appendCallTrace", e).await.unwrap();
    }
    let used: i64 = host
        .lock()
        .await
        .db
        .conn()
        .query_row("SELECT body_bytes FROM call_trace_store", [], |r| r.get(0))
        .unwrap();
    assert!(
        used < make_body(1).len() as i64,
        "common system, tools and history must not be stored repeatedly"
    );
    assert!(rpc(
        &host,
        "session.appendCallTrace",
        entry(&forged, "forged", "response", "bad")
    )
    .await
    .is_err());
    assert!(rpc(&host, "session.listCallTrace", forged.clone())
        .await
        .is_err());
    forged["id"] = json!("1");
    assert!(rpc(&host, "session.readCallTrace", forged).await.is_err());
    assert_eq!(
        rpc(&host, "session.listCallTrace", other).await.unwrap(),
        json!({"entries":[]})
    );
    drop(host);
    let host = open(dir.path());
    let page = rpc(&host, "session.listCallTrace", owner.clone())
        .await
        .unwrap();
    let entries = page["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["attempt"], 1);
    assert_eq!(entries[1]["attempt"], 2);
    assert!(!page.to_string().contains("trace-private"));
    for n in [1, 2] {
        assert_eq!(
            read(&host, &owner, &n.to_string()).await,
            json!({"state":"complete","body":make_body(n)})
        );
    }
    let no_leak:i64=host.lock().await.db.conn().query_row("SELECT (SELECT COUNT(*) FROM kv WHERE value_json LIKE '%trace-private%') + (SELECT COUNT(*) FROM audit_log WHERE payload_json LIKE '%trace-private%') + (SELECT COUNT(*) FROM messages WHERE session_id=?1)",[owner["sessionId"].as_str().unwrap()],|r|r.get(0)).unwrap();
    assert_eq!(no_leak, 0);
    rpc(&host, "session.delete", json!({"id":owner["sessionId"]}))
        .await
        .unwrap();
    assert!(rpc(&host, "session.listCallTrace", owner).await.is_err());
    let remaining: i64 = host
        .lock()
        .await
        .db
        .conn()
        .query_row(
            "SELECT body_bytes+(SELECT COUNT(*) FROM call_trace_entries) FROM call_trace_store",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 0);
}

#[tokio::test]
async fn call_trace_enforces_live_quota_and_utf8_bounds_and_reports_absences() {
    let dir = tempfile::tempdir().unwrap();
    let host = open(dir.path());
    patch(&host, json!({"maxEntryKiB":1024,"quotaMiB":2})).await;
    let a = turn(&host).await;
    let b = turn(&host).await;
    for (target, text) in [(&a, "a"), (&b, "b")] {
        rpc(&host, "session.callTracePolicy", target.clone())
            .await
            .unwrap();
        rpc(
            &host,
            "session.appendCallTrace",
            entry(target, "same-id", "response", &text.repeat(700_000)),
        )
        .await
        .unwrap();
    }
    patch(&host, json!({"quotaMiB":1,"maxEntryKiB":1})).await;
    assert_eq!(
        read(&host, &a, "same-id").await,
        json!({"body":null,"state":"evicted"})
    );
    assert_eq!(read(&host, &b, "same-id").await["state"], "complete");
    let prefix = "a".repeat(1023);
    rpc(
        &host,
        "session.appendCallTrace",
        entry(&a, "utf8", "toolResult", &format!("{prefix}好")),
    )
    .await
    .unwrap();
    assert_eq!(
        read(&host, &a, "utf8").await,
        json!({"state":"truncated","body":prefix})
    );
    let mut absent = entry(&a, "absent", "request", "not available");
    absent["state"] = json!("unavailable");
    rpc(&host, "session.appendCallTrace", absent).await.unwrap();
    assert_eq!(
        read(&host, &a, "absent").await,
        json!({"body":null,"state":"unavailable"})
    );
    let page = rpc(&host, "session.listCallTrace", a).await.unwrap();
    assert_eq!(page["entries"][0]["state"], "evicted");
}

#[test]
fn call_trace_migrates_v37_without_touching_existing_settings() {
    use crate::db::{migration_backup_path, Database, SCHEMA_VERSION};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    db.set_setting("app", &json!({"theme":"light"})).unwrap();
    db.conn().execute_batch("DROP TABLE call_trace_parts; DROP TABLE call_trace_chunks; DROP TABLE call_trace_entries; DROP TABLE call_trace_turns; DROP TABLE call_trace_store; PRAGMA user_version=37;").unwrap();
    drop(db);
    let upgraded = Database::open(&path).unwrap();
    let version: i64 = upgraded
        .conn()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    assert_eq!(
        upgraded.get_setting("app").unwrap(),
        Some(json!({"theme":"light"}))
    );
    assert!(migration_backup_path(&path, 37).is_file());
    assert_eq!(
        super::get_settings(upgraded.conn()).unwrap()["enabled"],
        true
    );
}
