//! Decode line operations and the historical single-pair compatibility form.
use super::hashline;
use serde_json::Value;

/// Lower a legacy `old_string`/`new_string` replacement to one line-anchored op.
///
/// The match may start or end mid-line (#1106), so the op is derived from the
/// full substring result and anchors only the lines that actually differ;
/// returns `None` when the replacement changes nothing.
fn legacy_replace_ops(text: &str, start: usize, old: &str, new: &str) -> Option<String> {
    let replaced = format!("{}{new}{}", &text[..start], &text[start + old.len()..]);
    let old_lines = hashline::split_lines(text);
    let new_lines = hashline::split_lines(&replaced);
    let prefix = old_lines
        .iter()
        .zip(&new_lines)
        .take_while(|(old, new)| old == new)
        .count();
    let suffix = old_lines[prefix..]
        .iter()
        .rev()
        .zip(new_lines[prefix..].iter().rev())
        .take_while(|(old, new)| old == new)
        .count();
    let old_end = old_lines.len() - suffix;
    let new_span = &new_lines[prefix..new_lines.len() - suffix];
    let first = prefix + 1;
    let mut ops = if prefix == old_end {
        if new_span.is_empty() {
            return None;
        }
        if prefix == 0 {
            "PUT <1:\n".to_string()
        } else {
            format!("PUT >{prefix}:\n")
        }
    } else if new_span.is_empty() {
        return Some(format!("CUT {first}.={old_end}\n"));
    } else {
        format!("PUT {first}.={old_end}:\n")
    };
    for line in new_span {
        ops.push('+');
        ops.push_str(line);
        ops.push('\n');
    }
    Some(ops)
}

pub(super) fn parse(
    args: &Value,
    path: &str,
    live: &[u8],
) -> Result<(String, String), hashline::ToolError> {
    let legacy_old = args.get("old_string").and_then(Value::as_str);
    let legacy_new = args.get("new_string").and_then(Value::as_str);
    let tag_arg = args.get("tag").and_then(Value::as_str);
    let ops_arg = args.get("ops").and_then(Value::as_str);
    let legacy_populated = legacy_old.is_some_and(|old| !old.is_empty())
        || legacy_new.is_some_and(|new| !new.is_empty());
    if ops_arg.is_some_and(|ops| !ops.trim().is_empty()) && legacy_populated {
        return Err(hashline::ToolError::new(
            "INVALID_ARGUMENT",
            "nonempty ops cannot be combined with populated old_string/new_string; send only ops or only the legacy replacement pair",
        ));
    }
    // Some model schemas emit optional strings as empty defaults. Treat blank
    // ops as omitted only for a complete legacy replacement (deletion is valid).
    let valid_legacy_pair = legacy_old.is_some_and(|old| !old.is_empty()) && legacy_new.is_some();
    let ops_arg = ops_arg.filter(|ops| !ops.trim().is_empty() || !valid_legacy_pair);
    let (tag, ops) = match (tag_arg, ops_arg, legacy_old, legacy_new) {
        (Some(tag), Some(ops), _, _) => (tag.to_string(), ops.to_string()),
        (supplied_tag, None, Some(old), Some(new)) => {
            let file = hashline::normalize_file(live);
            // Empty optional defaults mean omission only in the legacy branch.
            // Preserve nonempty supplied tags and all normal apply guards.
            let tag = supplied_tag
                .filter(|tag| !valid_legacy_pair || !tag.trim().is_empty())
                .map(|tag| tag.to_uppercase())
                .unwrap_or_else(|| hashline::tag_of_lf_text(&file.text));
            let matches: Vec<_> = file
                .text
                .match_indices(old)
                .map(|(start, _)| start)
                .collect();
            if matches.is_empty() {
                return Err(hashline::ToolError::new(
                    "EDIT_LEGACY_MATCH_FAILED",
                    format!(
                        "old_string not found in {path}; re-read the file to verify the content"
                    ),
                ));
            }
            if matches.len() > 1 {
                return Err(hashline::ToolError::new(
                    "EDIT_LEGACY_MATCH_FAILED",
                    format!(
                        "old_string must match exactly once; found {} matches in {path}",
                        matches.len()
                    ),
                ));
            }
            let ops = legacy_replace_ops(&file.text, matches[0], old, new).ok_or_else(|| {
                hashline::ToolError::new(
                    "EDIT_NO_CHANGE",
                    "new_string is identical to old_string; nothing to change",
                )
            })?;
            (tag, ops)
        }
        (None, _, _, _) => {
            return Err(hashline::ToolError::new(
                "EDIT_TAG_REQUIRED",
                "tag required; pass the 4-hex tag from the latest Read, Grep, Write, or Edit",
            ));
        }
        (Some(tag), None, _, _) => {
            return Err(hashline::ToolError::new(
                "INVALID_ARGUMENT",
                format!(
                    "ops required in addition to tag {tag}; send tag and ops for a line-anchored edit, or old_string and new_string for a plain text replacement"
                ),
            ));
        }
    };
    Ok((tag, ops))
}
