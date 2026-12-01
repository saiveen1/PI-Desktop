//! Model-context overlays for settled turns; the execution journal is read-only.
use super::assistant_edit::{load_editable_turn, top_level, EditableTurn, MissingAnchor};
use super::*;
use sha2::{Digest, Sha256};
use std::collections::HashSet;

mod paging;
use paging::{full_snapshot, json_size, page_rows, Page, ReadView, Selection, PAGE_SIZE};
use serde::Serialize;

const MAX_MESSAGES: usize = 1024;
const MAX_SNAPSHOT_BYTES: usize = 8 * 1024 * 1024;
const OVERRIDE: &str = "contextOverride";
const LEGACY: &str = "excludeThinkingFromContext";

fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetTurnContext {
    session_id: String,
    anchor_message_id: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    view: Option<ReadView>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ContextEdit {
    message_id: String,
    context_override: Value,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditTurnContext {
    session_id: String,
    anchor_message_id: String,
    expected_revision: String,
    edits: Vec<ContextEdit>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    restore: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    exclude_history_thinking: Option<bool>,
    // Preserve both omitted and explicit legacy null in the wire-size check.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    exclude_previous_turns: Option<Option<bool>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    view: Option<Selection>,
}

fn invalid(message: &str) -> anyhow::Error {
    anyhow!("INVALID_PARAMS: {message}")
}

fn size_limit() -> anyhow::Error {
    anyhow!("LIMIT_EXCEEDED: turn context exceeds 1024 rows or 8 MiB")
}

fn eligible(row: &MessageRecord) -> bool {
    matches!(row.role.as_str(), "assistant" | "tool") && top_level(row)
}

fn blocks(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn tool_block(row: &MessageRecord) -> Option<&Value> {
    blocks(&row.blocks).find(|block| block["type"] == "tool_call")
}

fn content(row: &MessageRecord) -> String {
    if row.role == "tool" {
        tool_block(row)
            .and_then(|block| block["text"].as_str())
            .unwrap_or_default()
            .to_owned()
    } else {
        record_index_text(row).unwrap_or_default()
    }
}

fn meta(row: &MessageRecord) -> &Value {
    row.meta.as_ref().unwrap_or(&Value::Null)
}

fn source_thinking(row: &MessageRecord) -> bool {
    blocks(&row.blocks)
        .chain(blocks(&meta(row)["providerReplay"]["blocks"]))
        .any(|block| block["type"] == "thinking")
}

fn history_thinking(row: &MessageRecord, overlay: &Value) -> bool {
    row.role == "assistant"
        && top_level(row)
        && (source_thinking(row) || overlay["thinking"].is_string())
}

fn validate_override(row: &MessageRecord, overlay: &Value) -> Result<()> {
    if overlay.is_null() {
        return Ok(());
    }
    let fields = overlay
        .as_object()
        .ok_or_else(|| invalid("contextOverride must be a version 1 object or null"))?;
    if overlay["version"].as_u64() != Some(1) {
        return Err(invalid("contextOverride.version must be 1"));
    }
    if row.role == "tool"
        && tool_block(row)
            .and_then(|block| block.get("args"))
            .is_some_and(|args| !args.is_object())
    {
        return Err(invalid(
            "a tool with non-object original arguments is read-only",
        ));
    }
    for (key, value) in fields {
        let valid = match (row.role.as_str(), key.as_str()) {
            (_, "version") => true,
            ("assistant", "content" | "thinking") | ("tool", "toolResultText") => value.is_string(),
            ("assistant", "excludeContent" | "excludeThinking") | ("tool", "excludeTool") => {
                value.is_boolean()
            }
            ("tool", "toolArgs") => value.is_object(),
            _ => false,
        };
        if !valid {
            return Err(invalid(
                "unknown or invalid contextOverride field for this role",
            ));
        }
    }
    Ok(())
}

fn revision(db: &Database, turn: &EditableTurn, session: &str, anchor: &str) -> Result<String> {
    let mut digest = Sha256::new();
    let mut sink = paging::JsonSink(|bytes: &[u8]| digest.update(bytes));
    serde_json::to_writer(&mut sink, &(session, anchor, &turn.owner, turn.is_latest))?;
    // A tail draft can opt into a wider write. Bind it to the live file's
    // generation without decoding prior turns just to open the editor.
    if turn.is_latest {
        std::io::Write::write_all(
            &mut sink,
            &transcripts::history_generation(db.data_dir(), session)?,
        )?;
    }
    // Include every owned row, even those not editable, and its original blocks and open metadata.
    for &i in &turn.members {
        std::io::Write::write_all(&mut sink, b"\n")?;
        serde_json::to_writer(&mut sink, &turn.records[i])?;
    }
    Ok(hex::encode(digest.finalize()))
}

const OMITTED_MEDIA: &str = "[binary media omitted from editor]";

fn media_kind(value: &str) -> bool {
    let value = value.to_ascii_lowercase();
    matches!(
        value.as_str(),
        "image" | "audio" | "input_image" | "input_audio" | "image_url" | "audio_url"
    ) || value.starts_with("image/")
        || value.starts_with("audio/")
}

fn redact_data_urls(text: &str) -> String {
    let mut result = String::with_capacity(text.len().min(1024));
    let mut rest = text;
    while let Some(pos) = rest.find("data:") {
        let candidate = &rest[pos..];
        let Some(comma) = candidate.find(',') else {
            break;
        };
        let header = &candidate[5..comma];
        let mime = header.split(';').next().unwrap_or_default();
        if !media_kind(mime)
            || !header
                .split(';')
                .any(|part| part.eq_ignore_ascii_case("base64"))
        {
            result.push_str(&rest[..pos + 5]);
            rest = &rest[pos + 5..];
            continue;
        }
        result.push_str(&rest[..pos]);
        result.push_str(OMITTED_MEDIA);
        let payload = &candidate[comma + 1..];
        let end = payload
            .bytes()
            .position(|b| {
                !(b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'-' | b'_'))
            })
            .unwrap_or(payload.len());
        rest = &payload[end..];
    }
    result.push_str(rest);
    result
}

fn readable_result(value: &Value) -> Value {
    match value {
        Value::String(text) => Value::String(redact_data_urls(text)),
        Value::Array(items) => Value::Array(items.iter().map(readable_result).collect()),
        Value::Object(fields) => {
            let media = ["type", "kind", "mimeType", "mime_type", "media_type"]
                .iter()
                .any(|key| {
                    fields
                        .get(*key)
                        .and_then(Value::as_str)
                        .is_some_and(media_kind)
                });
            Value::Object(
                fields
                    .iter()
                    .map(|(key, value)| {
                        let projected = if media
                            && matches!(key.as_str(), "data" | "base64" | "blob")
                            && value.is_string()
                        {
                            json!(OMITTED_MEDIA)
                        } else {
                            readable_result(value)
                        };
                        (key.clone(), projected)
                    })
                    .collect(),
            )
        }
        _ => value.clone(),
    }
}

fn project(row: &MessageRecord, final_answer: bool) -> Result<Value> {
    let thinking_blocks: Vec<_> = blocks(&row.blocks)
        .filter(|block| block["type"] == "thinking")
        .collect();
    let metadata = meta(row);
    let mut message = json!({
        "messageId": row.id, "role": row.role, "final": final_answer, "content": content(row),
        "hasThinking": source_thinking(row),
    });
    let visible: Vec<_> = thinking_blocks
        .iter()
        .filter_map(|block| block["text"].as_str())
        .collect();
    if !visible.is_empty() {
        message["thinking"] = json!(visible.concat());
    }
    if let Some(overlay) = metadata.get(OVERRIDE).filter(|value| !value.is_null()) {
        message["override"] = overlay.clone();
    }
    if let Some(legacy) = metadata[LEGACY].as_bool() {
        message["legacyExcludeThinking"] = json!(legacy);
    }
    if row.role == "tool" {
        let block = tool_block(row).unwrap_or(&Value::Null);
        if let Some(name) = row.tool_name.as_deref().or_else(|| block["name"].as_str()) {
            message["toolName"] = json!(name);
        }
        if let Some(args) = block.get("args").filter(|args| args.is_object()) {
            message["toolArgs"] = args.clone();
        }
        if let Some(result) = block.get("result") {
            let readable = readable_result(result);
            message["toolResultText"] = match readable.as_str() {
                Some(text) => json!(text),
                None => json!(serde_json::to_string_pretty(&readable)?),
            };
        }
    }
    Ok(message)
}

fn has_answer(row: &MessageRecord) -> bool {
    blocks(&row.blocks).any(|b| {
        b["type"] == "text"
            && b["text"]
                .as_str()
                .is_some_and(|text| !text.trim().is_empty())
    })
}

fn load_turn(db: &Database, session: &str, anchor: &str) -> Result<EditableTurn> {
    let turn = load_editable_turn(db, session, anchor, false)?;
    if !has_answer(&turn.records[turn.anchor]) {
        return Err(anyhow!(
            "CONFLICT: the selected assistant reply has no final text"
        ));
    }
    Ok(turn)
}

/// The bounded loader returns an id-closed suffix of the canonical records.
/// Only expand that suffix once a bulk save has passed its revision check.
fn include_history(db: &Database, session: &str, turn: &mut EditableTurn) -> Result<()> {
    let records = dedupe_records(transcripts::read_transcript(db.data_dir(), session)?);
    let prefix = records
        .len()
        .checked_sub(turn.records.len())
        .filter(|&n| {
            records[n..]
                .iter()
                .zip(&turn.records)
                .all(|(a, b)| a.id == b.id)
        })
        .ok_or_else(|| anyhow!("CONFLICT: canonical history changed"))?;
    turn.anchor += prefix;
    for index in &mut turn.members {
        *index += prefix;
    }
    turn.records = records;
    Ok(())
}
fn prompt(turn: &EditableTurn) -> Option<usize> {
    turn.members
        .iter()
        .copied()
        .find(|&i| i < turn.anchor && turn.records[i].user_prompt())
}

fn snapshot_header(turn: &EditableTurn, session: &str, anchor: &str, revision: &str) -> Value {
    json!({
        "sessionId": session, "anchorMessageId": anchor, "revision": revision, "messages": [],
        "isLatestTurn": turn.is_latest,
        "excludePreviousTurns": prompt(turn).is_some_and(|i| turn.records[i].marks_context_boundary()),
    })
}

pub fn get_turn_context(db: &Database, request: &GetTurnContext) -> Result<Value> {
    if json_size(request)? > MAX_SNAPSHOT_BYTES {
        return Err(size_limit());
    }
    let session = &request.session_id;
    let anchor = &request.anchor_message_id;
    let turn = load_turn(db, session, anchor)?;
    let revision = revision(db, &turn, session, anchor)?;
    let rows = page_rows(&turn);
    let header = snapshot_header(&turn, session, anchor, &revision);
    let snapshot = match &request.view {
        Some(ReadView::Page(selection)) => {
            Page::select(&turn, &rows, selection)?.snapshot(&turn, header)?
        }
        adaptive => match full_snapshot(&turn, &rows, &header)? {
            Some(full) => full,
            None if adaptive.is_none() => return Err(size_limit()),
            None => {
                let pos = rows
                    .binary_search(&turn.anchor)
                    .map_err(|_| invalid("anchor is not editable"))?;
                let selection = Selection {
                    offset: pos / PAGE_SIZE * PAGE_SIZE,
                    message_id: Some(anchor.clone()),
                };
                Page::select(&turn, &rows, &selection)?.snapshot(&turn, header)?
            }
        },
    };
    Ok(json!({"snapshot": snapshot}))
}

pub fn edit_turn_context(db: &Database, request: &EditTurnContext) -> Result<Value> {
    let restore = request.restore.unwrap_or(false);
    let exclude_history = request.exclude_history_thinking.unwrap_or(false);
    if request.view.is_some() && (restore || exclude_history) {
        return Err(invalid(
            "scoped saves cannot restore the turn or exclude history thinking",
        ));
    }
    if request.expected_revision.trim().is_empty()
        || (restore && (!request.edits.is_empty() || exclude_history))
    {
        return Err(invalid(
            "expectedRevision is required and restore cannot be combined with edits or history exclusion",
        ));
    }
    if request.edits.len() > MAX_MESSAGES || json_size(request)? > MAX_SNAPSHOT_BYTES {
        return Err(size_limit());
    }
    let session = &request.session_id;
    let anchor = &request.anchor_message_id;
    let mut turn = load_turn(db, session, anchor).map_err(|error| {
        if error.is::<MissingAnchor>() {
            anyhow!("CONFLICT: turn context anchor no longer exists")
        } else {
            error
        }
    })?;
    if exclude_history && !turn.is_latest {
        return Err(anyhow!(
            "CONFLICT: history thinking exclusion requires the latest turn"
        ));
    }
    let prior_revision = revision(db, &turn, session, anchor)?;
    if prior_revision != request.expected_revision {
        return Err(anyhow!(
            "CONFLICT: turn context changed since it was opened"
        ));
    }

    if exclude_history {
        include_history(db, session, &mut turn)?;
    }
    let rows = page_rows(&turn);
    let page = request
        .view
        .as_ref()
        .map(|s| Page::select(&turn, &rows, s))
        .transpose()?;
    let was_oversized = if let Some(page) = &page {
        if request
            .edits
            .iter()
            .any(|e| e.message_id != turn.records[page.selected].id)
        {
            return Err(invalid("scoped edits must target the selected page entry"));
        }
        let header = snapshot_header(&turn, session, anchor, &prior_revision);
        let oversized = page.snapshot(&turn, header)?["page"]["oversized"] == true;
        if oversized && !request.edits.is_empty() {
            return Err(size_limit());
        }
        oversized
    } else {
        false
    };
    let mut edits = HashMap::with_capacity(request.edits.len());
    for edit in &request.edits {
        if edit.message_id.trim().is_empty()
            || edits
                .insert(edit.message_id.as_str(), &edit.context_override)
                .is_some()
        {
            return Err(invalid("blank or duplicate edit messageId"));
        }
    }
    let prompt_edit = request
        .exclude_previous_turns
        .flatten()
        .map(|enabled| -> Result<_> {
            let index = prompt(&turn)
                .ok_or_else(|| anyhow!("CONFLICT: turn has no top-level user prompt"))?;
            let previous = &meta(&turn.records[index])[OVERRIDE];
            let marker = json!({"version":1,"excludePreviousTurns":true});
            if !previous.is_null() && previous != &marker {
                return Err(invalid("unsupported user prompt context override"));
            }
            Ok((index, if enabled { marker } else { Value::Null }))
        })
        .transpose()?;
    let mut boundary_changed = false;
    let mut replacements = Vec::new();
    let mut updates = Vec::new();
    for (i, row) in turn.records.iter_mut().enumerate() {
        let selected = turn.members.binary_search(&i).is_ok();
        let marker = prompt_edit.as_ref().filter(|(index, _)| *index == i);
        if marker.is_none() && !eligible(row) {
            continue;
        }
        let edit = if let Some((_, overlay)) = marker {
            Some(overlay)
        } else if selected && restore {
            Some(&Value::Null)
        } else if selected {
            edits.remove(row.id.as_str())
        } else {
            None
        };
        if let Some(overlay) = edit.filter(|_| marker.is_none()) {
            validate_override(row, overlay)?;
        }
        let base = edit.unwrap_or(&meta(row)[OVERRIDE]);
        let exclude = exclude_history && i <= turn.anchor && history_thinking(row, base);
        if edit.is_none() && !exclude {
            continue;
        }
        let overlay = if exclude {
            let mut merged = if base.is_null() {
                json!({"version": 1})
            } else {
                base.clone()
            };
            validate_override(row, &merged)?;
            merged["excludeThinking"] = json!(true);
            merged
        } else {
            base.clone()
        };
        let previous = meta(row);
        let clear_legacy =
            marker.is_none() && edit.is_some_and(Value::is_null) && previous.get(LEGACY).is_some();
        let changed = clear_legacy
            || if overlay.is_null() {
                previous.get(OVERRIDE).is_some()
            } else {
                previous[OVERRIDE] != overlay
            };
        if !changed {
            continue;
        }
        boundary_changed |= marker.is_some();
        let metadata = row
            .meta
            .get_or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| anyhow!("invalid message metadata"))?;
        if clear_legacy {
            metadata.remove(LEGACY);
        }
        if overlay.is_null() {
            metadata.remove(OVERRIDE);
        } else {
            metadata.insert(OVERRIDE.to_owned(), overlay.clone());
        }
        if metadata.is_empty() {
            row.meta = None;
        }
        replacements.push(i);
        if !selected {
            continue;
        }
        let mut update = json!({"messageId": row.id, "contextOverride": overlay});
        if let Some(legacy) = meta(row)[LEGACY]
            .as_bool()
            .or(clear_legacy.then_some(false))
        {
            update[LEGACY] = json!(legacy);
        }
        updates.push(update);
    }
    if !edits.is_empty() {
        return Err(invalid(
            "edit messageId does not belong to the editable turn",
        ));
    }
    let final_row = &turn.records[turn.anchor];
    let overlay = &meta(final_row)[OVERRIDE];
    if overlay["excludeContent"] != true
        && overlay["content"]
            .as_str()
            .map_or_else(|| !has_answer(final_row), |text| text.trim().is_empty())
    {
        return Err(invalid(
            "the final answer must keep nonblank content in context",
        ));
    }
    // Project and enforce the byte limit before any write. Revision hashes
    // have fixed length; only the new generation must wait for the splice.
    let header = snapshot_header(&turn, session, anchor, &prior_revision);
    let snapshot = if let Some(page) = page {
        let snapshot = page.snapshot(&turn, header)?;
        if !was_oversized && snapshot["page"]["oversized"] == true {
            return Err(size_limit());
        }
        snapshot
    } else {
        full_snapshot(&turn, &rows, &header)?.ok_or_else(size_limit)?
    };
    let mut response = json!({});
    response["snapshot"] = snapshot;
    response["updates"] = Value::Array(updates);
    if request.view.is_some() && json_size(&response)? > MAX_SNAPSHOT_BYTES {
        return Err(size_limit());
    }
    if let Some(&earliest) = replacements.first() {
        let suffix: HashSet<_> = turn.records[earliest..]
            .iter()
            .map(|r| r.id.as_str())
            .collect();
        let rows: Vec<_> = replacements.iter().map(|&i| &turn.records[i]).collect();
        let tx = db.conn().unchecked_transaction()?;
        tx.execute(
            "UPDATE sessions SET updated_at = ?2 WHERE id = ?1",
            params![session, now_ms()],
        )?;
        if !transcripts::update_message_context_lines(
            db.data_dir(),
            session,
            &rows,
            &suffix,
            boundary_changed,
        )? {
            return Err(anyhow!("CONFLICT: canonical turn membership has changed"));
        }
        tx.commit()?;
        response["snapshot"]["revision"] = json!(revision(db, &turn, session, anchor)?);
    }
    Ok(response)
}
