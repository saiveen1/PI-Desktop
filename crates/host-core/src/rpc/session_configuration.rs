use serde_json::Value;

use super::{rpc_err, JsonRpcError};
use crate::sessions::ObserverMode;

/// Omission preserves consent; explicit null and non-enum values are invalid.
pub(super) fn observer_mode_param(params: &Value) -> Result<Option<ObserverMode>, JsonRpcError> {
    params
        .get("observerMode")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| {
            rpc_err(
                1002,
                "observerMode must be off, endless, or guard",
                "INVALID_PARAMS",
            )
        })
}

pub(super) fn observer_max_continuations_param(
    params: &Value,
) -> Result<Option<Option<i64>>, JsonRpcError> {
    match params.get("observerMaxContinuations") {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(value) => value
            .as_i64()
            .filter(|limit| (1..=100).contains(limit))
            .map(|limit| Some(Some(limit)))
            .ok_or_else(|| {
                rpc_err(
                    1002,
                    "observerMaxContinuations must be an integer from 1 to 100 or null",
                    "INVALID_PARAMS",
                )
            }),
    }
}
