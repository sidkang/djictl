//! Allowlisted settings for the Mobile RX, independent of USB or a CLI.
use crate::{NoiseCancellation, Status, Transmitter, VoiceTone, checksum};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Field {
    RxGain,
    MonitorGain,
    Channel,
    Safety,
    Clipping,
    RxAutoOff,
    LowCut,
    Led,
    TxAutoOff,
    Tone(u8),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Value {
    Switch(bool),
    Db(i8),
    Stereo(bool),
    Tone(VoiceTone),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    field: Field,
    value: Value,
}

fn tx_key(key: &str) -> Option<(u8, &str)> {
    let (target, name) = key.split_once('.')?;
    let slot = match target {
        "tx1" => 1,
        "tx2" => 2,
        _ => return None,
    };
    Some((slot, name))
}

fn on_off(value: bool) -> &'static str {
    if value { "on" } else { "off" }
}

fn channel(stereo: bool) -> &'static str {
    if stereo { "stereo" } else { "mono" }
}

fn tone(value: VoiceTone) -> &'static str {
    match value {
        VoiceTone::Regular => "regular",
        VoiceTone::Rich => "rich",
        VoiceTone::Bright => "bright",
        VoiceTone::Unknown => "unknown",
    }
}

fn noise(value: NoiseCancellation) -> &'static str {
    match value {
        NoiseCancellation::Off => "off",
        NoiseCancellation::Low => "low",
        NoiseCancellation::High => "high",
        NoiseCancellation::Unknown => "unknown",
    }
}

impl Change {
    pub fn parse(key: &str, value: &str) -> Result<Self, String> {
        use Field::*;
        let field = match key {
            "rx.gain" => RxGain,
            "rx.monitoring-gain" => MonitorGain,
            "rx.channel" => Channel,
            "rx.safety-track" => Safety,
            "rx.clipping-control" => Clipping,
            "rx.auto-off" => RxAutoOff,
            "tx.low-cut" => LowCut,
            "tx.led" => Led,
            "tx.auto-off" => TxAutoOff,
            _ => match tx_key(key) {
                Some((slot, "voice-tone")) => Tone(slot),
                Some((_, "low-cut" | "led" | "auto-off")) => {
                    return Err(format!(
                        "{key} is only writable through the tx broadcast target"
                    ));
                }
                _ if key.ends_with(".noise-cancellation") => {
                    return Err(format!("{key} is controlled by the hardware switch"));
                }
                _ => return Err(format!("unknown or read-only setting: {key}")),
            },
        };
        let value = match field {
            RxGain | MonitorGain => {
                let step = if field == RxGain { 6 } else { 1 };
                let db = value
                    .parse::<i8>()
                    .ok()
                    .filter(|db| (-12..=12).contains(db) && db % step == 0)
                    .ok_or_else(|| format!("{key} expects −12 to +12 dB in {step} dB steps"))?;
                Value::Db(db)
            }
            Channel => Value::Stereo(match value {
                "mono" => false,
                "stereo" => true,
                _ => return Err(format!("{key} expects mono or stereo")),
            }),
            Tone(_) => Value::Tone(match value {
                "regular" => VoiceTone::Regular,
                "rich" => VoiceTone::Rich,
                "bright" => VoiceTone::Bright,
                _ => return Err(format!("{key} expects regular, rich or bright")),
            }),
            _ => Value::Switch(match value {
                "on" | "true" => true,
                "off" | "false" => false,
                _ => return Err(format!("{key} expects on or off")),
            }),
        };
        Ok(Self { field, value })
    }

    pub fn key(&self) -> &str {
        match self.field {
            Field::RxGain => "rx.gain",
            Field::MonitorGain => "rx.monitoring-gain",
            Field::Channel => "rx.channel",
            Field::Safety => "rx.safety-track",
            Field::Clipping => "rx.clipping-control",
            Field::RxAutoOff => "rx.auto-off",
            Field::LowCut => "tx.low-cut",
            Field::Led => "tx.led",
            Field::TxAutoOff => "tx.auto-off",
            Field::Tone(1) => "tx1.voice-tone",
            Field::Tone(_) => "tx2.voice-tone",
        }
    }

    pub fn value(&self) -> String {
        match self.value {
            Value::Switch(b) => on_off(b).into(),
            Value::Db(db) => db.to_string(),
            Value::Stereo(b) => channel(b).into(),
            Value::Tone(v) => tone(v).into(),
        }
    }

