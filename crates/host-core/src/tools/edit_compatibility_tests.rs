//! Public file-tool regressions for optional Edit fields and retained read ranges.
use super::*;

async fn session_tool(
    root: &Path,
    store: &HashlineStore,
    session: &str,
    name: &str,
    args: Value,
) -> ToolsExecuteResult {
    execute_tool_with_path_access(
        Some(root),
        None,
        name,
        &args,
        ToolExecutionOptions {
            timeout_ms: Some(5_000),
            bash_options: None,
            allow_external_paths: false,
            write_scope: None,
            hashline: Some(HashlineContext {
                session_id: session,
                store,
            }),
            visualization_root: None,
        },
    )
    .await
}

#[tokio::test]
async fn legacy_empty_tag_defaults_match_omitted_tag() {
    for tag in [None, Some(""), Some(" \r\n\t")] {
        for ops in [None, Some(""), Some(" \r\n\t")] {
            for (new, expected) in [("B\n", "a\nB\nc\n"), ("", "a\nc\n")] {
                let (dir, path, _) = edit_fixture("a\nb\nc\n");
                let store = HashlineStore::new();
                let read = session_tool(
                    dir.path(),
                    &store,
                    "s",
                    "Read",
                    json!({"path":"fixture.txt"}),
                )
                .await;
                assert!(read.ok, "{:?}", read.content);
                let mut args = json!({"path":"fixture.txt", "old_string":"b\n", "new_string":new});
                if let Some(tag) = tag {
                    args["tag"] = json!(tag);
                }
                if let Some(ops) = ops {
                    args["ops"] = json!(ops);
                }
                let edited = session_tool(dir.path(), &store, "s", "Edit", args.clone()).await;
                assert!(edited.ok, "{args}: {:?}", edited.content);
                assert_eq!(std::fs::read_to_string(&path).unwrap(), expected);
                assert_ne!(edited.content["tag"], read.content["tag"]);
            }
        }
    }
}

#[tokio::test]
async fn legacy_empty_tag_keeps_match_and_provenance_guards() {
    for tag in ["", " \t"] {
        let input = "a\nb\nb\nc\n";
        let (dir, path, _) = edit_fixture(input);
        let store = HashlineStore::new();
        let read = session_tool(
            dir.path(),
            &store,
            "s",
            "Read",
            json!({
                "path":"fixture.txt", "offset":0, "limit":1
            }),
        )
        .await;
        assert!(read.ok);
        for (old, code) in [
            ("missing", "EDIT_LEGACY_MATCH_FAILED"),
            ("b", "EDIT_LEGACY_MATCH_FAILED"),
            ("a", "EDIT_NO_CHANGE"),
        ] {
            let result = session_tool(
                dir.path(),
                &store,
                "s",
                "Edit",
                json!({
                    "path":"fixture.txt", "tag":tag, "ops":"", "old_string":old, "new_string":"a"
                }),
            )
            .await;
            assert_eq!(
                result.error_code.as_deref(),
                Some(code),
                "{:?}",
                result.content
            );
            assert_eq!(std::fs::read_to_string(&path).unwrap(), input);
        }
        let args =
            json!({"path":"fixture.txt", "tag":tag, "ops":"", "old_string":"c", "new_string":"C"});
        let unseen = session_tool(dir.path(), &store, "s", "Edit", args.clone()).await;
        assert_eq!(
            unseen.error_code.as_deref(),
            Some("EDIT_LINES_UNSEEN"),
            "{:?}",
            unseen.content
        );
        assert_eq!(unseen.content["merged"], true);
        assert_eq!(unseen.content["revealTruncated"], false);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), input);
        let retry = session_tool(dir.path(), &store, "s", "Edit", args).await;
        assert!(retry.ok, "{:?}", retry.content);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "a\nb\nb\nC\n");
    }
}

