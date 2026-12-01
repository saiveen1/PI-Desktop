use super::*;

const CAP: usize = 8 * 1024 * 1024;

fn view(db: &Database, session: &str, selection: Value) -> Result<Value> {
    let request = serde_json::from_value(json!({
        "sessionId": session, "anchorMessageId": "final", "view": selection,
    }))?;
    Ok(get_turn_context(db, &request)?["snapshot"].take())
}

fn scoped(db: &Database, snap: &Value, selection: Value, options: Value) -> Result<Value> {
    let mut payload = json!({"sessionId": snap["sessionId"], "anchorMessageId": snap["anchorMessageId"],
        "view": selection, "expectedRevision": snap["revision"], "edits": []});
    payload
        .as_object_mut()
        .unwrap()
        .extend(options.as_object().unwrap().clone());
    edit_turn_context(db, &serde_json::from_value(payload)?)
}

#[test]
fn adaptive_small_is_legacy_and_explicit_page_contains_only_canonical_top_level_rows() {
    let (_dir, db, session) = fixture();
    populate(&db, &session);
    let full = read(&db, &session, "final").unwrap();
    assert_eq!(view(&db, &session, json!("adaptive")).unwrap(), full);
    let selection = json!({"offset":0,"messageId":"t2"});
    let snap = view(&db, &session, selection.clone()).unwrap();
    assert_eq!(snap["revision"], full["revision"]);
    assert_eq!(snap["messages"], json!([full["messages"][3]]));
    assert_eq!(
        snap["page"],
        json!({"offset":0,"total":5,"entries":[
        {"messageId":"first","role":"assistant","final":false},
        {"messageId":"t1","role":"tool","final":false,"toolName":"Read"},
        {"messageId":"opaque","role":"assistant","final":false},
        {"messageId":"t2","role":"tool","final":false,"toolName":"Read"},
        {"messageId":"final","role":"assistant","final":true}
    ],"selectedMessageId":"t2","oversized":false})
    );

    let path = transcripts::transcript_path(db.data_dir(), &session).unwrap();
    let before = std::fs::read(&path).unwrap();
    for bad in [
        json!(null),
        json!("arbitrary"),
        json!([0]),
        json!({}),
        json!({"offset":-1}),
        json!({"offset":0.5}),
        json!({"offset":5}),
        json!({"offset":0,"unexpected":true}),
        json!({"offset":0,"messageId":null}),
        json!({"offset":0,"messageId":" "}),
        json!({"offset":0,"messageId":"old"}),
        json!({"offset":0,"messageId":"child"}),
        json!({"offset":1,"messageId":"first"}),
    ] {
        assert!(view(&db, &session, bad.clone()).is_err(), "{bad}");
        assert!(
            scoped(
                &db,
                &snap,
                bad.clone(),
                json!({"excludePreviousTurns":true})
            )
            .is_err(),
            "{bad}"
        );
    }
    assert!(scoped(&db, &snap, json!("adaptive"), json!({})).is_err());
    for bad in [
        json!({"restore":true}),
        json!({"excludeHistoryThinking":true}),
        json!({"edits":[edit("t1",Value::Null)]}),
        json!({"edits":[edit("t2",Value::Null), edit("t2",Value::Null)]}),
    ] {
        assert!(scoped(&db, &snap, selection.clone(), bad).is_err());
    }
    assert_eq!(std::fs::read(path).unwrap(), before);
}

#[test]
fn adaptive_pages_over_1024_and_scoped_save_invalidates_other_pages_without_rewriting_originals() {
    let (_dir, db, session) = fixture();
    let mut rows = vec![message("user", "user", "prompt")];
    rows.extend((0..1024).map(|i| message(&format!("a-{i}"), "assistant", "step")));
    rows.push(message("final", "assistant", "answer"));
    replace_messages(&db, &session, &rows).unwrap();
    let tail = view(&db, &session, json!("adaptive")).unwrap();
    assert_eq!(
        tail["page"],
        json!({"offset":1024,"total":1025,"entries":[
        {"messageId":"final","role":"assistant","final":true}
    ],"selectedMessageId":"final","oversized":false})
    );
    assert_eq!(tail["messages"][0]["content"], "answer");
    let selection = json!({"offset":64});
    let middle = view(&db, &session, selection.clone()).unwrap();
    assert_eq!(middle["page"]["selectedMessageId"], "a-64");
    for (i, entry) in middle["page"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        assert_eq!(entry["messageId"], json!(format!("a-{}", i + 64)));
    }
    assert_eq!(middle["page"]["entries"].as_array().unwrap().len(), 64);
    assert_eq!(tail["revision"], middle["revision"]);
    assert!(view(&db, &session, json!({"offset":64,"messageId":"a-128"})).is_err());
    let overlay = json!({"version":1,"content":"edited step"});
    let result = scoped(
        &db,
        &middle,
        selection.clone(),
        json!({
        "edits":[edit("a-64",overlay.clone())],"excludePreviousTurns":true}),
    )
    .unwrap();
    assert_eq!(
        result["updates"],
        json!([
            edit("user", json!({"version":1,"excludePreviousTurns":true})),
            edit("a-64", overlay.clone())
        ])
    );
    assert_eq!(result["snapshot"]["page"], middle["page"]);
    assert_eq!(result["snapshot"]["messages"].as_array().unwrap().len(), 1);
    assert_eq!(result["snapshot"]["messages"][0]["content"], "step");
    assert_eq!(result["snapshot"]["messages"][0]["override"], overlay);
    assert_eq!(result["snapshot"]["excludePreviousTurns"], true);
    assert_eq!(result["snapshot"], view(&db, &session, selection).unwrap());
    let path = transcripts::transcript_path(db.data_dir(), &session).unwrap();
    let before = std::fs::read(&path).unwrap();
    let stale = scoped(
        &db,
        &tail,
        json!({"offset":1024}),
        json!({"excludePreviousTurns":false}),
    )
    .unwrap_err();
    assert!(stale.to_string().starts_with("CONFLICT:"));
    assert_eq!(std::fs::read(path).unwrap(), before);
}

