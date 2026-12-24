//! Read-only capability query for the DJI Mic Series Mobile Receiver.

use std::fmt;

use serde::Serialize;

/// Query all capability IDs, with receiver index 0 and sequence 0x1235.
/// Wire format: DUML v1, app → receiver, cmdset 0x5b, command 0x12.
pub const REQUEST: [u8; 19] = [
    0x55, 0x13, 0x04, 0x03, 0x02, 0x5a, 0x35, 0x12, 0x40, 0x5b, 0x12, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x03, 0xfc,
];

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Capabilities {
    pub nodes: Vec<NodeCapabilities>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct NodeCapabilities {
    /// Protocol index: 0 for the receiver, 1 and 2 for transmitter slots.
    pub node_index: u32,
    pub capability_ids: Vec<u16>,
    pub receive_gain: Option<GainRange>,
    pub monitoring_gain: Option<GainRange>,
    pub channel_mask: Option<u8>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct GainRange {
    pub min_db: i32,
    pub max_db: i32,
    pub step_db: i32,
}

/// Decode a complete, CRC-validated frame for [`REQUEST`]. Unknown items expose
/// only their numeric capability IDs; their payloads may contain identifiers.
pub fn parse(frame: &[u8]) -> Result<Capabilities, &'static str> {
    if frame.len() < 15
        || frame[4..6] != [REQUEST[5], REQUEST[4]]
        || frame[6..8] != REQUEST[6..8]
        || frame[8] & 0x80 == 0
        || frame[9..11] != REQUEST[9..11]
    {
        return Err("not a reply to the capability request");
    }

    let total = u16::from_le_bytes([frame[11], frame[12]]);
    let mut blocks = &frame[13..frame.len() - 2];
    if usize::from(total) != blocks.len() {
        return Err("invalid capability payload length");
    }

    let mut nodes: Vec<NodeCapabilities> = Vec::new();
    while !blocks.is_empty() {
        let Some((header, remaining)) = blocks.split_first_chunk::<6>() else {
            return Err("truncated capability node header");
        };
        let [a, b, c, d, lo, hi] = *header;
        let node_index = u32::from_le_bytes([a, b, c, d]);
        let Some((mut items, rest)) =
            remaining.split_at_checked(usize::from(u16::from_le_bytes([lo, hi])))
        else {
            return Err("truncated capability node");
        };
        blocks = rest;
        if nodes.iter().any(|node| node.node_index == node_index) {
            return Err("duplicate capability node");
        }
        let mut node = NodeCapabilities {
            node_index,
            capability_ids: Vec::new(),
            receive_gain: None,
            monitoring_gain: None,
            channel_mask: None,
        };
        while !items.is_empty() {
            let Some((header, remaining)) = items.split_first_chunk::<3>() else {
                return Err("truncated capability item header");
            };
            let [lo, hi, len] = *header;
            let id = u16::from_le_bytes([lo, hi]);
            let Some((value, rest)) = remaining.split_at_checked(usize::from(len)) else {
                return Err("truncated capability value");
            };
            items = rest;
            if node.capability_ids.contains(&id) {
                return Err("duplicate capability ID");
            }
            node.capability_ids.push(id);
            if node_index == 0 {
                match (id, value) {
                    (5, &[mask]) => node.channel_mask = Some(mask),
                    (6, _) => node.receive_gain = Some(gain_range(value)?),
                    (9, _) => node.monitoring_gain = Some(gain_range(value)?),
                    (5, _) => return Err("invalid channel mode capability"),
                    _ => {}
                }
            }
        }
        nodes.push(node);
    }
    Ok(Capabilities { nodes })
}

fn gain_range(bytes: &[u8]) -> Result<GainRange, &'static str> {
    let &[a, b, c, d, e, f, g, h, i, j, k, l] = bytes else {
        return Err("invalid gain capability length");
    };
    let min_db = i32::from_le_bytes([a, b, c, d]);
    let max_db = i32::from_le_bytes([e, f, g, h]);
    let step_db = i32::from_le_bytes([i, j, k, l]);
    if min_db > max_db || step_db <= 0 {
        return Err("invalid gain range");
    }
    Ok(GainRange {
        min_db,
        max_db,
        step_db,
    })
}