#[tokio::test]
async fn malformed_and_stale_nonempty_legacy_tags_remain_errors() {
    let input = "a\nb\nc\n";
    let (dir, path, tag) = edit_fixture(input);
    assert_ne!(tag, "0000");
    for (supplied, code) in [
        ("oops", "EDIT_TAG_REQUIRED"),
        ("ABCDE", "EDIT_TAG_REQUIRED"),
        ("ABCG", "EDIT_TAG_REQUIRED"),
        (" A1B2 ", "EDIT_TAG_REQUIRED"),
        ("0000", "EDIT_TAG_MISMATCH"),
    ] {
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &json!({
                "path":"fixture.txt", "tag":supplied, "ops":"", "old_string":"b", "new_string":"B"
            }),
            5_000,
        )
        .await;
        assert_eq!(
            result.error_code.as_deref(),
            Some(code),
            "{supplied}: {:?}",
            result.content
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), input);
    }
}

#[tokio::test]
async fn empty_tag_does_not_relax_line_edits_or_mixed_intents() {
    let input = "a\nb\nc\n";
    let (dir, path, _) = edit_fixture(input);
    for tag in [None, Some(""), Some(" \t")] {
        let mut args = json!({"path":"fixture.txt", "ops":"PUT 2.=2:\n+B"});
        if let Some(tag) = tag {
            args["tag"] = json!(tag);
        }
        let result = execute_tool(Some(dir.path()), None, "Edit", &args, 5_000).await;
        assert_eq!(result.error_code.as_deref(), Some("EDIT_TAG_REQUIRED"));
        args["old_string"] = json!("b");
        args["new_string"] = json!("B");
        let mixed = execute_tool(Some(dir.path()), None, "Edit", &args, 5_000).await;
        assert_eq!(mixed.error_code.as_deref(), Some("INVALID_ARGUMENT"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), input);
    }
}

#[tokio::test]
async fn paginated_read_keeps_previously_displayed_edit_anchors() {
    let input = (1..=438)
        .map(|line| format!("line {line}\n"))
        .collect::<String>();
    let (dir, path, _) = edit_fixture(&input);
    let store = HashlineStore::new();
    let first = session_tool(
        dir.path(),
        &store,
        "delegate",
        "Read",
        json!({
            "path":"fixture.txt", "offset":120, "limit":110
        }),
    )
    .await;
    assert!(first.ok);
    assert!(first.content["content"]
        .as_str()
        .unwrap()
        .contains("163:line 163"));
    let second = session_tool(
        dir.path(),
        &store,
        "delegate",
        "Read",
        json!({
            "path":"./fixture.txt", "offset":0, "limit":105
        }),
    )
    .await;
    assert!(second.ok);
    assert_eq!(first.content["tag"], second.content["tag"]);
    let edit = session_tool(
        dir.path(),
        &store,
        "delegate",
        "Edit",
        json!({
            "path":"fixture.txt", "tag":first.content["tag"], "ops":"PUT 163.=167:\n+changed"
        }),
    )
    .await;
    assert!(edit.ok, "{:?}", edit.content);
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        input.replace(
            "line 163\nline 164\nline 165\nline 166\nline 167\n",
            "changed\n"
        )
    );
}

#[tokio::test]
async fn grep_does_not_forget_full_read_or_share_another_sessions_provenance() {
    for mode in ["content", "filesWithMatches", "count"] {
        let input = (1..=210)
            .map(|line| format!("line {line}\n"))
            .collect::<String>();
        let (dir, path, _) = edit_fixture(&input);
        let store = HashlineStore::new();
        let read = session_tool(
            dir.path(),
            &store,
            "delegate",
            "Read",
            json!({
                "path":"fixture.txt", "limit":250
            }),
        )
        .await;
        assert!(read.ok);
        assert_eq!(read.content["lineCount"], 210);
        let grep = session_tool(
            dir.path(),
            &store,
            "delegate",
            "Grep",
            json!({
                "path":"fixture.txt", "pattern":"^line 24$", "outputMode":mode
            }),
        )
        .await;
        assert!(grep.ok, "{:?}", grep.content);
        assert_eq!(grep.content["tags"]["fixture.txt"], read.content["tag"]);
        let other = session_tool(
            dir.path(),
            &store,
            "other",
            "Read",
            json!({
                "path":"fixture.txt", "limit":1
            }),
        )
        .await;
        assert!(other.ok);
        let args =
            json!({"path":"fixture.txt", "tag":read.content["tag"], "ops":"PUT >210:\n+appended"});
        let denied = session_tool(dir.path(), &store, "other", "Edit", args.clone()).await;
        assert_eq!(denied.error_code.as_deref(), Some("EDIT_LINES_UNSEEN"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), input);
        let edited = session_tool(dir.path(), &store, "delegate", "Edit", args).await;
        assert!(edited.ok, "{mode}: {:?}", edited.content);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            format!("{input}appended\n")
        );
    }
}

