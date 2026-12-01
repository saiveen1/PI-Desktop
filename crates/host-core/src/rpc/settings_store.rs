use super::{
    call_trace, effective_command_shell_id, gate_default_command_shell_setting,
    merge_settings_value, normalize_settings_value, prune_unresolvable_image_bindings,
    validate_settings_value, AppState, JsonRpcError, Value,
};
use rusqlite::{Transaction, TransactionBehavior};

#[path = "prompt_baseline.rs"]
mod prompt_baseline;

pub(super) fn persist(st: &AppState, mut params: Value) -> Result<Value, JsonRpcError> {
    validate_settings_value(&params)?;
    if let Some(value) = params.get("promptBaseline") {
        prompt_baseline::validate(value)
            .map_err(|message| super::rpc_err(1002, message, "INVALID_PARAMS"))?;
    }
    let stored = st.db.get_setting("app").map_err(call_trace::internal)?;
    let incoming_shell = params.get("defaultCommandShell").and_then(Value::as_str);
    let current_shell = effective_command_shell_id(stored.as_ref());
    if incoming_shell.is_some_and(|shell| current_shell.as_deref() != Some(shell)) {
        gate_default_command_shell_setting(st)?;
    }
    let trace_only =
        params.get("callTrace").is_some() && params.as_object().is_some_and(|m| m.len() == 1);
    let tx = Transaction::new_unchecked(st.db.conn(), TransactionBehavior::Immediate)
        .map_err(call_trace::internal)?;
    call_trace::take_patch(&tx, &mut params)?;
    let mut settings = normalize_settings_value(merge_settings_value(stored, params));
    if !trace_only {
        prune_unresolvable_image_bindings(&st.db, &mut settings).map_err(call_trace::internal)?;
        st.db
            .set_setting("app", &settings)
            .map_err(call_trace::internal)?;
    }
    tx.commit().map_err(call_trace::internal)?;
    Ok(settings)
}
