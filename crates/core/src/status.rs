use serde::Serialize;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Status {
    pub gain_db: i8,
    pub stereo: bool,
    /// Bit 0 is TX1, bit 1 is TX2.
    pub tx_mask: u8,
    pub receiver: Receiver,
    /// Online transmitters in slot order, including slots awaiting data.
    pub transmitters: Vec<Transmitter>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Receiver {
    pub model: Option<String>,
    pub firmware: Option<String>,
    pub monitoring_gain_db: Option<i8>,
    /// Raw mode: 0 = mono, 2 = stereo. Other codes are not confirmed here.
    pub channel_mode: u8,
    pub noise_cancellation: NoiseCancellation,
    pub auto_off: bool,
    pub safety_track: Option<bool>,
    pub clipping_control: Option<bool>,
    pub plug_free_external_speaker: Option<bool>,
    pub attached_over_usb: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Transmitter {
    /// One-based slot number, not a device identifier.
    pub slot: u8,
    pub model: Option<String>,
    pub firmware: Option<String>,
    /// Raw nonzero battery grade, where 1 is full; not a percentage.
    pub battery_level: Option<u8>,
    pub charging: Option<bool>,
    /// Device meter units, not dBFS. May represent the mix in mono mode.
    pub input_level: Option<u8>,
    pub gain_db: Option<i8>,
    pub muted: Option<bool>,
    pub low_cut: Option<bool>,
    pub auto_off: Option<bool>,
    pub led_on: Option<bool>,
    pub clipping_control: Option<bool>,
    pub noise_cancellation: Option<NoiseCancellation>,
    pub noise_cancellation_via_button: Option<bool>,
    pub auto_off_timer_active: Option<bool>,
    pub loudness_balance: Option<bool>,
    pub voice_tone: Option<VoiceTone>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NoiseCancellation {
    Off,
    Low,
    High,
    #[default]
    Unknown,
}

impl NoiseCancellation {
    fn decode(enabled: bool, level: u8) -> Self {
        match (enabled, level) {
            (false, _) => Self::Off,
            (true, 0) => Self::Low,
            (true, 1) => Self::High,
            _ => Self::Unknown,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VoiceTone {
    Regular,
    Rich,
    Bright,
    Unknown,
}

#[derive(Default)]
pub(crate) struct StreamStatus {
    status: Status,
    slots: [Transmitter; 2],
    has_receiver_state: bool,
}

impl StreamStatus {
    pub(crate) fn snapshot(&self) -> Option<Status> {
        if !self.has_receiver_state {
            return None;
        }
        let mut snapshot = self.status.clone();
        snapshot.transmitters = self
            .slots
            .iter()
            .enumerate()
            .filter(|(i, _)| self.status.tx_mask & (1 << i) != 0)
            .map(|(i, tx)| Transmitter {
                slot: i as u8 + 1,
                ..tx.clone()
            })
            .collect();
        Some(snapshot)
    }

    pub(crate) fn apply(&mut self, packet: &[u8]) -> bool {
        if packet[8..11] != [0, 0x5b, 3] {
            return false;
        }
        let Some(records) = records(&packet[11..packet.len() - 2]) else {
            return false;
        };
        // Resolve topology before applying TX records, irrespective of record order.
        let mut updated = false;
        for &(kind, index, data) in &records {
            if kind == 3 && index == 0 && data.len() >= 25 {
                self.receiver_status(data);
                updated = true;
            }
        }
        for (kind, index, data) in records {
            if index == 0 {
                updated |= identity(
                    kind,
                    data,
                    &mut self.status.receiver.model,
                    &mut self.status.receiver.firmware,
                );
            } else if (1..=2).contains(&index) {
                let connected = self.status.tx_mask & (1 << (index - 1)) != 0;
                let tx = &mut self.slots[index as usize - 1];
                if connected || !self.has_receiver_state {
                    match (kind, data) {
                        (2, [a, b, c, d, ..]) => {
                            tx.noise_cancellation =
                                Some(NoiseCancellation::decode(b & 1 != 0, (a >> 5) & 3));
                            let battery = (b >> 2) & 7;
                            tx.battery_level = (battery != 0).then_some(battery);
                            tx.charging = Some(b & 2 != 0);
                            tx.gain_db = data.get(7).map(|n| *n as i8);
                            tx.muted = Some(a & 4 != 0);
                            tx.low_cut = Some(d & 0x20 != 0);
                            tx.auto_off = Some(a & 0x10 != 0);
                            tx.noise_cancellation_via_button = Some(a & 0x80 != 0);
                            tx.auto_off_timer_active = Some(a & 8 != 0);
                            tx.loudness_balance = data.get(5).map(|n| n & 0x80 != 0);
                            tx.led_on = Some(a & 2 == 0);
                            tx.clipping_control = Some(c & 4 != 0);
                            tx.voice_tone = Some(match d >> 6 {
                                0 => VoiceTone::Regular,
                                1 => VoiceTone::Rich,
                                2 => VoiceTone::Bright,
                                _ => VoiceTone::Unknown,
                            });
                            updated = true;
                        }
                        (5, [level]) => {
                            tx.input_level = Some(*level);
                            updated = true;
                        }
                        _ => updated |= identity(kind, data, &mut tx.model, &mut tx.firmware),
                    }
                } else if matches!(kind, 1 | 6) {
                    // An identity push can precede the status push announcing this slot.
                    identity(kind, data, &mut tx.model, &mut tx.firmware);
                }
            }
        }
        updated
    }

    fn receiver_status(&mut self, data: &[u8]) {
        let tx_mask = data[24] & 3;
        for (i, slot) in self.slots.iter_mut().enumerate() {
            if tx_mask & (1 << i) == 0
                && (!self.has_receiver_state || self.status.tx_mask & (1 << i) != 0)
            {
                *slot = Transmitter::default();
            }
        }
        self.has_receiver_state = true;
        self.status.tx_mask = tx_mask;
        self.status.gain_db = data[2] as i8;
        let rx = &mut self.status.receiver;
        rx.channel_mode = (data[1] >> 1) & 7;
        self.status.stereo = rx.channel_mode == 2;
        rx.noise_cancellation = NoiseCancellation::decode(data[0] & 0x20 != 0, (data[0] >> 3) & 3);
        rx.auto_off = data[1] & 1 != 0;
        rx.monitoring_gain_db = Some(data[7] as i8);
        rx.safety_track = data.get(28).map(|n| n & 0x40 != 0);
        rx.clipping_control = data.get(28).map(|n| n & 0x10 != 0);
        rx.plug_free_external_speaker = data.get(28).map(|n| n & 2 != 0);
        rx.attached_over_usb = data.get(28).map(|n| n & 8 != 0);
    }
}

/// The status block is a TLV sequence. Require a complete block before merging
/// any record, so malformed pushes cannot partially replace the snapshot.
fn records(payload: &[u8]) -> Option<Vec<(u8, u32, &[u8])>> {
    let &[3, lo, hi, ref tail @ ..] = payload else {
        return None;
    };
    let mut rest = tail.get(..usize::from(u16::from_le_bytes([lo, hi])))?;
    let mut result = Vec::new();
    while !rest.is_empty() {
        let &[kind, a, b, c, d, len, ref body @ ..] = rest else {
            return None;
        };
        let (value, next) = body.split_at_checked(usize::from(len))?;
        result.push((kind, u32::from_le_bytes([a, b, c, d]), value));
        rest = next;
    }
    Some(result)
}

fn identity(
    kind: u8,
    data: &[u8],
    model: &mut Option<String>,
    firmware: &mut Option<String>,
) -> bool {
    match (kind, data) {
        // Only the version is used; the remainder can contain a serial number.
        (1, [d, c, b, a, ..]) => *firmware = Some(format!("{a:02}.{b:02}.{c:02}.{d:02}")),
        (6, bytes) => {
            let bytes = bytes.strip_suffix(&[0]).unwrap_or(bytes);
            if bytes.is_empty() || !bytes.iter().all(|b| b.is_ascii_graphic() || *b == b' ') {
                return false;
            }
            *model = Some(String::from_utf8_lossy(bytes).into_owned());
        }
        _ => return false,
    }
    true
}