#[tokio::test]
async fn legacy_empty_tag_requires_nonempty_old_text() {
    for tag in ["", " \t"] {
        for ops in [None, Some(""), Some(" \t")] {
            let (dir, path, _) = edit_fixture("");
            let mut args =
                json!({"path":"fixture.txt", "tag":tag, "old_string":"", "new_string":"inserted"});
            if let Some(ops) = ops {
                args["ops"] = json!(ops);
            }
            let result = execute_tool(Some(dir.path()), None, "Edit", &args, 5_000).await;
            assert_eq!(result.error_code.as_deref(), Some("EDIT_TAG_REQUIRED"));
            assert_eq!(std::fs::read_to_string(path).unwrap(), "");
        }
    }
}

#[tokio::test]
async fn preferred_edit_succeeds_on_five_files_after_narrow_search_and_read() {
    let (dir, _, _) = edit_fixture("");
    let store = HashlineStore::new();
    let cases = [
        ("Card", "<h2>Draft</h2>", "<h2>Ready</h2>"),
        (
            "Banner",
            "<Notice tone=\"weak\" />",
            "<Notice tone=\"info\" />",
        ),
        ("Panel", "<Count value={1} />", "<Count value={2} />"),
        ("Sidebar", "<Menu compact />", "<Menu />"),
        ("Toolbar", "<Button disabled />", "<Button />"),
    ];
    let source = |component, target| {
        format!(
            "export function {component}() {{\n  return (\n    <section>\n      <Before />\n      {target}\n      <After />\n    </section>\n  );\n}}\n"
        )
    };
    let mut observed_targets = Vec::new();
    for (component, old, _) in cases {
        let name = format!("{component}.tsx");
        let path = dir.path().join(&name);
        std::fs::write(&path, source(component, old)).unwrap();
        // Shell-equivalent discovery reads bytes without adding hashline provenance.
        let observed = std::fs::read_to_string(&path).unwrap();
        let target = observed.lines().nth(4).unwrap().trim();
        assert_eq!(target, old);
        observed_targets.push(target.to_owned());
        let grep = session_tool(
            dir.path(),
            &store,
            "delegate",
            "Grep",
            json!({"path":name, "pattern":"^export ", "outputMode":"content"}),
        )
        .await;
        assert!(grep.ok, "{name}: {:?}", grep.content);
        assert_eq!(grep.content["count"], 1);
        assert_eq!(grep.content["matches"][0]["line"], 1);
        let read = session_tool(
            dir.path(),
            &store,
            "delegate",
            "Read",
            json!({"path":name, "offset":1, "limit":1}),
        )
        .await;
        assert!(read.ok, "{name}: {:?}", read.content);
        assert_eq!(grep.content["tags"][name.as_str()], read.content["tag"]);
        let displayed = read.content["content"].as_str().unwrap();
        assert!(displayed.contains("2:  return ("), "{displayed}");
        assert!(!displayed.contains(old), "{displayed}");
    }

    for ((component, _, new), old) in cases.into_iter().zip(observed_targets) {
        let name = format!("{component}.tsx");
        let edited = session_tool(
            dir.path(),
            &store,
            "delegate",
            "Edit",
            json!({"path":name, "edits":[{"old":old, "new":new}]}),
        )
        .await;
        assert!(edited.ok, "{name}: {:?}", edited.content);
        assert!(edited.content.get("unseenLines").is_none());
        assert!(edited.content.get("revealTruncated").is_none());
        assert_eq!(
            std::fs::read_to_string(dir.path().join(&name)).unwrap(),
            source(component, new),
            "{name}"
        );
    }
}

