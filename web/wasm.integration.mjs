// Run after web/build.sh. Only the USB device is simulated, not the WASM API.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Session } from '../target/web/usb.js';
import { initSync, Mic, BleMic } from '../target/web/pkg/djictl_wasm.js';

initSync({ module: await readFile(new URL('../target/web/pkg/djictl_wasm_bg.wasm', import.meta.url)) });

function reply(command, payload, seq = 0, sender = 0x5a) {
  function crc(data, seed, polynomial) {
    for (const byte of data) {
      seed ^= byte;
      for (let i = 0; i < 8; i++) seed = (seed >> 1) ^ ((seed & 1) * polynomial);
    }
    return seed;
  }
  const header = [0x55, 13 + payload.length, 4];
  const frame = [...header, crc(header, 0x77, 0x8c), sender, 2, seq & 255, seq >> 8,
    command === 1 ? 0x80 : 0, 0x5b, command, ...payload];
  const sum = crc(frame, 0x3692, 0x8408);
  return new DataView(Uint8Array.from([...frame, sum & 255, sum >> 8]).buffer);
}

test('compiled BLE decoder joins fragmented TX status and excludes identifier bytes', () => {
  const mic = new BleMic();
  try {
    const packet = new Uint8Array(reply(3, [1, 0, 0, 0x90, 0x16, 0, 0x80, 2, 3, 17, 0, 4, 84, 69, 83, 84], 0, 0x3a).buffer);
    assert.equal(JSON.parse(mic.push(packet.slice(0, 9))), null);
    const status = JSON.parse(mic.push(packet.slice(9)));
    assert.deepEqual(status, { firmware: '02.03.17.00', battery_level: 5, charging: true,
      auto_off: true, led_on: false, noise_cancellation_via_button: true });
  } finally { mic.free(); }
});

function status(gain) {
  const rx = new Uint8Array(32);
  rx[2] = gain;
  const records = [6,0,0,0,0,14, ...Buffer.from('DJI Mic Mini 2'),
    1,0,0,0,0,4, 0,17,3,2, 3,0,0,0,0,32, ...rx];
  return reply(3, [3, records.length, 0, ...records]);
}

test('compiled WebUSB session waits for status after the matching ACK', async t => {
  let input, seq;
  const device = {
    vendorId: 0x2ca3, productId: 0x4011,
    configuration: { interfaces: [{ interfaceNumber: 6, alternate: {
      interfaceClass: 255, endpoints: ['in', 'out'].map(direction => ({ endpointNumber: 6, direction, type: 'bulk' })),
    } }] },
    async open() { this.opened = true; }, async close() { this.opened = false; input?.({ status: 'stall' }); },
    async claimInterface(n) { assert.equal(n, 6); },
    transferIn() { return new Promise(resolve => { input = resolve; }); },
    async transferOut(n, data) {
      assert.equal(n, 6);
      assert.deepEqual([...data.slice(16, 20)], [0x39, 0, 1, 6]);
      seq = data[6] | data[7] << 8;
      return { status: 'ok', bytesWritten: data.length };
    },
  };
  const usb = Object.assign(new EventTarget(), { requestDevice: async () => device });
  Object.defineProperty(navigator, 'usb', { value: usb, configurable: true });
  const session = new Session(() => new Mic(), () => {}, () => {});
  t.after(async () => { await session.disconnect(); delete navigator.usb; });
  async function feed(data) {
    input({ status: 'ok', data });
    await new Promise(resolve => setImmediate(resolve));
  }
  await session.connect();
  await feed(status(0));
  let done = false;
  const write = session.set('rx.gain', '6').then(() => { done = true; });
  assert.ok(Number.isInteger(seq));
  await feed(status(6));
  await feed(reply(1, [0], seq));
  assert.equal(done, false);
  await feed(status(6));
  await write;
  assert.equal(done, true);
});