    /// Encode only after validating this change against live status with `plan`.
    /// Wire layout documented by Lavdeck and DJI-Mic-Utility (DUML v1, params v2).
    pub fn packet(&self, seq: u16) -> Vec<u8> {
        use Field::*;
        let (target, id): (u32, u16) = match self.field {
            RxGain => (0, 0x0039),
            MonitorGain => (0, 0x0026),
            Channel => (0, 0x0008),
            Safety => (0, 0x0021),
            Clipping => (0, 0x001e),
            RxAutoOff => (0, 0x0010),
            LowCut => (0xffff, 0x0003),
            Led => (0xffff, 0x000a),
            TxAutoOff => (0xffff, 0x0010),
            Tone(slot) => (u32::from(slot), 0x0029),
        };
        let b = match self.value {
            Value::Switch(on) if self.field == Led => {
                if on {
                    0
                } else {
                    2
                }
            }
            Value::Switch(on) => u8::from(on),
            Value::Db(db) => db as u8,
            Value::Stereo(b) => 2 * u8::from(b),
            Value::Tone(VoiceTone::Regular) => 0,
            Value::Tone(VoiceTone::Rich) => 1,
            Value::Tone(VoiceTone::Bright) => 2,
            Value::Tone(VoiceTone::Unknown) => unreachable!("parsed tone cannot be unknown"),
        };
        let [lo, hi] = seq.to_le_bytes();
        let mut packet = vec![
            0x55, 0x16, 0x04, 0xfc, 0x02, 0x5a, lo, hi, 0x40, 0x5b, 0x01, 0x02,
        ];
        packet.extend(target.to_le_bytes());
        packet.extend(id.to_le_bytes());
        packet.extend([1, b]);
        packet.extend(checksum(&packet, 0x3692, 0x8408).to_le_bytes());
        packet
    }
}

fn transmitter(s: &Status, slot: u8) -> Result<&Transmitter, String> {
    if s.tx_mask & (1 << (slot - 1)) == 0 {
        return Err(format!("TX{slot} is disconnected"));
    }
    s.transmitters
        .iter()
        .find(|tx| tx.slot == slot)
        .ok_or_else(|| format!("TX{slot} details are unavailable"))
}

fn active(s: &Status) -> Result<Vec<&Transmitter>, String> {
    let units: Vec<_> = (1..=2)
        .filter(|slot| s.tx_mask & (1 << (slot - 1)) != 0)
        .map(|slot| transmitter(s, slot))
        .collect::<Result<_, _>>()?;
    if units.is_empty() {
        return Err("no transmitters are connected".into());
    }
    Ok(units)
}

fn tx_value(tx: &Transmitter, name: &str) -> Result<Option<String>, String> {
    let switch = |v: Option<bool>| v.map(|b| on_off(b).into());
    let number = |v: Option<u8>| v.map(|n| n.to_string());
    Ok(match name {
        "low-cut" => switch(tx.low_cut),
        "led" => switch(tx.led_on),
        "auto-off" => switch(tx.auto_off),
        "clipping-control" => switch(tx.clipping_control),
        "muted" => switch(tx.muted),
        "charging" => switch(tx.charging),
        "battery" | "battery-level" => number(tx.battery_level),
        "input-level" => number(tx.input_level),
        "gain" => tx.gain_db.map(|db| db.to_string()),
        "voice-tone" => tx
            .voice_tone
            .filter(|&v| v != VoiceTone::Unknown)
            .map(|v| tone(v).into()),
        "noise-cancellation" => tx
            .noise_cancellation
            .filter(|&v| v != NoiseCancellation::Unknown)
            .map(|v| noise(v).into()),
        "model" => tx.model.clone(),
        "firmware" => tx.firmware.clone(),
        _ => return Err(format!("unknown transmitter setting: {name}")),
    })
}

pub fn get(s: &Status, key: &str) -> Result<String, String> {
    let rx = &s.receiver;
    let switch = |v: Option<bool>| v.map(|b| on_off(b).into());
    let known = |v: Option<String>| v.ok_or_else(|| format!("{key} is unavailable"));
    known(match key {
        "rx.gain" => Some(s.gain_db.to_string()),
        "rx.monitoring-gain" => rx.monitoring_gain_db.map(|db| db.to_string()),
        "rx.channel" => match rx.channel_mode {
            0 => Some(channel(false).into()),
            2 => Some(channel(true).into()),
            _ => None,
        },
        "rx.safety-track" => switch(rx.safety_track),
        "rx.clipping-control" => switch(rx.clipping_control),
        "rx.auto-off" => switch(Some(rx.auto_off)),
        "rx.external-speaker" => switch(rx.plug_free_external_speaker),
        "rx.noise-cancellation" if rx.noise_cancellation != NoiseCancellation::Unknown => {
            Some(noise(rx.noise_cancellation).into())
        }
        "rx.noise-cancellation" => None,
        "rx.model" => rx.model.clone(),
        "rx.firmware" => rx.firmware.clone(),
        "tx.low-cut" | "tx.led" | "tx.auto-off" => {
            let name = &key[3..];
            let mut value = None;
            for tx in active(s)? {
                let current = known(tx_value(tx, name)?)?;
                if value.as_ref().is_some_and(|v| v != &current) {
                    return Err(format!("{key} differs between connected transmitters"));
                }
                value = Some(current);
            }
            value
        }
        _ => match tx_key(key) {
            Some((slot, name)) => tx_value(transmitter(s, slot)?, name)?,
            None => return Err(format!("unknown setting: {key}")),
        },
    })
}

