use crate::Result;
use djictl_core::Status;
use std::io::Write;

fn flag(value: Option<bool>) -> &'static str {
    match value {
        Some(true) => "on",
        Some(false) => "off",
        None => "unknown",
    }
}

fn gain(value: Option<i8>) -> String {
    value.map_or_else(|| "unknown".to_owned(), |db| format!("{db:+} dB"))
}

fn identity(value: Option<&str>) -> String {
    value
        .unwrap_or("unknown")
        .chars()
        .filter(|ch| !ch.is_control())
        .collect()
}

pub(crate) fn write_status(out: &mut impl Write, status: &Status, json: bool) -> Result<()> {
    if json {
        writeln!(out, "{}", serde_json::to_string(status)?)?;
        return Ok(());
    }
    let rx = &status.receiver;
    let mode = match rx.channel_mode {
        0 => "mono".to_string(),
        2 => "stereo".to_string(),
        n => format!("unknown (mode {n})"),
    };
    writeln!(
        out,
        "RX: {} (firmware {})",
        identity(rx.model.as_deref()),
        identity(rx.firmware.as_deref())
    )?;
    writeln!(
        out,
        "  Channel: {mode}; gain: {}; monitoring: {}",
        gain(Some(status.gain_db)),
        gain(rx.monitoring_gain_db)
    )?;
    writeln!(
        out,
        "  Noise cancellation: {:?} (hardware); auto-off: {}",
        rx.noise_cancellation,
        flag(Some(rx.auto_off))
    )?;
    writeln!(
        out,
        "  Safety track: {}; clipping control: {}; external speaker: {}",
        flag(rx.safety_track),
        flag(rx.clipping_control),
        flag(rx.plug_free_external_speaker)
    )?;
    for slot in 1..=2 {
        if status.tx_mask & (1 << (slot - 1)) == 0 {
            writeln!(out, "TX{slot}: disconnected")?;
            continue;
        }
        let Some(tx) = status.transmitters.iter().find(|tx| tx.slot == slot) else {
            writeln!(out, "TX{slot}: connected (details unavailable)")?;
            continue;
        };
        writeln!(
            out,
            "TX{slot}: {} (firmware {})",
            identity(tx.model.as_deref()),
            identity(tx.firmware.as_deref())
        )?;
        let battery = tx.battery_level.map_or_else(
            || "unknown".into(),
            |level| format!("code {level} (1 is highest)"),
        );
        let input = tx
            .input_level
            .map_or_else(|| "unknown".into(), |level| level.to_string());
        writeln!(
            out,
            "  Battery: {battery}; charging: {}; input level: {input}; gain: {}",
            flag(tx.charging),
            gain(tx.gain_db)
        )?;
        writeln!(
            out,
            "  Low cut: {}; LED: {}; auto-off: {}; mute: {}; clipping control: {}",
            flag(tx.low_cut),
            flag(tx.led_on),
            flag(tx.auto_off),
            flag(tx.muted),
            flag(tx.clipping_control)
        )?;
        writeln!(
            out,
            "  Voice tone: {}; noise cancellation: {}",
            tx.voice_tone
                .as_ref()
                .map_or_else(|| "unknown".into(), |v| format!("{v:?}")),
            tx.noise_cancellation
                .as_ref()
                .map_or_else(|| "unknown".into(), |v| format!("{v:?}"))
        )?;
    }
    Ok(())
}