#[test]
fn oversized_detail_is_isolated_and_scoped_saves_cannot_cross_byte_limits() {
    let (_dir, db, session) = fixture();
    let rows = [
        message("user", "user", "prompt"),
        completed_tool("large", json!({}), json!("x".repeat(CAP))),
        message("final", "assistant", &"f".repeat(4096)),
    ];
    replace_messages(&db, &session, &rows).unwrap();
    drop(rows);
    let snap = view(&db, &session, json!("adaptive")).unwrap();
    assert_eq!(snap["page"]["selectedMessageId"], "final");
    assert_eq!(snap["page"]["total"], 2);
    assert_eq!(snap["page"]["oversized"], false);
    let large = json!({"offset":0});
    let omitted = view(&db, &session, large.clone()).unwrap();
    assert_eq!(omitted["revision"], snap["revision"]);
    assert_eq!(omitted["page"]["selectedMessageId"], "large");
    assert_eq!(omitted["page"]["oversized"], true);
    assert_eq!(omitted["messages"], json!([]));
    let path = transcripts::transcript_path(db.data_dir(), &session).unwrap();
    let before = std::fs::read(&path).unwrap();
    assert!(scoped(
        &db,
        &omitted,
        large,
        json!({"edits":[edit("large", Value::Null)],"excludePreviousTurns":true})
    )
    .unwrap_err()
    .to_string()
    .starts_with("LIMIT_EXCEEDED:"));
    let final_row = json!({"offset":0,"messageId":"final"});
    // The request fits, but the original and override would no longer fit together.
    assert!(scoped(
        &db,
        &snap,
        final_row.clone(),
        json!({"edits":[edit("final",json!({"version":1,"content":"z".repeat(CAP - 2048)}))]})
    )
    .unwrap_err()
    .to_string()
    .starts_with("LIMIT_EXCEEDED:"));
    // This request is itself oversized, even though its changed row would be small.
    assert!(scoped(
        &db,
        &snap,
        final_row.clone(),
        json!({"expectedRevision":"x".repeat(CAP)})
    )
    .unwrap_err()
    .to_string()
    .starts_with("LIMIT_EXCEEDED:"));
    assert_eq!(std::fs::read(&path).unwrap(), before);
    let result = scoped(
        &db,
        &snap,
        final_row.clone(),
        json!({"edits":[edit("final",json!({"version":1,"content":"replacement"}))]}),
    )
    .unwrap();
    assert_eq!(result["snapshot"], view(&db, &session, final_row).unwrap());
    assert_eq!(result["updates"].as_array().unwrap().len(), 1);
    assert_eq!(
        result["snapshot"]["messages"][0]["override"]["content"],
        "replacement"
    );
}

#[test]
fn aggregate_limit_keeps_individually_readable_rows_and_accounts_for_response_updates() {
    let (_dir, db, session) = fixture();
    // Control characters expand sixfold in JSON; raw string length alone is not a cap.
    let text = "\u{1}".repeat(750_000);
    replace_messages(
        &db,
        &session,
        &[
            message("user", "user", "prompt"),
            message("step", "assistant", &text),
            message("final", "assistant", &text),
        ],
    )
    .unwrap();
    let snap = view(&db, &session, json!("adaptive")).unwrap();
    assert_eq!(snap["page"]["oversized"], false);
    assert_eq!(snap["messages"][0]["content"].as_str(), Some(text.as_str()));
    let step = view(&db, &session, json!({"offset":0})).unwrap();
    assert_eq!(step["page"]["selectedMessageId"], "step");
    assert_eq!(step["messages"][0]["content"].as_str(), Some(text.as_str()));
    let bad = json!({"edits":[edit("step", json!({"version":1,"content":"z".repeat(2_000_000)}))]});
    // The request, snapshot, and update fit individually. Their combined reply does not.
    assert!(scoped(&db, &step, json!({"offset":0}), bad)
        .unwrap_err()
        .to_string()
        .starts_with("LIMIT_EXCEEDED:"));
    assert_eq!(view(&db, &session, json!({"offset":0})).unwrap(), step);
}
