import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatProfiles, parseProfiles, planProfile, readSettings } from './profile-data.ts';
import type { Status, Transmitter } from './types.js';

test('rejects the reserved CLI flag as a profile name', () => {
  assert.throws(() => parseProfiles('[--dry-run.rx]\ngain = 0'));
});

const status: Status = {
  gain_db: 0,
  stereo: false,
  tx_mask: 0,
  receiver: {
    model: 'Receiver', firmware: '1.2.3', monitoring_gain_db: null,
    channel_mode: 0, noise_cancellation: 'off', auto_off: true,
    safety_track: true, clipping_control: null, plug_free_external_speaker: null,
    attached_over_usb: true,
  },
  transmitters: [],
};
const tx2: Transmitter = {
  slot: 2, model: 'Transmitter', firmware: '1.2.3', battery_level: 1,
  charging: false, input_level: 10, gain_db: null, muted: false,
  low_cut: true, auto_off: false, led_on: true, clipping_control: null,
  noise_cancellation: 'off', noise_cancellation_via_button: null,
  auto_off_timer_active: null, loudness_balance: null, voice_tone: 'regular',
};

test('CLI TOML subset round-trips typed values and quoted Unicode names', () => {
  const profiles = parseProfiles('# saved\r\n[meeting.rx]\r\ngain = +6 # dB\nchannel = "stereo"\n["访谈".tx]\nlow-cut = true\n');
  assert.equal(profiles.get('meeting')?.['rx.gain'], '6');
  assert.equal(profiles.get('访谈')?.['tx.low-cut'], 'on');
  assert.deepEqual(parseProfiles(formatProfiles(profiles)), profiles);
});

test('unsupported TOML, duplicate records and settings not writable by CLI are rejected', () => {
  for (const invalid of [
    '[meeting.rx]\nreset = true', '[meeting.rx]\ngain = 5', '[meeting.rx]\ngain = "6"',
    '[meeting.tx]\nled = "off"', '[meeting.rx]\nchannel = "surround"', '[meeting.rx]',
    '[meeting.rx]\ngain = 0\ngain = 6', '[meeting.rx]\ngain = 0\n[meeting.rx]\nchannel="mono"',
    '[meeting.tx2]\nvoice-tone="bright"',
  ]) assert.throws(() => parseProfiles(invalid), undefined, invalid);
  assert.equal(parseProfiles('[__proto__.rx]\ngain = 0').size, 1);
});

test('snapshots omit identities, telemetry and ambiguous transmitter settings', () => {
  const one = { ...status, tx_mask: 2, transmitters: [tx2] };
  assert.deepEqual(readSettings(one), {
    'rx.gain': '0', 'rx.channel': 'mono', 'rx.auto-off': 'on', 'rx.safety-track': 'on',
    'tx.low-cut': 'on', 'tx.led': 'on', 'tx.auto-off': 'off',
  });
  const two = { ...one, tx_mask: 3, transmitters: [{ ...tx2, slot: 1, low_cut: false }, tx2] };
  assert.equal(readSettings(two)['tx.low-cut'], undefined);
  assert.equal(readSettings(two)['tx.led'], 'on');
  assert.equal(readSettings({ ...one, tx_mask: 3 })['tx.led'], undefined);
});

test('preflight skips no-ops and orders prerequisites before dependent settings', () => {
  const seen: string[] = [];
  const result = planProfile(status, { 'rx.channel': 'stereo', 'rx.gain': '0', 'rx.safety-track': 'off' }, (key) => {
    seen.push(key);
    return true;
  });
  assert.deepEqual(seen, ['rx.channel', 'rx.safety-track']);
  assert.deepEqual(Object.keys(result), ['rx.safety-track', 'rx.channel']);
});

test('preflight fails closed for conflicts, unknown values, and unsupported requested changes', () => {
  assert.throws(() => planProfile(status, { 'rx.channel': 'stereo' }, () => true));
  assert.throws(() => planProfile(status, { 'rx.gain': '6', 'tx.led': 'off' }, () => true));
  assert.throws(() => planProfile(status, { 'rx.gain': '6', 'rx.auto-off': 'off' }, (key) => key === 'rx.gain'));
});
