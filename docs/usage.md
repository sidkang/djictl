# Using djictl

## CLI

Connect one Mobile RX (`2ca3:4011`) and build with Rust stable:

```sh
cargo build --release -p djictl
```

The binary is `target/release/djictl`. Common commands:

```sh
djictl                         # status
djictl status --json
djictl get rx.gain
djictl get tx2.battery         # raw grade; 1 is highest
djictl set rx.channel mono --dry-run
djictl profile save meeting    # snapshot current shared settings locally
djictl profile                 # list saved names (no USB required)
djictl profile apply meeting --dry-run
```

### Keys

- `rx`: `gain` (`-12` to `+12` dB in `6` dB steps), `monitoring-gain` (`-12` to `+12` dB in `1` dB steps), `channel` (`mono`/`stereo`), `safety-track`, `clipping-control`, `auto-off`.
- `tx`: `low-cut`, `led`, `auto-off` broadcast to all transmitters.
- `tx1.voice-tone` and `tx2.voice-tone` (`regular`/`rich`/`bright`) are individual `set` targets on supported devices.
- Noise cancellation is controlled by the physical receiver switch and is read-only.

### Profiles

All profiles live in `~/.config/djictl/profiles.toml` (respecting `XDG_CONFIG_HOME`). `profile save` adds a new name without overwriting existing entries. Sections use `[<name>.rx]` and `[<name>.tx]` with integer gains, a string channel, and TOML booleans; omitted keys are left unchanged. Profiles cover receiver and shared transmitter settings, not per-slot voice tone. See the [profile example](../SPEC.md#profiles).

### Write safety

**Hardware writes are experimental.** Removing `--dry-run` from `set` or `profile apply` writes directly to the device. On a Mobile RX with a Mic Mini 2 transmitter (both firmware `02.03.17.00`), `rx.gain` (+12 → +6 → +12 dB) and `tx.led` (on → off → on) passed ACK and independent readback checks. Other writes have not been tested on hardware here.

Each change requires a matching ACK and a fresh status read. If a step fails or times out, the batch stops without rolling back earlier changes. Run `status` before retrying.

## WebUSB panel

### Build and run locally

Requires Rust stable, Node 22.18+, and npm. `web/build.sh` compiles the WASM module, uses TypeScript 5.9.3 via `npm exec`, and needs `wasm-bindgen-cli` matching the pinned crate version (`0.2.130`):

```sh
rustup target add wasm32-unknown-unknown
cargo install --locked wasm-bindgen-cli --version 0.2.130
sh web/build.sh
node --experimental-strip-types --test web/*.test.ts web/*.test.mjs web/wasm.integration.mjs
npx --yes http-server@14.1.1 target/web -a 127.0.0.1 -p 8080 -c-1
```

Open `http://127.0.0.1:8080` in desktop Chrome or Edge. Demo mode runs on synthetic data only. For hardware, close any other control tools first, connect, and select the Mobile RX.

- Switches and segmented buttons send immediately.
- Sliders preview locally while dragging and send on release.
- Writes still require a hardware ACK and fresh status. If a write times out, check current state before retrying.
- CLI hardware test results above do not establish WebUSB compatibility.

### Bluetooth

Experimental, browser only. Use a browser with Web Bluetooth on HTTPS or localhost. Disconnect the USB session first. Put one DJI Mic Mini or Mini 2 **transmitter** in Bluetooth pairing mode and choose Bluetooth on the landing page. Pairing may interrupt an existing wireless link; do not switch during a take.

The page subscribes to GATT service FFF0, characteristic FFF4. It reads legacy V02 status notifications (battery grade, charging flag, LED, auto-off, noise button setting and firmware). The button setting is not a measurement of active noise reduction. No settings or time sync commands are sent, and no device name suffix or serial is shown. There is no Bluetooth audio capture, automatic reconnect, profile application or Mini 2S support. The decoder has synthetic tests, not hardware verification. If the transmitter disconnects in its case, charging status is unavailable.

Protocol references: [dji-mic-mo](https://github.com/usokawa/dji-mic-mo) and [DJIMicTray](https://github.com/qqqqqf-q/DJIMicTray).

### Hosting and USB setup

Deploy the contents of `target/web/` over HTTPS with `.wasm` served as `application/wasm`. No backend, telemetry, or native CLI is needed.

- Cloudflare applies [`_headers`](../web/_headers) automatically. On other hosts configure equivalent security and cache headers.
- USB control uses only vendor interface 6 and never resets the USB device.
- On Windows, bind WinUSB to interface 6 only. On Linux, you may need device permissions (udev). Do not replace audio or HID drivers.
- After you grant permission once, the page can auto-reconnect a single authorized receiver on load or hotplug without writing settings. Disconnecting manually pauses auto-connect for that page session.
- For offline use, let the service worker finish caching first. Serve `sw.js` with revalidation and `manifest.webmanifest` as `application/manifest+json`. Close all open tabs of the app to activate a downloaded update.

### Privacy and browser state

- Profiles and language choice are stored locally for this browser origin. Export `profiles.toml` before moving to another domain. Importing a profile does not apply settings. If a profile needs `mono` before enabling `safety-track`, switch the channel first.
- Optional A/B listening requests microphone permission only when you start recording. To read device labels, the browser may briefly open the default input without recording it. Five-second clips capture only from the identified `Wireless Mic Rx` input and stay in page memory until disconnect or page exit, with no uploads.
- The compatibility report copies JSON to your clipboard containing only `2ca3:4011`, sanitized model/firmware fields, transmitter slots, and planner checks for `rx.gain` and `tx.led`. It never sends test writes or includes serial numbers, raw device strings, current settings, or meter readings.
