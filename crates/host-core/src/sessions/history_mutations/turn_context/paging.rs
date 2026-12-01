//! Bounded projections over the eligible rows of a canonical turn.
use super::*;
use serde_json::Map;
use std::io::{self, Write};

pub(super) const PAGE_SIZE: usize = 64;

#[derive(Serialize, Deserialize)]
#[serde(untagged, try_from = "Value")]
pub(super) enum ReadView {
    Adaptive(String),
    Page(Selection),
}

impl TryFrom<Value> for ReadView {
    type Error = String;

    fn try_from(value: Value) -> std::result::Result<Self, Self::Error> {
        match value {
            Value::String(mode) if mode == "adaptive" => Ok(Self::Adaptive(mode)),
            Value::Object(fields) => Selection::try_from(fields).map(Self::Page),
            _ => Err("view must be adaptive or a page selection".into()),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", try_from = "Map<String, Value>")]
pub(super) struct Selection {
    pub(super) offset: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) message_id: Option<String>,
}

impl TryFrom<Map<String, Value>> for Selection {
    type Error = String;

    fn try_from(mut fields: Map<String, Value>) -> std::result::Result<Self, Self::Error> {
        let offset = fields
            .remove("offset")
            .and_then(|v| v.as_u64())
            .and_then(|v| usize::try_from(v).ok())
            .ok_or("invalid page offset")?;
        let message_id = match fields.remove("messageId") {
            None => None,
            Some(Value::String(id)) if !id.trim().is_empty() => Some(id),
            _ => return Err("invalid page messageId".into()),
        };
        if !fields.is_empty() {
            return Err("unknown page selection field".into());
        }
        Ok(Self { offset, message_id })
    }
}

/// Count or hash canonical JSON as it is serialized, without another payload-sized buffer.
pub(super) struct JsonSink<F>(pub(super) F);

impl<F: FnMut(&[u8])> Write for JsonSink<F> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        (self.0)(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn json_size(value: &impl Serialize) -> Result<usize> {
    let mut size = 0;
    serde_json::to_writer(JsonSink(|bytes: &[u8]| size += bytes.len()), value)?;
    Ok(size)
}

pub(super) fn page_rows(turn: &EditableTurn) -> Vec<usize> {
    turn.members
        .iter()
        .copied()
        .filter(|&i| eligible(&turn.records[i]))
        .collect()
}

/// A lower bound from strings the editor copies verbatim. In particular, do not
/// charge opaque replay blocks or media payloads that the projection redacts.
fn bounded_project(
    row: &MessageRecord,
    final_answer: bool,
    budget: usize,
) -> Result<Option<(Value, usize)>> {
    let mut plain = row.id.len();
    if row.role == "assistant" {
        for block in blocks(&row.blocks).filter(|b| b["type"] == "text" || b["type"] == "thinking")
        {
            plain += block["text"].as_str().map_or(0, str::len);
        }
    } else if let Some(block) = tool_block(row) {
        plain += block["text"].as_str().map_or(0, str::len);
        if let Some(result) = block["result"].as_str() {
            if result.len() > budget.saturating_sub(plain) && !result.contains("data:") {
                return Ok(None);
            }
        }
    }
    if let Some(fields) = meta(row)[OVERRIDE].as_object() {
        plain += fields
            .values()
            .filter_map(Value::as_str)
            .map(str::len)
            .sum::<usize>();
    }
    if plain > budget {
        return Ok(None);
    }
    let message = project(row, final_answer)?;
    let bytes = json_size(&message)?;
    Ok((bytes <= budget).then_some((message, bytes)))
}

/// None denotes the legacy limit, not malformed content or a storage failure.
pub(super) fn full_snapshot(
    turn: &EditableTurn,
    rows: &[usize],
    header: &Value,
) -> Result<Option<Value>> {
    if rows.len() > MAX_MESSAGES {
        return Ok(None);
    }
    let mut size = json_size(header)?;
    let mut messages = Vec::with_capacity(rows.len());
    for &index in rows {
        size += usize::from(!messages.is_empty());
        let Some((message, bytes)) = bounded_project(
            &turn.records[index],
            index == turn.anchor,
            MAX_SNAPSHOT_BYTES.saturating_sub(size),
        )?
        else {
            return Ok(None);
        };
        size += bytes;
        messages.push(message);
    }
    let mut snapshot = header.clone();
    snapshot["messages"] = Value::Array(messages);
    Ok(Some(snapshot))
}

pub(super) struct Page<'a> {
    offset: usize,
    total: usize,
    rows: &'a [usize],
    pub(super) selected: usize,
}

impl<'a> Page<'a> {
    pub(super) fn select(
        turn: &EditableTurn,
        rows: &'a [usize],
        selection: &Selection,
    ) -> Result<Self> {
        let offset = selection.offset;
        if offset >= rows.len() {
            return Err(invalid("page offset outside the editable turn"));
        }
        let entries = &rows[offset..rows.len().min(offset.saturating_add(PAGE_SIZE))];
        let selected = match &selection.message_id {
            None => entries[0],
            Some(id) => entries
                .iter()
                .copied()
                .find(|&i| turn.records[i].id == *id)
                .ok_or_else(|| invalid("selected messageId does not belong to this page"))?,
        };
        Ok(Self {
            offset,
            total: rows.len(),
            rows: entries,
            selected,
        })
    }

    pub(super) fn snapshot(&self, turn: &EditableTurn, mut header: Value) -> Result<Value> {
        let entries: Vec<_> = self
            .rows
            .iter()
            .map(|&index| {
                let row = &turn.records[index];
                let mut entry =
                    json!({"messageId": row.id, "role": row.role, "final": index == turn.anchor});
                if row.role == "tool" {
                    if let Some(name) = row
                        .tool_name
                        .as_deref()
                        .or_else(|| tool_block(row)?.get("name")?.as_str())
                    {
                        entry["toolName"] = json!(name);
                    }
                }
                entry
            })
            .collect();
        header["page"] = json!({"offset": self.offset, "total": self.total, "entries": entries,
            "selectedMessageId": turn.records[self.selected].id, "oversized": true});
        let size = json_size(&header)?;
        if size > MAX_SNAPSHOT_BYTES {
            return Err(size_limit());
        }
        // Changing true to false costs one more byte; [] already includes both brackets.
        let budget = MAX_SNAPSHOT_BYTES.saturating_sub(size + 1);
        if let Some((message, _)) = bounded_project(
            &turn.records[self.selected],
            self.selected == turn.anchor,
            budget,
        )? {
            header["messages"] = Value::Array(vec![message]);
            header["page"]["oversized"] = Value::Bool(false);
        }
        Ok(header)
    }
}