impl fmt::Display for Capabilities {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.nodes.is_empty() {
            return f.write_str("No capabilities reported");
        }
        for (i, node) in self.nodes.iter().enumerate() {
            if i != 0 {
                writeln!(f)?;
            }
            match node.node_index {
                0 => f.write_str("Receiver")?,
                n @ (1 | 2) => write!(f, "TX{n}")?,
                n => write!(f, "Node {n}")?,
            }
            write!(f, ": capability IDs {:?}", node.capability_ids)?;
            for (name, range) in [
                ("Receive gain", &node.receive_gain),
                ("Monitoring gain", &node.monitoring_gain),
            ] {
                if let Some(GainRange {
                    min_db,
                    max_db,
                    step_db,
                }) = range
                {
                    write!(
                        f,
                        "\n  {name}: {min_db:+} to {max_db:+} dB (step {step_db} dB)"
                    )?;
                }
            }
            if let Some(mask) = node.channel_mask {
                write!(f, "\n  Channel mode mask: {mask:#04x}")?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Assemble just enough of a synthetic frame for this parser; framing and
    // CRC validation are performed by the caller, not by `parse`.
    fn reply(blocks: &[u8]) -> Vec<u8> {
        let mut frame = vec![0x55, 0, 4, 0, 0x5a, 2, 0x35, 0x12, 0x80, 0x5b, 0x12];
        frame.extend_from_slice(&(blocks.len() as u16).to_le_bytes());
        frame.extend_from_slice(blocks);
        frame.extend_from_slice(&[0, 0]);
        frame[1] = frame.len() as u8;
        frame
    }

    #[test]
    fn parses_receiver_and_tx2_without_copying_unknown_values() {
        let mut blocks = vec![0, 0, 0, 0, 34, 0, 5, 0, 1, 7];
        for (id, step) in [(6u8, 6i32), (9, 1)] {
            blocks.extend_from_slice(&[id, 0, 12]);
            for part in [-12, 12, step] {
                blocks.extend_from_slice(&part.to_le_bytes());
            }
        }
        blocks.extend_from_slice(&[2, 0, 0, 0, 7, 0, 2, 0, 4, b't', b'e', b's', b't']);
        let caps = parse(&reply(&blocks)).unwrap();
        assert_eq!(caps.nodes.len(), 2);
        let rx = &caps.nodes[0];
        assert_eq!(rx.capability_ids, [5, 6, 9]);
        assert_eq!(rx.channel_mask, Some(7));
        assert_eq!(
            rx.receive_gain,
            Some(GainRange {
                min_db: -12,
                max_db: 12,
                step_db: 6
            })
        );
        assert_eq!(rx.monitoring_gain.as_ref().unwrap().step_db, 1);
        assert_eq!(caps.nodes[1].node_index, 2);
        assert_eq!(caps.nodes[1].capability_ids, [2]);
        assert!(caps.to_string().contains("TX2: capability IDs [2]"));
        assert!(!format!("{caps:?}").contains("test"));
    }

    #[test]
    fn rejects_wrong_sequence_and_truncated_interiors() {
        let mut wrong_sequence = reply(&[]);
        wrong_sequence[6] ^= 1;
        assert!(parse(&wrong_sequence).is_err());
        let mut wrong_length = reply(&[]);
        wrong_length[11] = 1;
        assert!(parse(&wrong_length).is_err());
        assert!(parse(&reply(&[0, 0, 0, 0, 4, 0, 5, 0, 1])).is_err());
        assert!(parse(&reply(&[0, 0, 0, 0, 4, 0, 5, 0, 2, 1])).is_err());
    }
}