/// Preflight a complete batch before sending anything. Do not widen a TX target
/// or implicitly disable safety track/change channel to satisfy a constraint.
pub fn plan(s: &Status, requested: &[Change]) -> Result<Vec<Change>, String> {
    if requested.is_empty() {
        return Ok(Vec::new());
    }
    let rx = &s.receiver;
    if (rx.model.as_deref(), rx.firmware.as_deref())
        != (Some("DJI Mic Mini 2"), Some("02.03.17.00"))
    {
        return Err("writes are not verified for this receiver model or firmware".into());
    }
    let check_tx = |tx: &Transmitter, tone: bool| {
        let model_ok = match tx.model.as_deref() {
            Some("DJI Mic Mini 2") => true,
            Some("DJI Mic Mini") => !tone,
            _ => false,
        };
        if model_ok && tx.firmware.as_deref() == Some("02.03.17.00") {
            Ok(())
        } else {
            Err(format!(
                "{} is not verified for TX{} model or firmware",
                if tone {
                    "voice tone"
                } else {
                    "broadcast settings"
                },
                tx.slot
            ))
        }
    };
    let mut planned = Vec::new();
    let mut mode = None;
    let mut safety = None;
    for (i, change) in requested.iter().enumerate() {
        let key = change.key();
        if requested[..i]
            .iter()
            .any(|other| other.field == change.field)
        {
            return Err(format!("duplicate setting: {key}"));
        }
        match change.field {
            Field::Tone(slot) => check_tx(transmitter(s, slot)?, true)?,
            Field::LowCut | Field::Led | Field::TxAutoOff => {
                for tx in active(s)? {
                    check_tx(tx, false)?;
                }
            }
            _ => {}
        }
        if get(s, key)? == change.value() {
            continue;
        }
        match change.value {
            Value::Stereo(stereo) => mode = Some(stereo),
            Value::Switch(on) if change.field == Field::Safety => safety = Some(on),
            _ => {}
        }
        planned.push(change.clone());
    }
    if mode == Some(true) || safety == Some(true) {
        let final_safety = safety
            .or(rx.safety_track)
            .ok_or("safety-track state is unavailable")?;
        let final_stereo = mode
            .or(match rx.channel_mode {
                0 => Some(false),
                2 => Some(true),
                _ => None,
            })
            .ok_or("channel state is unavailable")?;
        if final_stereo && final_safety {
            return Err(
                "safety track requires mono; explicitly change channel or disable safety track"
                    .into(),
            );
        }
    }
    planned.sort_by_key(|c| match (c.field, c.value) {
        (Field::Safety, Value::Switch(false)) | (Field::Channel, Value::Stereo(false)) => 0,
        _ => 1,
    });
    Ok(planned)
}

