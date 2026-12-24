use super::*;

fn crc(bytes: &[u8], seed: u16, poly: u16) -> u16 {
    bytes.iter().fold(seed, |crc, &byte| {
        (0..8).fold(crc ^ u16::from(byte), |n, _| (n >> 1) ^ ((n & 1) * poly))
    })
}

fn frame(seq: u16, flags: u8, command: u8, payload: &[u8]) -> Vec<u8> {
    let [len0, len1] = (0x400 | (13 + payload.len()) as u16).to_le_bytes();
    let [lo, hi] = seq.to_le_bytes();
    let mut packet = vec![0x55, len0, len1, 0, 0x5a, 2, lo, hi, flags, 0x5b, command];
    packet[3] = crc(&packet[..3], 0x77, 0x8c) as u8;
    packet.extend_from_slice(payload);
    packet.extend_from_slice(&crc(&packet, 0x3692, 0x8408).to_le_bytes());
    packet
}

fn record(kind: u8, slot: u8, data: &[u8]) -> Vec<u8> {
    let mut record = vec![kind, slot, 0, 0, 0, data.len() as u8];
    record.extend_from_slice(data);
    record
}

fn push(records: &[Vec<u8>]) -> Vec<u8> {
    let data = records.concat();
    let mut payload = vec![3];
    payload.extend_from_slice(&(data.len() as u16).to_le_bytes());
    payload.extend_from_slice(&data);
    frame(0, 0, 3, &payload)
}

fn runtime(gain: i8, tx_mask: u8, led_on: bool) -> Vec<u8> {
    let mut rx = [0u8; 32];
    rx[2] = gain as u8;
    rx[24] = tx_mask;
    push(&[
        record(3, 0, &rx),
        record(2, 2, &[if led_on { 0 } else { 2 }, 4, 0, 0]),
    ])
}

fn ready() -> Mic {
    let mut mic = Mic::new();
    mic.ingest(&push(&[
        record(6, 0, b"DJI Mic Mini 2"),
        record(1, 0, &[0, 17, 3, 2]),
        record(6, 2, b"DJI Mic Mini 2"),
        record(1, 2, &[0, 17, 3, 2]),
    ]));
    mic.ingest(&runtime(0, 2, true));
    mic
}

#[test]
fn prepare_validates_without_turning_failed_or_noop_plans_into_writes() {
    assert!(!Mic::new().supported("rx.gain", "6"));
    let mut mic = ready();
    assert!(!mic.supported("rx.noise-cancellation", "off"));
    assert!(!mic.supported("rx.gain", "7"));
    assert!(mic.supported("rx.gain", "0"));
    assert!(mic.prepare_change("rx.gain", "0", 1.0).unwrap().is_empty());
    for bad in [f64::NAN, f64::INFINITY, -1.0, 1.5, 65536.0] {
        assert!(mic.prepare_change("rx.gain", "6", bad).is_err());
    }
    let packet = mic.prepare_change("rx.gain", "6", 123.0).unwrap();
    assert_eq!(packet, Change::parse("rx.gain", "6").unwrap().packet(123));
    assert!(mic.prepare_change("rx.gain", "12", 124.0).is_err());
    mic.cancel();
    let late = mic.ingest(&[frame(123, 0x80, 1, &[0]), runtime(6, 2, true)].concat());
    assert_eq!((late.ack, late.confirmed), (None, None));
    assert!(mic.prepare_change("rx.gain", "12", 124.0).is_ok());
    assert_eq!(mic.ingest(&frame(123, 0x80, 1, &[0])).ack, None);
    assert_eq!(mic.ingest(&runtime(12, 2, true)).confirmed, None);
    let verified = mic.ingest(&[frame(124, 0x80, 1, &[0]), runtime(12, 2, true)].concat());
    assert_eq!(verified.confirmed, Some(true));
}

#[test]
fn matching_fragmented_ack_and_fresh_runtime_confirm_in_wire_order() {
    let mut mic = ready();
    mic.prepare_change("rx.gain", "6", 123.0).unwrap();
    assert_eq!(mic.ingest(&runtime(6, 2, true)).confirmed, None);
    assert_eq!(mic.ingest(&frame(122, 0x80, 1, &[0])).ack, None);
    let mut corrupt = frame(123, 0x80, 1, &[0]);
    corrupt[11] ^= 1;
    assert_eq!(mic.ingest(&corrupt).ack, None);
    let ack = frame(123, 0x80, 1, &[0]);
    assert_eq!(mic.ingest(&ack[..6]).ack, None);
    let update = mic.ingest(&[&ack[6..], &push(&[record(5, 2, &[9])])].concat());
    assert_eq!(update.ack, Some("ok"));
    assert_eq!(update.confirmed, None);
    assert_eq!(mic.ingest(&runtime(0, 2, true)).confirmed, None);
    assert_eq!(mic.ingest(&runtime(6, 2, true)).confirmed, Some(true));
    assert_eq!(mic.ingest(&runtime(6, 2, true)).confirmed, None);
}

#[test]
fn json_reports_ack_and_confirmed_with_full_status() {
    let mut mic = ready();
    mic.prepare_change("tx.led", "off", 3.0).unwrap();
    let json = mic.push(&[frame(3, 0x80, 1, &[0]), runtime(0, 2, false)].concat());
    let data: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(data["ack"], "ok");
    assert_eq!(data["confirmed"], true);
    assert_eq!(data["status"]["receiver"]["firmware"], "02.03.17.00");
    assert_eq!(data["status"]["transmitters"][0]["slot"], 2);
    assert_eq!(data["status"]["transmitters"][0]["led_on"], false);
    assert_eq!(mic.push(&[]), "{}");
}

#[test]
fn topology_change_before_ack_cannot_be_hidden_by_reconnection() {
    let mut mic = ready();
    mic.prepare_change("tx.led", "off", 7.0).unwrap();
    let lost = mic.ingest(&runtime(0, 0, false));
    assert_eq!(lost.ack, None);
    assert_eq!(lost.confirmed, Some(false));
    let late = mic.ingest(&[frame(7, 0x80, 1, &[0]), runtime(0, 2, false)].concat());
    assert_eq!((late.ack, late.confirmed), (None, None));
}

#[test]
fn rejection_and_topology_change_are_terminal() {
    let mut mic = ready();
    mic.prepare_change("tx.led", "off", 1.0).unwrap();
    let rejected = mic.ingest(&[frame(1, 0x80, 1, &[0xff]), runtime(0, 2, true)].concat());
    assert_eq!(rejected.ack, Some("rejected"));
    assert_eq!(rejected.confirmed, Some(false));
    assert!(rejected.error.is_some());

    mic.prepare_change("tx.led", "off", 2.0).unwrap();
    let update = mic.ingest(&[frame(2, 0x80, 1, &[0]), runtime(0, 3, false)].concat());
    assert_eq!(update.ack, Some("ok"));
    assert_eq!(update.confirmed, Some(false));
    assert!(update.error.unwrap().contains("connection changed"));
    assert_eq!(mic.ingest(&runtime(0, 2, false)).confirmed, None);
}
