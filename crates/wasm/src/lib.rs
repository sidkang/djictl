//! Browser bindings for the shared protocol. JavaScript owns the USB session and timeouts.
use djictl_core::{
    Decoder, Status, frames,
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

struct Pending {
    seq: u16,
    key: String,
    value: String,
    tx_mask: Option<u8>,
    // Ignore all pre-ACK status for confirmation, but continue displaying it.
    confirmation: Option<Decoder>,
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
        let [change] = plan.as_slice() else {
            return if plan.is_empty() {
                Ok(Vec::new())
            } else {
                Err("expected one setting change".into())
            };
        };
        let packet = change.packet(seq);
        self.pending = Some(Pending {
            seq,
            key: change.key().into(),
            value: change.value(),
            tx_mask: change.key().starts_with("tx").then_some(tx_mask),
            confirmation: None,
        });
        Ok(packet)
    }

    fn ingest(&mut self, bytes: &[u8]) -> Update {
        self.bytes.extend_from_slice(bytes);
        let mut update = Update::default();
        for frame in frames(&mut self.bytes) {
            let live = self.decoder.push(&frame);
            if let Some(pending) = self.pending.as_mut() {
                if pending
                    .tx_mask
                    .is_some_and(|mask| live.as_ref().is_some_and(|status| status.tx_mask != mask))
                {
                    update.confirmed = Some(false);
                    update.error =
                        Some("transmitter connection changed; setting was not confirmed".into());
                    self.pending = None;
                } else if let Some(confirmation) = pending.confirmation.as_mut() {
                    if confirmation.push(&frame).is_some_and(|status| {
                        settings::get(&status, &pending.key).as_deref()
                            == Ok(pending.value.as_str())
                    }) {
                        update.confirmed = Some(true);
                        self.pending = None;
                    }
                } else if let Some(ack) = settings::ack(&frame, pending.seq) {
                    match ack {
                        Ok(()) => {
                            update.ack = Some("ok");
                            pending.confirmation = Some(Decoder::default());
                        }
                        Err(error) => {
                            update.ack = Some("rejected");
                            update.confirmed = Some(false);
                            update.error = Some(error);
                            self.pending = None;
                        }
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

#[cfg(test)]
mod tests;
