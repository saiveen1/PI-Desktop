//! Plan exact replacements against one immutable source, before any file mutation.
use super::apply::{encode_success, EditSuccess, ToolError};
use super::parse::{MAX_OPS_BYTES, MAX_OPS_PER_CALL};
use super::tag::{looks_binary_bytes, normalize_file, tag_of_lf_text, NormalizedFile};
use serde_json::Value;

fn invalid(message: &str) -> ToolError {
    ToolError::new("INVALID_ARGUMENT", message)
}

pub fn apply_exact(args: &Value, live: &[u8]) -> Result<(NormalizedFile, EditSuccess), ToolError> {
    let edits = args["edits"]
        .as_array()
        .filter(|items| (1..=MAX_OPS_PER_CALL).contains(&items.len()))
        .ok_or_else(|| invalid("edits must contain 1 to 200 replacements"))?;
    for key in ["ops", "old_string", "new_string"] {
        if let Some(value) = args.get(key) {
            let unused = value.as_str().is_some_and(|s| {
                if key == "ops" {
                    s.trim().is_empty()
                } else {
                    s.is_empty()
                }
            });
            if !unused {
                return Err(invalid(
                    "do not mix edits with ops or legacy replacement fields",
                ));
            }
        }
    }
    let mut file = normalize_file(live);
    if looks_binary_bytes(live) || file.text.contains('\0') || encode_success(&file) != live {
        return Err(invalid(
            "exact edits require losslessly round-trippable text with consistent line endings",
        ));
    }
    if let Some(value) = args.get("tag") {
        let tag = value
            .as_str()
            .ok_or_else(|| invalid("tag must be a string"))?;
        if !tag.trim().is_empty() {
            if tag.len() != 4 || !tag.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(ToolError::new(
                    "EDIT_TAG_REQUIRED",
                    "tag must be four hexadecimal digits",
                ));
            }
            if !tag.eq_ignore_ascii_case(&tag_of_lf_text(&file.text)) {
                return Err(ToolError::new(
                    "EDIT_TAG_MISMATCH",
                    "supplied tag does not match the current file",
                ));
            }
        }
    }
    let mut ranges = Vec::with_capacity(edits.len());
    let mut bytes = 0usize;
    for (index, edit) in edits.iter().enumerate() {
        let (Some(old), Some(new)) = (edit["old"].as_str(), edit["new"].as_str()) else {
            return Err(invalid("each edit needs string fields old and new"));
        };
        if old.is_empty() || edit.as_object().is_none_or(|o| o.len() != 2) {
            return Err(invalid("each edit needs exactly old (nonempty) and new"));
        }
        bytes = bytes.saturating_add(old.len()).saturating_add(new.len());
        if bytes > MAX_OPS_BYTES {
            return Err(invalid("exact edit payload exceeds 256 KiB"));
        }
        if old.contains(['\r', '\0']) || new.contains(['\r', '\0']) {
            return Err(invalid("use LF-normalized text without NUL in exact edits"));
        }
        if old == new {
            return Err(ToolError::new(
                "EDIT_NO_CHANGE",
                format!("edit {} is unchanged", index + 1),
            ));
        }
        // find/rfind also detects overlapping occurrences (e.g. 'aa' in 'aaa').
        let start = file
            .text
            .find(old)
            .filter(|p| Some(*p) == file.text.rfind(old))
            .ok_or_else(|| {
                ToolError::new(
                    "EDIT_LEGACY_MATCH_FAILED",
                    format!(
                        "edits[{}].old must match exactly once; include distinguishing text",
                        index
                    ),
                )
            })?;
        ranges.push((start, start + old.len(), new));
    }
    ranges.sort_unstable_by_key(|r| r.0);
    let mut next = String::with_capacity(file.text.len());
    let mut cursor = 0;
    for (start, end, new) in ranges {
        if start < cursor {
            return Err(invalid("exact edit ranges overlap"));
        }
        next.push_str(&file.text[cursor..start]);
        next.push_str(new);
        cursor = end;
    }
    next.push_str(&file.text[cursor..]);
    if next == file.text {
        return Err(ToolError::new(
            "EDIT_NO_CHANGE",
            "edits produce identical text",
        ));
    }
    file.text = next;
    let success = EditSuccess {
        tag: tag_of_lf_text(&file.text),
        warnings: Vec::new(),
        ops_echo: vec![format!("{} exact replacement(s)", edits.len())],
        delete_file: false,
        moved_to: None,
    };
    Ok((file, success))
}
