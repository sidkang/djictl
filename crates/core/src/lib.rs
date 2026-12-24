//! Passive DUML v1 framing and merged Mobile RX status snapshots.
pub mod ble;
mod confirmation;
pub use confirmation::{Confirmation, Pending};
pub mod settings;
mod status;

pub use status::{NoiseCancellation, Receiver, Status, Transmitter, VoiceTone};

fn checksum(data: &[u8], mut crc: u16, polynomial: u16) -> u16 {
    for &byte in data {
        crc ^= u16::from(byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ if crc & 1 != 0 { polynomial } else { 0 };
        }
    }
    crc
}

/// Extract whole CRC-validated DUML v1 frames in wire order. Discard consumed
/// frames and noise, retaining any trailing partial header or frame.
pub fn frames(bytes: &mut Vec<u8>) -> Vec<Vec<u8>> {
    let mut rest = bytes.as_slice();
    let mut result = Vec::new();
    loop {
        let Some(start) = rest.iter().position(|&b| b == 0x55) else {
            rest = &[];
            break;
        };
        rest = &rest[start..];
        if rest.len() < 4 {
            break;
        }
        let size = usize::from(u16::from_le_bytes([rest[1], rest[2]]) & 1023);
        if rest[2] >> 2 != 1 || size < 13 || checksum(&rest[..3], 0x77, 0x8c) != u16::from(rest[3])
        {
            rest = &rest[1..];
            continue;
        }
        let Some(frame) = rest.get(..size) else { break };
        if checksum(frame, 0x3692, 0x8408) != 0 {
            rest = &rest[1..];
            continue;
        }
        result.push(frame.to_vec());
        rest = &rest[size..];
    }
    bytes.drain(..bytes.len() - rest.len());
    result
}

#[derive(Default)]
pub struct Decoder {
    pending: Vec<u8>,
    status: status::StreamStatus,
}