#[tokio::test]
async fn preferred_edit_matches_one_snapshot_and_preserves_crlf_bytes() {
    for (with_tag, ending) in [(true, ""), (false, "\r\n")] {
        let input = format!("header  \r\n猫 犬  tail \t\r\nobsolete\r\nkeep{ending}");
        let (dir, path, _) = edit_fixture(&input);
        let store = HashlineStore::new();
        let read = session_tool(
            dir.path(),
            &store,
            "s",
            "Read",
            json!({"path":"fixture.txt", "limit":1}),
        )
        .await;
        assert!(read.ok, "{:?}", read.content);
        let mut args = json!({"path":"fixture.txt", "edits":[
            {"old":"obsolete\n", "new":""},
            {"old":"猫", "new":"犬"},
            {"old":"犬", "new":"小鳥🦜"}
        ]});
        if with_tag {
            args["tag"] = read.content["tag"].clone();
        }
        let edited = session_tool(dir.path(), &store, "s", "Edit", args).await;
        assert!(edited.ok, "{:?}", edited.content);
        assert_ne!(edited.content["tag"], read.content["tag"]);
        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            format!("header  \r\n犬 小鳥🦜  tail \t\r\nkeep{ending}")
        );
    }
}

#[tokio::test]
async fn preferred_edit_rejects_invalid_matches_without_partial_writes() {
    let input = "guard\ncat dog fox\nagain again\naaa\n";
    let (dir, path, _) = edit_fixture(input);
    for edits in [
        json!([{"old":"guard", "new":"changed"}, {"old":"missing", "new":"x"}]),
        json!([{"old":"guard", "new":"changed"}, {"old":"again", "new":"x"}]),
        json!([{"old":"guard", "new":"changed"}, {"old":"aa", "new":"x"}]),
        json!([
            {"old":"guard", "new":"changed"},
            {"old":"cat dog", "new":"x"},
            {"old":"dog fox", "new":"y"}
        ]),
        json!([{"old":"guard", "new":"changed"}, {"old":"guard", "new":"other"}]),
    ] {
        let args = json!({"path":"fixture.txt", "edits":edits});
        let result = execute_tool(Some(dir.path()), None, "Edit", &args, 5_000).await;
        assert!(!result.ok, "{args}: {:?}", result.content);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), input, "{args}");
    }
}

#[tokio::test]
async fn preferred_edit_rejects_invalid_or_mixed_requests_without_writing() {
    let input = "guard\ntarget\n";
    let (dir, path, tag) = edit_fixture(input);
    let valid = json!([{"old":"guard", "new":"changed"}]);
    for mut args in [
        json!({"edits":[]}),
        json!({"edits":null}),
        json!({"edits":{"old":"guard", "new":"changed"}}),
        json!({"edits":[null]}),
        json!({"edits":[{"old":"", "new":"inserted"}]}),
        json!({"edits":[{"new":"changed"}]}),
        json!({"edits":[{"old":"guard"}]}),
        json!({"edits":[{"old":"guard", "new":"guard"}]}),
        json!({"edits":[{"old":"guard", "new":"changed"}, {"old":"target", "new":1}]}),
        json!({"edits":valid, "old_string":"target", "new_string":"legacy"}),
        json!({"edits":valid, "tag":tag, "ops":"PUT 2.=2:\n+line mode"}),
        json!({"edits":[], "old_string":"target", "new_string":"legacy"}),
    ] {
        args["path"] = json!("fixture.txt");
        let result = execute_tool(Some(dir.path()), None, "Edit", &args, 5_000).await;
        assert!(!result.ok, "{args}: {:?}", result.content);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), input, "{args}");
    }
}

