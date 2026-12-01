//! Per-conversation consent, independent of operating mode and tool permission.
use rusqlite::types::{FromSql, FromSqlError, FromSqlResult, ToSql, ToSqlOutput, ValueRef};
use serde::{Deserialize, Serialize};

use super::{now_ms, session_summary, Database, SessionSummary};
use rusqlite::params;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", try_from = "String")]
pub enum ObserverMode {
    #[default]
    Off,
    Endless,
    Guard,
}

impl ObserverMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Endless => "endless",
            Self::Guard => "guard",
        }
    }
}

impl TryFrom<String> for ObserverMode {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "off" => Ok(Self::Off),
            "endless" => Ok(Self::Endless),
            "guard" => Ok(Self::Guard),
            _ => Err("observerMode must be off, endless, or guard"),
        }
    }
}

impl ToSql for ObserverMode {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::Borrowed(ValueRef::Text(
            self.as_str().as_bytes(),
        )))
    }
}

impl FromSql for ObserverMode {
    fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
        match value.as_str()? {
            "off" => Ok(Self::Off),
            "endless" => Ok(Self::Endless),
            "guard" => Ok(Self::Guard),
            _ => Err(FromSqlError::InvalidType),
        }
    }
}

/// Revoke consent without configuring the mode, replacing its snapshot or touching a run.
pub fn try_revoke_observer(
    db: &Database,
    id: &str,
    mode: &str,
) -> anyhow::Result<Option<SessionSummary>> {
    if id.starts_with("remote:") || id.starts_with("native-pi:") || id.starts_with("native:") {
        return Ok(None);
    }
    let tx = db.conn().unchecked_transaction()?;
    let changed = tx.execute(
        "UPDATE sessions SET observer_mode = 'off', updated_at = ?3
         WHERE id = ?1 AND mode = ?2 AND observer_mode IN ('guard', 'endless') AND deleted_at IS NULL
           AND COALESCE(NULLIF(source, ''), 'desktop') = 'desktop'
           AND NOT EXISTS(SELECT 1 FROM session_import_origins WHERE session_id = ?1)
           AND NOT EXISTS(SELECT 1 FROM task_runs WHERE session_id = ?1)
           AND NOT EXISTS(SELECT 1 FROM projects WHERE id = sessions.project_id
                          AND instr(trim(path), ?4) = 1)",
        params![id, mode, now_ms(), crate::db::REMOTE_PROJECT_PREFIX],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    let session = session_summary(db, id)?;
    tx.commit()?;
    Ok(session)
}
