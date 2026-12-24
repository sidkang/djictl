use crate::Result;
use crate::usb::{READ_TIMEOUT, open, read, snapshot};
use djictl_core::{
    Decoder, Status, frames,
    settings::{self, Change},
};
use nusb::{
    Endpoint,
    transfer::{Bulk, Out},
};
use std::{
    io::Write,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

pub fn run(requested: &[Change], dry_run: bool, out: &mut impl Write) -> Result<()> {
    let (interface, mut input) = open()?;
    let before = snapshot(&mut input, &mut Decoder::default())?;
    let mut output: Option<Endpoint<Bulk, Out>> = None;
    let mut seq = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos() as u16;
    execute(&before, requested, dry_run, out, |change| {
        if output.is_none() {
            output = Some(
                interface
                    .endpoint::<Bulk, Out>(0x06)
                    .map_err(|_| "USB control output unavailable; command not sent")?,
            );
        }
        seq = seq.wrapping_add(1);
        send(output.as_mut().unwrap(), change, seq)?;
        confirm(
            |deadline| read(&mut input, deadline),
            change,
            seq,
            before.tx_mask,
        )
    })
}

fn execute(
    before: &Status,
    requested: &[Change],
    dry_run: bool,
    out: &mut impl Write,
    mut apply: impl FnMut(&Change) -> Result<()>,
) -> Result<()> {
    let plan = settings::plan(before, requested)?;
    if plan.is_empty() {
        writeln!(out, "Already set")?;
        return Ok(());
    }
    for (i, change) in plan.iter().enumerate() {
        let key = change.key();
        let value = change.value();
        if dry_run {
            writeln!(out, "Would set {key} = {value}")?;
            continue;
        }
        if let Err(error) = apply(change) {
            return Err(format!(
                "{key}: {error} ({} of {} changes verified; no further commands sent)",
                i,
                plan.len()
            )
            .into());
        }
        writeln!(out, "{key} = {value}")?;
    }
    Ok(())
}

fn send(output: &mut Endpoint<Bulk, Out>, change: &Change, seq: u16) -> Result<()> {
    let packet = change.packet(seq);
    let len = packet.len();
    output.submit(packet.into());
    let result = output
        .wait_next_complete(READ_TIMEOUT)
        .ok_or("USB write timed out; setting was not confirmed")?;
    if result.status.is_err() || result.actual_len != len {
        return Err("USB write failed or was incomplete; setting was not confirmed".into());
    }
    Ok(())
}

fn confirm(
    mut next: impl FnMut(Instant) -> Result<Option<Vec<u8>>>,
    change: &Change,
    seq: u16,
    original_tx_mask: u8,
) -> Result<()> {
    let mut bytes = Vec::new();
    let mut decoder = Decoder::default();
    let mut acknowledged = false;
    let mut deadline = Instant::now() + READ_TIMEOUT;
    let desired = change.value();
    while let Some(chunk) = next(deadline).map_err(|e| format!("{e}; setting was not confirmed"))? {
        bytes.extend(chunk);
        for frame in frames(&mut bytes) {
            if !acknowledged {
                if let Some(result) = settings::ack(&frame, seq) {
                    result?;
                    acknowledged = true;
                    deadline = Instant::now() + READ_TIMEOUT;
                }
                continue;
            }
            // Start with an empty decoder after the matching ACK. An identity or
            // level frame cannot confirm a setting carried by a runtime record.
            if let Some(status) = decoder.push(&frame) {
                if change.key().starts_with("tx") && status.tx_mask != original_tx_mask {
                    return Err("transmitter connection changed; setting was not confirmed".into());
                }
                if settings::get(&status, change.key()).as_deref() == Ok(desired.as_str()) {
                    return Ok(());
                }
            }
        }
    }
    Err(if acknowledged {
        "device acknowledged the command, but its state did not confirm the change"
    } else {
        "no matching acknowledgment; setting was not confirmed"
    }
    .into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_noop_and_failed_preflight_do_not_send() {
        let before = Status {
            receiver: djictl_core::Receiver {
                model: Some("DJI Mic Mini 2".into()),
                firmware: Some("02.03.17.00".into()),
                ..Default::default()
            },
            ..Default::default()
        };
        let gain = Change::parse("rx.gain", "6").unwrap();
        let noop = Change::parse("rx.gain", "0").unwrap();
        let mut preview = Vec::new();
        execute(
            &before,
            std::slice::from_ref(&gain),
            true,
            &mut preview,
            |_| panic!("preview sent"),
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(preview).unwrap(),
            "Would set rx.gain = 6\n"
        );
        execute(&before, &[noop], false, &mut Vec::new(), |_| {
            panic!("no-op sent")
        })
        .unwrap();
        assert!(
            execute(
                &before,
                &[gain.clone(), gain],
                false,
                &mut Vec::new(),
                |_| panic!("invalid batch sent")
            )
            .is_err()
        );
    }

    #[test]
    fn a_failure_reports_verified_count_and_stops_the_batch() {
        let before = Status {
            receiver: djictl_core::Receiver {
                model: Some("DJI Mic Mini 2".into()),
                firmware: Some("02.03.17.00".into()),
                monitoring_gain_db: Some(0),
                safety_track: Some(false),
                ..Default::default()
            },
            ..Default::default()
        };
        let batch = [
            Change::parse("rx.gain", "6").unwrap(),
            Change::parse("rx.monitoring-gain", "-1").unwrap(),
            Change::parse("rx.safety-track", "on").unwrap(),
        ];
        let mut sent = Vec::new();
        let error = execute(&before, &batch, false, &mut Vec::new(), |change| {
            sent.push(change.key().to_owned());
            if sent.len() == 2 {
                return Err("device rejected command".into());
            }
            Ok(())
        })
        .unwrap_err();
        assert_eq!(sent, ["rx.gain", "rx.monitoring-gain"]);
        assert!(error.to_string().contains("1 of 3 changes verified"));
    }

    fn crc(data: &[u8], init: u16, poly: u16) -> u16 {
        data.iter().fold(init, |crc, &b| {
            (0..8).fold(crc ^ u16::from(b), |crc, _| (crc >> 1) ^ ((crc & 1) * poly))
        })
    }

    fn frame(seq: u16, flags: u8, command: u8, payload: &[u8]) -> Vec<u8> {
        let [lo, hi] = seq.to_le_bytes();
        let mut p = vec![
            0x55,
            (13 + payload.len()) as u8,
            4,
            0,
            0x5a,
            2,
            lo,
            hi,
            flags,
            0x5b,
            command,
        ];
        p[3] = crc(&p[..3], 0x77, 0x8c) as u8;
        p.extend(payload);
        p.extend_from_slice(&crc(&p, 0x3692, 0x8408).to_le_bytes());
        p
    }

    fn gain(db: i8) -> Vec<u8> {
        let mut p = vec![3, 38, 0, 3, 0, 0, 0, 0, 32];
        p.resize(41, 0);
        p[11] = db as u8;
        frame(0, 0, 3, &p)
    }

    fn feed(chunks: Vec<Vec<u8>>) -> Result<()> {
        let mut chunks = chunks.into_iter();
        confirm(
            |_| Ok(chunks.next()),
            &Change::parse("rx.gain", "6").unwrap(),
            123,
            0,
        )
    }

    #[test]
    fn requires_matching_ack_and_fresh_matching_state() {
        let ack = frame(123, 0x80, 1, &[0]);
        let wrong_ack = frame(122, 0x80, 1, &[0]);
        let first = gain(6);
        assert!(
            feed(vec![wrong_ack, first.clone()])
                .unwrap_err()
                .to_string()
                .contains("no matching")
        );
        assert!(
            feed(vec![first.clone(), ack.clone(), gain(0)])
                .unwrap_err()
                .to_string()
                .contains("did not confirm")
        );
        assert!(feed(vec![ack[..6].to_vec(), [ack[6..].to_vec(), first].concat()]).is_ok());
    }

    #[test]
    fn rejection_cannot_be_overridden_by_matching_status() {
        assert!(feed(vec![frame(123, 0x80, 1, &[0xff]), gain(6)]).is_err());
    }
}
