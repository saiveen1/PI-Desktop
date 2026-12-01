use anyhow::{Context, Result};
use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};

/// Split on JSON token boundaries, without parsing/re-encoding the evidence.
/// Long strings stand alone (system prompts); runs of complete structured values
/// share chunks (tool definitions and history). Also works for clipped JSON.
/// The threshold controls index overhead, not how much evidence is retained.
fn parts(body: &str, structured: bool, mut add: impl FnMut(&[u8]) -> Result<()>) -> Result<()> {
    const MIN_CHUNK: usize = 256;
    let bytes = body.as_bytes();
    if !structured {
        return add(bytes);
    }
    let mut start = 0;
    let mut quoted = None;
    let mut escaped = false;
    for (i, &byte) in bytes.iter().enumerate() {
        if let Some(open) = quoted {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                if i - open >= MIN_CHUNK {
                    if start < open {
                        add(&bytes[start..open])?;
                    }
                    add(&bytes[open..=i])?;
                    start = i + 1;
                }
                quoted = None;
            }
        } else if byte == b'"' {
            quoted = Some(i);
        } else if matches!(byte, b'}' | b']') && i + 1 - start >= MIN_CHUNK {
            add(&bytes[start..=i])?;
            start = i + 1;
        }
    }
    if start < bytes.len() {
        add(&bytes[start..])?;
    }
    Ok(())
}

pub(super) fn store(conn: &Connection, seq: i64, body: &str, structured: bool) -> Result<()> {
    let mut insert = conn.prepare_cached(
        "INSERT INTO call_trace_chunks(hash,body) VALUES(?1,?2) ON CONFLICT(hash) DO NOTHING",
    )?;
    let mut link =
        conn.prepare_cached("INSERT INTO call_trace_parts(seq,pos,hash) VALUES(?1,?2,?3)")?;
    let mut pos = 0;
    parts(body, structured, |part| {
        let hash = Sha256::digest(part);
        let key: &[u8] = &hash;
        insert.execute(params![key, part])?;
        link.execute(params![seq, pos, key])?;
        pos += 1;
        Ok(())
    })
}

pub(super) fn read(conn: &Connection, seq: i64) -> Result<String> {
    let mut stmt = conn.prepare(
        "SELECT c.body FROM call_trace_parts p JOIN call_trace_chunks c USING(hash)
        WHERE p.seq=?1 ORDER BY p.pos",
    )?;
    let mut bytes = Vec::new();
    let mut rows = stmt.query([seq])?;
    while let Some(row) = rows.next()? {
        bytes.extend_from_slice(row.get_ref(0)?.as_blob()?);
    }
    String::from_utf8(bytes).context("invalid call trace text")
}

pub(super) fn trim(conn: &Connection, quota_mib: u32) -> Result<()> {
    let limit = i64::from(quota_mib) * 1024 * 1024;
    let mut bytes =
        conn.prepare_cached("SELECT body_bytes FROM call_trace_store WHERE singleton=1")?;
    while bytes.query_row([], |r| r.get::<_, i64>(0))? > limit {
        // Parts are keyed by seq; already evicted or unavailable entries never need scanning.
        let seq: i64 = conn.query_row(
            "SELECT seq FROM call_trace_parts ORDER BY seq LIMIT 1",
            [],
            |r| r.get(0),
        )?;
        conn.execute("DELETE FROM call_trace_parts WHERE seq=?1", [seq])?;
        conn.execute(
            "UPDATE call_trace_entries SET state='evicted' WHERE seq=?1",
            [seq],
        )?;
    }
    Ok(())
}