#[tokio::test]
async fn preferred_edit_rejects_stale_or_malformed_tags_without_writing() {
    let (dir, path, _) = edit_fixture("target\nold neighbor\n");
    let store = HashlineStore::new();
    let read = session_tool(
        dir.path(),
        &store,
        "s",
        "Read",
        json!({"path":"fixture.txt"}),
    )
    .await;
    assert!(read.ok, "{:?}", read.content);
    let live = "target\nnew neighbor\n";
    std::fs::write(&path, live).unwrap();
    for (tag, code) in [
        (read.content["tag"].as_str().unwrap(), "EDIT_TAG_MISMATCH"),
        ("ABCG", "EDIT_TAG_REQUIRED"),
        ("ABCDE", "EDIT_TAG_REQUIRED"),
        (" A1B2 ", "EDIT_TAG_REQUIRED"),
    ] {
        let result = session_tool(
            dir.path(),
            &store,
            "s",
            "Edit",
            json!({"path":"fixture.txt", "tag":tag, "edits":[{"old":"target", "new":"changed"}]}),
        )
        .await;
        assert!(!result.ok, "{tag}: {:?}", result.content);
        assert_eq!(
            result.error_code.as_deref(),
            Some(code),
            "{:?}",
            result.content
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), live);
    }
}

#[tokio::test]
async fn line_edit_still_requires_a_tag_and_exact_edits_do_not_reveal_neighbors() {
    let input = "visible\nunseen\n";
    let (dir, path, _) = edit_fixture(input);
    let store = HashlineStore::new();
    let read = session_tool(
        dir.path(),
        &store,
        "s",
        "Read",
        json!({"path":"fixture.txt", "limit":1}),
    )
    .await;
    assert!(read.ok, "{:?}", read.content);
    let mut args = json!({"path":"fixture.txt", "ops":"PUT 2.=2:\n+changed"});
    let untagged = session_tool(dir.path(), &store, "s", "Edit", args.clone()).await;
    assert_eq!(untagged.error_code.as_deref(), Some("EDIT_TAG_REQUIRED"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), input);

    let exact = session_tool(
        dir.path(),
        &store,
        "s",
        "Edit",
        json!({"path":"fixture.txt", "tag":read.content["tag"], "edits":[
            {"old":"visible", "new":"revised"}
        ]}),
    )
    .await;
    assert!(exact.ok, "{:?}", exact.content);
    args["tag"] = exact.content["tag"].clone();
    let unseen = session_tool(dir.path(), &store, "s", "Edit", args.clone()).await;
    assert_eq!(unseen.error_code.as_deref(), Some("EDIT_LINES_UNSEEN"));
    assert_eq!(unseen.content["unseenLines"][0]["line"], 2);
    assert_eq!(unseen.content["revealTruncated"], false);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "revised\nunseen\n");
    let retry = session_tool(dir.path(), &store, "s", "Edit", args).await;
    assert!(retry.ok, "{:?}", retry.content);
    assert_eq!(std::fs::read_to_string(path).unwrap(), "revised\nchanged\n");
}

#[tokio::test]
async fn preferred_edit_rejects_excessive_count_and_payload_without_writing() {
    let input = (0..201).map(|i| format!("<{i}>\n")).collect::<String>();
    let (dir, path, _) = edit_fixture(&input);
    let too_many = (0..201)
        .map(|i| json!({"old":format!("<{i}>"), "new":"changed"}))
        .collect::<Vec<_>>();
    for (case, edits) in [
        ("count", too_many),
        (
            "payload",
            vec![json!({"old":"<0>", "new":"x".repeat(256 * 1024)})],
        ),
    ] {
        let args = json!({"path":"fixture.txt", "edits":edits});
        let result = execute_tool(Some(dir.path()), None, "Edit", &args, 5_000).await;
        assert!(!result.ok, "{case}: {:?}", result.error_code);
        assert!(
            std::fs::read(&path).unwrap() == input.as_bytes(),
            "{case} wrote bytes"
        );
    }
}

#[tokio::test]
async fn preferred_edit_rejects_mixed_eol_and_binary_without_writing() {
    let (dir, path, _) = edit_fixture("");
    for (case, input) in [
        ("mixed EOL", &b"target\r\nneighbor\nlast\r\n"[..]),
        ("binary", &b"target\nneighbor\0\n"[..]),
    ] {
        std::fs::write(&path, input).unwrap();
        let args = json!({"path":"fixture.txt", "edits":[{"old":"target", "new":"changed"}]});
        let result = execute_tool(Some(dir.path()), None, "Edit", &args, 5_000).await;
        assert!(!result.ok, "{case}: {:?}", result.content);
        assert_eq!(std::fs::read(&path).unwrap(), input, "{case}");
    }
}
