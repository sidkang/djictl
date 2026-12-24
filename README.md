# djictl

Configure a DJI Mic Series Mobile Receiver (`2ca3:4011`) over USB from Chrome/Edge or the command line without DJI Mimo.

**[Open the web app](https://djictl.sidkang.com/)** · [CLI guide](docs/usage.md#cli)

![djictl WebUSB panel in demo mode showing receiver gain, channel controls, and TX2 battery and input levels](docs/web-panel.png)

## Features

- **WebUSB panel:** adjust settings, watch live input levels, and compare two 5-second audio clips in memory.
- **Web Bluetooth (experimental):** read status directly from a Mini or Mini 2 transmitter. [Pairing and limitations](docs/usage.md#bluetooth).
- **CLI:** inspect status (text or JSON), change settings, and preview writes with `--dry-run`.
- **Profiles:** save named TOML presets and share them between the CLI and browser.

## Quick start

Connect one Mobile Receiver and run with Rust stable:

```sh
cargo run --release -p djictl -- status
cargo run --release -p djictl -- set rx.gain 6 --dry-run
```

[Build the web panel locally](docs/usage.md#webusb-panel) · [Project spec](SPEC.md)

## Hardware limits

Tested on macOS with a Mobile Receiver and Mic Mini 2 transmitter on firmware `02.03.17.00`. Writes are experimental: only `rx.gain` and `tx.led` have been verified on hardware, via the CLI (not WebUSB). Noise cancellation is read-only and controlled by the physical switch.

## TODO

- [ ] Verify USB setup on Windows and Linux.
- [ ] Test more receiver and transmitter combinations.
- [ ] Measure peak and RMS levels in dBFS during listening tests.

Independent project, not affiliated with DJI. Licensed under [Apache-2.0](LICENSE).
