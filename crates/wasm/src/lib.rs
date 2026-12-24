//! Browser bindings for the shared protocol. JavaScript owns transport sessions and timeouts.
use djictl_core::{
    Confirmation, Decoder, Pending, Status, frames,
    settings::{self, Change},
};
use serde::Serialize;
use wasm_bindgen::prelude::*;

#[derive(Default, Serialize)]
struct Update {
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<Status>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ack: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    confirmed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Default)]
#[wasm_bindgen]
pub struct Mic {
    bytes: Vec<u8>,
    decoder: Decoder,
    latest: Option<Status>,
    pending: Option<Pending>,
}

#[wasm_bindgen]
impl Mic {
    /// Construct a fresh protocol session. Use a new instance on reconnect.
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Consume USB bytes in wire order. A batch can contain both ACK and confirmation.
    pub fn push(&mut self, bytes: &[u8]) -> String {
        serde_json::to_string(&self.ingest(bytes))
            .unwrap_or_else(|_| r#"{"error":"could not serialize device state"}"#.into())
    }

    /// Plan one change. Throws on invalid input or an in-flight write. Empty means no-op.
    pub fn prepare(&mut self, key: &str, value: &str, seq: f64) -> Result<Vec<u8>, JsError> {
        self.prepare_change(key, value, seq)
            .map_err(|message| JsError::new(&message))
    }

    /// Abandon confirmation tracking; cannot undo a command already sent to USB.
    pub fn cancel(&mut self) {
        self.pending = None;
    }

    /// Whether the core would accept the requested value on the latest snapshot.
    pub fn supported(&self, key: &str, value: &str) -> bool {
        self.plan(key, value).is_ok()
    }
}

impl Mic {
    fn plan(&self, key: &str, value: &str) -> Result<(Vec<Change>, u8), String> {
        let status = self.latest.as_ref().ok_or("waiting for device status")?;
        let change = Change::parse(key, value)?;
        Ok((settings::plan(status, &[change])?, status.tx_mask))
    }

    fn prepare_change(&mut self, key: &str, value: &str, seq: f64) -> Result<Vec<u8>, String> {
        if self.pending.is_some() {
            return Err("another setting is awaiting confirmation".into());
        }
        if !(0.0..=f64::from(u16::MAX)).contains(&seq) || seq.fract() != 0.0 {
            return Err("sequence must be a 16-bit unsigned integer".into());
        }
        let seq = seq as u16;
        let (plan, tx_mask) = self.plan(key, value)?;
        let Some(change) = plan.first() else {
            return Ok(Vec::new());
        };
        let packet = change.packet(seq);
        self.pending = Some(Pending::new(change, seq, tx_mask));
        Ok(packet)
    }

    fn ingest(&mut self, bytes: &[u8]) -> Update {
        self.bytes.extend_from_slice(bytes);
        let mut update = Update::default();
        for frame in frames(&mut self.bytes) {
            let live = self.decoder.push(&frame);
            if let Some(pending) = self.pending.as_mut() {
                match pending.observe(&frame) {
                    Ok(Confirmation::Waiting) => {}
                    Ok(Confirmation::Acknowledged) => update.ack = Some("ok"),
                    Ok(Confirmation::Verified) => {
                        update.confirmed = Some(true);
                        self.pending = None;
                    }
                    Err(error) => {
                        if !pending.acknowledged() && frame[9..11] == [0x5b, 1] {
                            update.ack = Some("rejected");
                        }
                        update.confirmed = Some(false);
                        update.error = Some(error);
                        self.pending = None;
                    }
                }
            }
            if live.is_some() {
                update.status = live;
            }
        }
        if let Some(status) = &update.status {
            self.latest = Some(status.clone());
        }
        update
    }
}

/// One passive legacy transmitter session. Create a new instance on reconnect.
#[derive(Default)]
#[wasm_bindgen]
pub struct BleMic {
    decoder: djictl_core::ble::Decoder,
}

#[wasm_bindgen]
impl BleMic {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Return a JSON snapshot, or the string `null` if no status was decoded.
    pub fn push(&mut self, bytes: &[u8]) -> String {
        serde_json::to_string(&self.decoder.push(bytes)).unwrap_or_else(|_| "null".into())
    }
}

#[cfg(test)]
mod tests;
