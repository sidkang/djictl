# djictl

Independent DJI Mic configuration. Optional, user-initiated web A/B monitoring uses short in-memory clips only; no recording library. Apache-2.0. Delivery order: Rust core → CLI → static WebUSB client. No mandatory daemon or network service.

Bluetooth: the browser may subscribe to a user-selected Mini/Mini 2 transmitter. Decode legacy V02 status separately from USB RX frames. No automatic connection, configuration writes, or synthetic slot assignments.

Start with USB 2ca3:4011, interface 6 only. Never seize the device. Keep framing, status parsing, capabilities and command validation platform independent. Distinguish receiver, broadcast and individual transmitter settings. Discover slots from status, never assume TX1. Redact serial numbers and addresses. Treat physical noise cancellation as read-only.

## CLI

Default to status; support `status --json`. Keep capabilities internal. Use `get KEY`, `set KEY VALUE [--dry-run]`, `profile apply NAME [--dry-run]`. Validate before writing, check acknowledgements and read back state. Distinguish rejection, timeout and partial changes.

## Profiles

`profile` lists names. `profile save NAME` adds a named snapshot to one shared `$XDG_CONFIG_HOME/djictl/profiles.toml` (default `~/.config/djictl/profiles.toml`). No path arguments, automatic saves or automatic application. Hardware is authoritative. Only persist settings, not identities or telemetry. Example:

```toml
[meeting.rx]
gain = 0
channel = "mono"

[meeting.tx]
low-cut = true

[interview.rx]
channel = "stereo"
```

WebUSB: share Rust protocol via WASM, request new permissions only on user action, reconnect only a single previously authorized receiver without writing settings, no telemetry or remote device data. Serve over HTTPS. Native and web clients must surface interface contention without resetting USB.
