//! Device-local provider/tool observations. No transcript or generic kv persistence.
mod bodies;

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

pub(super) const DDL: &str = include_str!("call_trace/schema.sql");

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = super::create_migration_backup(conn, path, 37)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(DDL)?;
    tx.pragma_update(None, "user_version", 38)?;
    tx.commit().with_context(|| {
        format!(
            "commit call trace migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Settings {
    enabled: bool,
    raw_next_turn: bool,
    #[serde(default)]
    allow_referenced_inspection: bool,
    #[serde(rename = "maxEntryKiB")]
    max_entry_kib: u32,
    #[serde(rename = "quotaMiB")]
    quota_mib: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: true,
            raw_next_turn: false,
            allow_referenced_inspection: false,
            max_entry_kib: 256,
            quota_mib: 128,
        }
    }
}

impl Settings {
    pub(crate) fn load(conn: &Connection) -> Result<Self> {
        let value: Option<String> = conn.query_row(
            "SELECT settings FROM call_trace_store WHERE singleton=1",
            [],
            |row| row.get(0),
        )?;
        value
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .context("read call trace settings")
            .map(Option::unwrap_or_default)
    }

    pub(crate) fn patched(self, patch: Value) -> Option<Self> {
        let Value::Object(patch) = patch else {
            return None;
        };
        let mut merged = serde_json::to_value(self).ok()?;
        merged.as_object_mut()?.extend(patch);
        let settings: Self = serde_json::from_value(merged).ok()?;
        ((1..=1024).contains(&settings.max_entry_kib) && (1..=4096).contains(&settings.quota_mib))
            .then_some(settings)
    }