impl Decoder {
    /// Merge status, identity, and level pushes and return the most recent
    /// snapshot when any of those was decoded and receiver status is known.
    pub fn push(&mut self, bytes: &[u8]) -> Option<Status> {
        self.pending.extend_from_slice(bytes);
        let mut updated = false;
        for frame in frames(&mut self.pending) {
            updated |= self.status.apply(&frame);
        }
        if updated {
            self.status.snapshot()
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(kind: u8, index: u32, value: &[u8]) -> Vec<u8> {
        [
            vec![kind],
            index.to_le_bytes().to_vec(),
            vec![value.len() as u8],
            value.to_vec(),
        ]
        .concat()
    }

    fn push(records: &[Vec<u8>]) -> Vec<u8> {
        let body = records.concat();
        let mut frame = vec![0u8; 11];
        frame[0] = 0x55;
        frame[1..3].copy_from_slice(&(0x400 | (16 + body.len()) as u16).to_le_bytes());
        frame[3] = checksum(&frame[..3], 0x77, 0x8c) as u8;
        frame[9..].copy_from_slice(&[0x5b, 3]);
        frame.push(3);
        frame.extend((body.len() as u16).to_le_bytes());
        frame.extend(body);
        frame.extend(checksum(&frame, 0x3692, 0x8408).to_le_bytes());
        frame
    }

    fn receiver(mask: u8) -> Vec<u8> {
        let mut value = [0u8; 32];
        value[0] = 0x28;
        value[1] = 5;
        value[2] = (-6i8) as u8;
        value[7] = (-1i8) as u8;
        value[24] = mask;
        value[28] = 0x52;
        record(3, 0, &value)
    }

    #[test]
    fn framing_handles_noise_corruption_fragmentation_and_multiple_packets() {
        let frame = push(&[receiver(2)]);
        let mut bytes = vec![255, 85, 2, 0, 238, 16];
        let mut bad_header = frame.clone();
        bad_header[3] ^= 1;
        let mut bad_crc = frame.clone();
        bad_crc[22] ^= 1;
        bytes.extend(bad_header);
        bytes.extend(bad_crc);
        bytes.extend(&frame[..12]);
        assert!(frames(&mut bytes).is_empty());
        assert_eq!(bytes, frame[..12]);
        bytes.extend(&frame[12..]);
        bytes.extend(&frame);
        bytes.extend(&frame[..2]);
        assert_eq!(frames(&mut bytes), vec![frame.clone(), frame.clone()]);
        assert_eq!(bytes, frame[..2]);
    }

    #[test]
    fn merges_identity_settings_and_levels_for_tx2() {
        let identity = push(&[
            record(1, 0, &[4, 3, 2, 1, 0xff]),
            record(6, 0, b"Test RX"),
            record(6, 2, b"Test TX\0"),
            record(1, 2, &[8, 7, 6, 5]),
            record(4, 2, b"REDACTED"),
        ]);
        let mut decoder = Decoder::default();
        assert_eq!(decoder.push(&identity), None);
        let status = push(&[
            record(2, 2, &[0x36, 0x0f, 4, 0xa0, 0, 0, 0, 254]),
            receiver(2),
        ]);
        assert_eq!(decoder.push(&status[..12]), None);
        let snap = decoder.push(&status[12..]).unwrap();
        assert_eq!((snap.gain_db, snap.stereo, snap.tx_mask), (-6, true, 2));
        assert_eq!(snap.receiver.model.as_deref(), Some("Test RX"));
        assert_eq!(snap.receiver.firmware.as_deref(), Some("01.02.03.04"));
        assert_eq!(snap.receiver.monitoring_gain_db, Some(-1));
        assert_eq!(snap.receiver.noise_cancellation, NoiseCancellation::High);
        assert!(snap.receiver.auto_off);
        assert_eq!(snap.receiver.safety_track, Some(true));
        assert_eq!(snap.receiver.clipping_control, Some(true));
        assert_eq!(snap.receiver.plug_free_external_speaker, Some(true));
        let [tx] = snap.transmitters.as_slice() else {
            panic!("expected only TX2")
        };
        assert_eq!(tx.slot, 2);
        assert_eq!(tx.model.as_deref(), Some("Test TX"));
        assert_eq!(tx.firmware.as_deref(), Some("05.06.07.08"));
        assert_eq!(tx.voice_tone, Some(VoiceTone::Bright));
        assert_eq!(tx.battery_level, Some(3));
        assert_eq!(tx.charging, Some(true));
        assert_eq!(tx.gain_db, Some(-2));
        assert_eq!(tx.noise_cancellation, Some(NoiseCancellation::High));
        assert_eq!(tx.muted, Some(true));
        assert_eq!(tx.low_cut, Some(true));
        assert_eq!(tx.auto_off, Some(true));
        assert_eq!(tx.led_on, Some(false));
        let snap = decoder
            .push(&push(&[record(5, 1, &[99]), record(5, 2, &[45])]))
            .unwrap();
        assert_eq!(snap.transmitters[0].input_level, Some(45));
        assert_eq!(snap.transmitters[0].battery_level, Some(3));
    }

    #[test]
    fn disconnect_drops_live_data_and_malformed_packets_are_atomic() {
        let mut decoder = Decoder::default();
        decoder
            .push(&push(&[
                receiver(2),
                record(6, 2, b"Old TX"),
                record(5, 2, &[45]),
            ]))
            .unwrap();
        let malformed = push(&[receiver(0), vec![6, 0, 0, 0, 0, 3, b'x']]);
        assert_eq!(decoder.push(&malformed), None);
        let still_online = decoder.push(&push(&[record(5, 2, &[52])])).unwrap();
        assert_eq!(still_online.tx_mask, 2);
        assert_eq!(still_online.transmitters[0].input_level, Some(52));
        let offline = decoder.push(&push(&[receiver(0)])).unwrap();
        assert!(offline.transmitters.is_empty());
        assert_eq!(decoder.push(&push(&[record(5, 2, &[88])])), None);
        let reconnect = decoder.push(&push(&[receiver(2)])).unwrap();
        assert_eq!(
            reconnect.transmitters,
            vec![Transmitter {
                slot: 2,
                ..Transmitter::default()
            }]
        );
    }
}