/// Acknowledge only a matching, valid response from the RX; ignore other frames.
pub fn ack(frame: &[u8], seq: u16) -> Option<Result<(), String>> {
    if frame.len() != 14
        || frame[..3] != [0x55, 14, 4]
        || frame[4..6] != [0x5a, 2]
        || frame[6..8] != seq.to_le_bytes()
        || frame[8..11] != [0x80, 0x5b, 1]
        || checksum(&frame[..3], 0x77, 0x8c) != u16::from(frame[3])
        || checksum(frame, 0x3692, 0x8408) != 0
    {
        return None;
    }
    Some(match frame[11] {
        0 => Ok(()),
        0xff => Err("receiver rejected the setting".into()),
        code => Err(format!(
            "receiver returned unknown setting result 0x{code:02x}"
        )),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Receiver;

    fn change(key: &str, value: &str) -> Change {
        Change::parse(key, value).unwrap()
    }

    fn snapshot() -> Status {
        Status {
            tx_mask: 2,
            receiver: Receiver {
                model: Some("DJI Mic Mini 2".into()),
                firmware: Some("02.03.17.00".into()),
                safety_track: Some(false),
                ..Receiver::default()
            },
            transmitters: vec![Transmitter {
                slot: 2,
                model: Some("DJI Mic Mini 2".into()),
                firmware: Some("02.03.17.00".into()),
                low_cut: Some(false),
                led_on: Some(true),
                battery_level: Some(1),
                ..Transmitter::default()
            }],
            ..Status::default()
        }
    }

    #[test]
    fn packets_match_reference_gain_and_broadcast_led_layout() {
        assert_eq!(
            change("rx.gain", "-12").packet(0x0101),
            [
                0x55, 0x16, 0x04, 0xfc, 2, 0x5a, 1, 1, 0x40, 0x5b, 1, 2, 0, 0, 0, 0, 0x39, 0, 1,
                0xf4, 0xac, 0x8d,
            ]
        );
        let off = change("tx.led", "false").packet(2);
        assert_eq!(&off[11..20], &[2, 0xff, 0xff, 0, 0, 0x0a, 0, 1, 2]);
        assert_eq!(change("tx.led", "on").packet(2)[19], 0);
        assert_eq!(change("tx2.voice-tone", "bright").packet(2)[12], 2);
    }

    #[test]
    fn validates_before_returning_a_batch() {
        let mut s = snapshot();
        assert_eq!(get(&s, "tx2.battery"), Ok("1".into()));
        assert!(plan(&s, &[change("rx.gain", "0")]).unwrap().is_empty());
        assert!(Change::parse("rx.gain", "1").is_err());
        assert!(Change::parse("rx.noise-cancellation", "high").is_err());
        assert!(Change::parse("tx2.led", "on").is_err());
        assert!(
            plan(
                &s,
                &[change("rx.gain", "6"), change("tx1.voice-tone", "bright")]
            )
            .is_err()
        );
        assert!(plan(&s, &[change("rx.gain", "0"), change("rx.gain", "6")]).is_err());
        s.receiver.firmware = None;
        assert!(plan(&s, &[change("rx.gain", "6")]).is_err());
    }

    #[test]
    fn broadcast_requires_known_equal_states() {
        let mut s = snapshot();
        s.tx_mask = 3;
        assert!(get(&s, "tx.low-cut").is_err());
        let mut second = s.transmitters[0].clone();
        second.slot = 1;
        second.low_cut = Some(true);
        s.transmitters.push(second);
        assert!(get(&s, "tx.low-cut").is_err());
        assert!(plan(&s, &[change("tx.low-cut", "on")]).is_err());
        s.transmitters[1].low_cut = Some(false);
        assert_eq!(get(&s, "tx.low-cut"), Ok("off".into()));
        assert_eq!(plan(&s, &[change("tx.low-cut", "true")]).unwrap().len(), 1);
    }

    #[test]
    fn safety_constraints_and_ordering() {
        let mut s = snapshot();
        s.receiver.channel_mode = 2;
        let stereo = change("rx.channel", "stereo");
        let mono = change("rx.channel", "mono");
        let enable = change("rx.safety-track", "on");
        let disable = change("rx.safety-track", "off");
        assert!(plan(&s, std::slice::from_ref(&enable)).is_err());
        assert_eq!(
            plan(&s, &[enable.clone(), mono.clone()]).unwrap(),
            [mono, enable]
        );
        s.receiver.channel_mode = 0;
        s.receiver.safety_track = Some(true);
        assert!(plan(&s, std::slice::from_ref(&stereo)).is_err());
        assert_eq!(
            plan(&s, &[stereo.clone(), disable.clone()]).unwrap(),
            [disable, stereo]
        );
    }

    #[test]
    fn ack_checks_sender_sequence_command_and_crc() {
        fn response(code: u8) -> Vec<u8> {
            let mut bytes = vec![0x55, 14, 4, 0, 0x5a, 2, 7, 0, 0x80, 0x5b, 1, code];
            bytes[3] = checksum(&bytes[..3], 0x77, 0x8c) as u8;
            bytes.extend(checksum(&bytes, 0x3692, 0x8408).to_le_bytes());
            bytes
        }
        assert_eq!(ack(&response(0), 7), Some(Ok(())));
        assert!(ack(&response(0xff), 7).unwrap().is_err());
        assert!(ack(&response(1), 7).unwrap().is_err());
        assert_eq!(ack(&response(0), 8), None);
        let mut corrupt = response(0);
        corrupt[13] ^= 1;
        assert_eq!(ack(&corrupt, 7), None);
        assert_eq!(ack(&corrupt[..13], 7), None);
    }
}
