use super::{rpc_err, AppState, Arc, JsonRpcError, Mutex};
use crate::db::call_trace::{self, Invalid, Settings};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

pub(super) fn internal(error: impl std::fmt::Display) -> JsonRpcError {
    rpc_err(1000, error.to_string(), "INTERNAL")
}

pub(super) fn get_settings(conn: &Connection) -> Result<Value, JsonRpcError> {
    serde_json::to_value(Settings::load(conn).map_err(internal)?).map_err(internal)
}

/// Caller owns the same transaction that commits the rest of the settings patch.
/// Never copy the one-shot flag into kv, configuration sync, or an export.
pub(super) fn take_patch(conn: &Connection, params: &mut Value) -> Result<(), JsonRpcError> {
    if let Some(patch) = params
        .as_object_mut()
        .and_then(|fields| fields.remove("callTrace"))
    {
        Settings::load(conn)
            .map_err(internal)?
            .patched(patch)
            .ok_or_else(|| rpc_err(1002, "invalid callTrace settings", "INVALID_PARAMS"))?
            .save(conn)
            .map_err(internal)?;
    }
    Ok(())
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let method = method.to_owned();
    let task = if matches!(
        method.as_str(),
        "session.callTracePolicy" | "session.appendCallTrace"
    ) {
        // Serialize all SQLite writers with the Host's ordinary deferred transactions.
        // A second WAL writer could invalidate a turn's read-to-write snapshot.
        let mut st = state.lock_owned().await;
        tokio::task::spawn_blocking(move || call_trace::handle(&mut st.db.conn, &method, params))
    } else {
        // Expanding history bodies needs neither the Host mutex nor an async worker.
        let path = state.lock().await.data_dir.join("pi.sqlite");
        tokio::task::spawn_blocking(move || {
            let mut conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            call_trace::handle(&mut conn, &method, params)
        })
    };
    task.await.map_err(internal)?.map_err(|error| {
        if let Some(bad) = error.downcast_ref::<Invalid>() {
            rpc_err(1002, bad.0, "INVALID_PARAMS")
        } else {
            internal(error)
        }
    })
}

#[cfg(test)]
mod tests;
