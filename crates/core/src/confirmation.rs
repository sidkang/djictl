//! Shared write verification. Transport-specific timeouts stay in the caller.
use crate::{
    settings::{self, Change},
    status::StreamStatus,
};

pub enum Confirmation {
    Waiting,
    Acknowledged,
    Verified,
}

pub struct Pending {
    seq: u16,
    change: Change,
    tx_mask: Option<u8>,
    acknowledged: bool,
    observed: StreamStatus,
}

impl Pending {
    pub fn new(change: &Change, seq: u16, tx_mask: u8) -> Self {
        Self {
            seq,
            change: change.clone(),
            tx_mask: change.key().starts_with("tx").then_some(tx_mask),
            acknowledged: false,
            observed: StreamStatus::default(),
        }
    }

    pub fn acknowledged(&self) -> bool {
        self.acknowledged
    }

    /// Consume one frame from `frames`. Stop on error or Verified. A matching
    /// ACK resets the readback so a stale value cannot confirm the write.
    pub fn observe(&mut self, frame: &[u8]) -> Result<Confirmation, String> {
        if !self.acknowledged {
            if let Some(result) = settings::ack(frame, self.seq) {
                result?;
                self.acknowledged = true;
                self.observed = StreamStatus::default();
                return Ok(Confirmation::Acknowledged);
            }
            if self.tx_mask.is_none() {
                return Ok(Confirmation::Waiting);
            }
        }
        if frame.len() < 13 || !self.observed.apply(frame) {
            return Ok(Confirmation::Waiting);
        }
        let Some(status) = self.observed.snapshot() else {
            return Ok(Confirmation::Waiting);
        };
        if self.tx_mask.is_some_and(|mask| mask != status.tx_mask) {
            return Err("transmitter connection changed; setting was not confirmed".into());
        }
        if self.acknowledged && settings::get(&status, self.change.key()) == Ok(self.change.value())
        {
            return Ok(Confirmation::Verified);
        }
        Ok(Confirmation::Waiting)
    }
}
