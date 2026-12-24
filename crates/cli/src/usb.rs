use crate::Result;
use djictl_core::{Decoder, Status};
use nusb::{
    Endpoint, Interface, MaybeFuture,
    transfer::{Bulk, In},
};
use std::time::{Duration, Instant};
pub(crate) const READ_TIMEOUT: Duration = Duration::from_secs(5);
const VID: u16 = 0x2ca3;
const PID: u16 = 0x4011;

fn devices() -> Result<Vec<nusb::DeviceInfo>> {
    Ok(nusb::list_devices()
        .wait()
        .map_err(|_| "cannot enumerate USB devices")?
        .filter(|d| (d.vendor_id(), d.product_id()) == (VID, PID))
        .collect())
}

pub(crate) fn open() -> Result<(Interface, Endpoint<Bulk, In>)> {
    let devices = devices()?;
    let rx = match devices.as_slice() {
        [] => return Err("no supported Mobile RX found (USB 2ca3:4011)".into()),
        [rx] => rx,
        _ => return Err("connect only one supported Mobile RX at a time".into()),
    };
    let device = rx.open().wait().map_err(|_| "cannot open Mobile RX")?;
    let interface = device.claim_interface(6).wait().map_err(|_| {
        "cannot claim Mobile RX control interface 6; check permissions and close other DJI tools"
    })?;
    let input = interface
        .endpoint::<Bulk, In>(0x86)
        .map_err(|_| "Mobile RX control input 0x86 is not available")?;
    Ok((interface, input))
}

pub(crate) fn read(input: &mut Endpoint<Bulk, In>, deadline: Instant) -> Result<Option<Vec<u8>>> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Ok(None);
    }
    if input.pending() == 0 {
        let buffer = input.allocate(512);
        input.submit(buffer);
    }
    let Some(result) = input.wait_next_complete(remaining) else {
        return Ok(None);
    };
    result.status.map_err(|_| "USB control read failed")?;
    Ok(Some(result.buffer[..result.actual_len].to_vec()))
}

fn identities_complete(status: &Status) -> bool {
    status.receiver.model.is_some()
        && status.receiver.firmware.is_some()
        && (1..=2).all(|slot| {
            status.tx_mask & (1 << (slot - 1)) == 0
                || status
                    .transmitters
                    .iter()
                    .any(|tx| tx.slot == slot && tx.model.is_some() && tx.firmware.is_some())
        })
}

pub(crate) fn snapshot(input: &mut Endpoint<Bulk, In>, decoder: &mut Decoder) -> Result<Status> {
    let deadline = Instant::now() + READ_TIMEOUT;
    let mut latest = None;
    while let Some(bytes) = read(input, deadline)? {
        if let Some(status) = decoder.push(&bytes) {
            if identities_complete(&status) {
                return Ok(status);
            }
            latest = Some(status);
        }
    }
    // Some firmware may omit identities; return the valid runtime fields we have.
    latest.ok_or_else(|| "no valid Mobile RX status received".into())
}

pub(crate) fn current() -> Result<Status> {
    let (_interface, mut input) = open()?;
    snapshot(&mut input, &mut Decoder::default())
}
