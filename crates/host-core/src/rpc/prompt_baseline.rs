use serde_json::Value;

/// Mirror the versioned shared contract. Well-formed future section IDs are
/// preserved by older editors, but cannot create or execute a runtime section.
pub(super) fn validate(value: &Value) -> Result<(), &'static str> {
    let data = value
        .as_object()
        .ok_or("promptBaseline must be an object")?;
    if data.get("version").and_then(Value::as_f64) != Some(1.0)
        || data
            .keys()
            .any(|key| !matches!(key.as_str(), "version" | "overrides" | "replacement"))
    {
        return Err("unsupported promptBaseline format");
    }
    let overrides = data
        .get("overrides")
        .and_then(Value::as_object)
        .filter(|map| map.len() <= 128)
        .ok_or("invalid promptBaseline overrides")?;
    for key in overrides.keys() {
        let bytes = key.as_bytes();
        if bytes.len() > 64
            || !bytes.first().is_some_and(u8::is_ascii_alphabetic)
            || !bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
            || matches!(key.as_str(), "constructor" | "prototype" | "__proto__")
        {
            return Err("invalid promptBaseline section ID");
        }
    }
    let mut total = 0;
    for text in overrides.values().chain(data.get("replacement")) {
        let text = text
            .as_str()
            .ok_or("promptBaseline text must be a string")?;
        total += text.len();
        if text.len() > 64 * 1024 || total > 256 * 1024 {
            return Err("promptBaseline exceeds the UTF-8 byte limit");
        }
    }
    Ok(())
}