    pub(crate) fn save(&self, conn: &Connection) -> Result<()> {
        conn.execute(
            "UPDATE call_trace_store SET settings=?1 WHERE singleton=1",
            [serde_json::to_string(self)?],
        )?;
        bodies::trim(conn, self.quota_mib)
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(crate) struct Invalid(pub(crate) &'static str);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scope {
    session_id: String,
    turn_id: String,
}

impl Scope {
    fn check(&self, conn: &Connection) -> Result<bool> {
        let running = conn
            .query_row(
                "SELECT t.status='running' FROM turns t JOIN sessions s ON s.id=t.session_id
             WHERE s.id=?1 AND t.id=?2 AND s.deleted_at IS NULL",
                params![self.session_id, self.turn_id],
                |r| r.get(0),
            )
            .optional()?;
        running.ok_or_else(|| Invalid("unknown session or turn").into())
    }
}

#[derive(Deserialize)]
struct Entry {
    #[serde(flatten)]
    scope: Scope,
    id: String,
    kind: String,
    attempt: i64,
    at: i64,
    format: String,
    state: String,
    body: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
    enabled: bool,
    raw_events: bool,
    #[serde(rename = "maxEntryKiB")]
    max_entry_kib: u32,
    #[serde(rename = "quotaMiB")]
    quota_mib: u32,
}

fn grant(conn: &Connection, turn_id: &str) -> Result<Option<Policy>> {
    Ok(conn.query_row("SELECT enabled,raw_events,max_entry_kib,quota_mib FROM call_trace_turns WHERE turn_id=?1", [turn_id], |r| Ok(Policy {enabled:r.get(0)?,raw_events:r.get(1)?,max_entry_kib:r.get(2)?,quota_mib:r.get(3)?})).optional()?)
}

fn policy(conn: &mut Connection, scope: Scope) -> Result<Value> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let running = scope.check(&tx)?;
    if let Some(existing) = grant(&tx, &scope.turn_id)? {
        return Ok(json!(existing));
    }
    if !running {
        return Err(Invalid("cannot claim capture for a finished turn").into());
    }
    let mut settings = Settings::load(&tx)?;
    let policy = Policy {
        enabled: settings.enabled,
        raw_events: settings.enabled && settings.raw_next_turn,
        max_entry_kib: settings.max_entry_kib,
        quota_mib: settings.quota_mib,
    };
    if policy.raw_events {
        settings.raw_next_turn = false;
        settings.save(&tx)?;
    }
    tx.execute("INSERT INTO call_trace_turns(turn_id,enabled,raw_events,max_entry_kib,quota_mib) VALUES(?1,?2,?3,?4,?5)", params![scope.turn_id, policy.enabled, policy.raw_events, policy.max_entry_kib, policy.quota_mib])?;
    tx.commit()?;
    Ok(json!(policy))
}

fn append(conn: &mut Connection, entry: Entry) -> Result<Value> {
    // Epoch milliseconds must be representable by a JavaScript Date on read.
    if entry.id.trim().is_empty()
        || entry.id.len() > 256
        || !(0..=8_640_000_000_000_000).contains(&entry.at)
        || entry.attempt < 0
        || !matches!(
            entry.kind.as_str(),
            "request" | "response" | "stream" | "raw" | "toolCall" | "toolResult" | "error"
        )
        || !matches!(entry.format.as_str(), "json" | "text")
        || !matches!(
            entry.state.as_str(),
            "complete" | "truncated" | "unavailable"
        )
    {
        return Err(Invalid("invalid trace entry metadata").into());
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    entry.scope.check(&tx)?;
    let turn = &entry.scope.turn_id;
    let Some(policy) = grant(&tx, turn)? else {
        return Ok(json!({"ok": false}));
    };
    let current = Settings::load(&tx)?;
    if !policy.enabled || !current.enabled || (entry.kind == "raw" && !policy.raw_events) {
        return Ok(json!({"ok": false}));
    }
    let max = policy.max_entry_kib.min(current.max_entry_kib) as usize * 1024;
    let mut end = entry.body.len().min(max);
    while !entry.body.is_char_boundary(end) {
        end -= 1;
    }
    let state = if entry.state != "unavailable" && end < entry.body.len() {
        "truncated"
    } else {
        &entry.state
    };
    let format = if end < entry.body.len() {
        "text"
    } else {
        &entry.format
    };
    let inserted = tx.execute(
        "INSERT INTO call_trace_entries(turn_id,id,kind,attempt,at,format,state)
        VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(turn_id,id) DO NOTHING",
        params![
            turn,
            entry.id,
            entry.kind,
            entry.attempt,
            entry.at,
            format,
            state
        ],
    )?;
    if inserted != 0 && state != "unavailable" && end > 0 {
        let seq = tx.last_insert_rowid();
        bodies::store(
            &tx,
            seq,
            &entry.body[..end],
            entry.kind == "request" && entry.format == "json",
        )?;
        bodies::trim(&tx, current.quota_mib)?;
    }
    tx.commit()?;
    Ok(json!({"ok":true}))
}

fn list(conn: &Connection, scope: Scope) -> Result<Value> {
    let tx = conn.unchecked_transaction()?;
    scope.check(&tx)?;
    let mut stmt = tx.prepare("SELECT id,kind,attempt,at,format,state FROM call_trace_entries WHERE turn_id=?1 ORDER BY seq")?;
    let entries = stmt.query_map([scope.turn_id], |r| Ok(json!({"id":r.get::<_,String>(0)?, "kind":r.get::<_,String>(1)?, "attempt":r.get::<_,i64>(2)?, "at":r.get::<_,i64>(3)?, "format":r.get::<_,String>(4)?, "state":r.get::<_,String>(5)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"entries":entries}))
}

#[derive(Deserialize)]
struct ReadEntry {
    #[serde(flatten)]
    scope: Scope,
    id: String,
}

fn read(conn: &Connection, entry: ReadEntry) -> Result<Value> {
    let tx = conn.unchecked_transaction()?;
    entry.scope.check(&tx)?;
    let (seq, state): (i64, String) = tx
        .query_row(
            "SELECT seq,state FROM call_trace_entries WHERE turn_id=?1 AND id=?2",
            params![entry.scope.turn_id, entry.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Invalid("unknown trace entry"))?;
    let body = match state.as_str() {
        "evicted" | "unavailable" => None,
        _ => Some(bodies::read(&tx, seq)?),
    };
    Ok(json!({"body":body,"state":state}))
}

pub(crate) fn handle(conn: &mut Connection, method: &str, params: Value) -> Result<Value> {
    fn parse<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
        // Never echo invalid field names, values, or the body in a diagnostic.
        serde_json::from_value(value).map_err(|_| Invalid("invalid call trace parameters").into())
    }
    match method {
        "session.callTracePolicy" => policy(conn, parse(params)?),
        "session.appendCallTrace" => append(conn, parse(params)?),
        "session.listCallTrace" => list(conn, parse(params)?),
        "session.readCallTrace" => read(conn, parse(params)?),
        _ => Err(Invalid("unknown call trace operation").into()),
    }
}
