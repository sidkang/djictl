//! Passive decoding of legacy BLE status pushes from a single Mic Mini / Mini 2 TX.
//!
//! The transport must select a supported peripheral; DUML status is not proof
//! of the device model. Mini 2S uses a different payload layout and is excluded.

use crate::frames;
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Status {
    pub firmware: Option<String>,
    pub battery_level: Option<u8>,
    pub charging: Option<bool>,
    pub auto_off: Option<bool>,
    pub led_on: Option<bool>,
    pub noise_cancellation_via_button: Option<bool>,
}

#[derive(Default)]
pub struct Decoder {
    pending: Vec<u8>,
}

impl Decoder {
    /// Return the latest supported status in the bytes received so far. An
    /// unchanged but freshly received status also counts as an update.
    pub fn push(&mut self, bytes: &[u8]) -> Option<Status> {
        self.pending.extend_from_slice(bytes);
        frames(&mut self.pending)
            .iter()
            .rev()
            .find_map(|frame| status(frame))
    }
}

fn status(frame: &[u8]) -> Option<Status> {
    if frame[9..11] != [0x5b, 0x03] {
        return None;
    }
    let [1, _, _, flags, power, _, led, 2, minor, patch, build, ..] = frame[11..frame.len() - 2]
    else {
        return None;
    };
    // Legacy Mini/Mini 2 use firmware family V02 and a kind byte at offset 0.
    // Ignore the identifier bytes following the version entirely.
    let battery = (power >> 2) & 7;
    Some(Status {
        firmware: Some(format!("02.{minor:02}.{patch:02}.{build:02}")),
        battery_level: (battery != 0).then_some(battery),
        charging: Some(power & 0x02 != 0),
        auto_off: Some(flags & 0x10 != 0),
        led_on: Some(led & 0x80 == 0),
        noise_cancellation_via_button: Some(flags & 0x80 != 0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checksum;

    fn packet(command: u8, payload: &[u8]) -> Vec<u8> {
        let len = (13 + payload.len()) as u8;
        let mut frame = vec![0x55, len, 4, 0, 0x3a, 2, 0, 0, 0, 0x5b, command];
        frame[3] = checksum(&frame[..3], 0x77, 0x8c) as u8;
        frame.extend_from_slice(payload);
        frame.extend_from_slice(&checksum(&frame, 0x3692, 0x8408).to_le_bytes());
        frame
    }

    #[test]
    fn fragmented_notifications_report_only_verified_fields() {
        let packet = packet(3, &[1, 0, 0, 0x90, 0x16, 0, 0x80, 2, 3, 17, 0]);
        let mut decoder = Decoder::default();
        for byte in &packet[..packet.len() - 1] {
            assert!(decoder.push(&[*byte]).is_none());
        }
        let actual = decoder.push(&packet[packet.len() - 1..]).unwrap();
        assert_eq!(actual.firmware.as_deref(), Some("02.03.17.00"));
        assert_eq!(actual.battery_level, Some(5));
        assert_eq!(actual.charging, Some(true));
        assert_eq!(actual.auto_off, Some(true));
        assert_eq!(actual.led_on, Some(false));
        assert_eq!(actual.noise_cancellation_via_button, Some(true));
    }

    #[test]
    fn corrupt_truncated_and_unsupported_packets_cannot_update_status() {
        let good = packet(3, &[1, 0, 0, 0, 4, 0, 0, 2, 3, 17, 0]);
        let mut corrupt = good.clone();
        corrupt[15] ^= 1;
        let mut decoder = Decoder::default();
        for bad in [
            corrupt,
            packet(3, &[1, 0, 0, 0, 4, 0, 0, 2, 3, 17]),
            packet(3, &[1, 0, 0, 0, 4, 0, 0, 30, 3, 17, 0]),
            packet(3, &[3, 0, 0, 2, 4, 0, 0, 2, 3, 17, 0]),
            packet(1, &[1, 0, 0, 0, 4, 0, 0, 2, 3, 17, 0]),
        ] {
            assert!(decoder.push(&bad).is_none());
        }
        assert_eq!(decoder.push(&good).unwrap().battery_level, Some(1));
        assert!(decoder.push(&[]).is_none());
    }

    #[test]
    fn latest_complete_status_replaces_state_and_ignores_identifiers() {
        let mut bytes = packet(3, &[1, 0, 0, 0x10, 0x16, 0, 0x80, 2, 3, 17, 0]);
        let mut payload = vec![1, 0, 0, 0, 0, 0, 0, 2, 3, 17, 0, 8];
        payload.extend(b"SECRET12");
        bytes.extend(packet(3, &payload));
        let mut decoder = Decoder::default();
        let last = decoder.push(&bytes).unwrap();
        assert_eq!(last.battery_level, None);
        assert_eq!(last.charging, Some(false));
        assert_eq!(last.auto_off, Some(false));
        assert_eq!(last.led_on, Some(true));
        assert!(!format!("{last:?}").contains("SECRET12"));
        assert_eq!(decoder.push(&packet(3, &payload)), Some(last));
    }
}
