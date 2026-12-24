import type { Status, Transmitter } from './types.ts';

const sampleTx: Transmitter = {
  slot: 2,
  model: 'DJI Mic Mini 2',
  firmware: '02.03.17.00',
  battery_level: 2,
  charging: false,
  input_level: 63,
  gain_db: 0,
  muted: false,
  low_cut: true,
  auto_off: true,
  led_on: true,
  clipping_control: true,
  noise_cancellation: 'low',
  noise_cancellation_via_button: null,
  auto_off_timer_active: false,
  loudness_balance: false,
  voice_tone: 'regular',
};

export const sample: Status = {
  gain_db: 6,
  stereo: true,
  tx_mask: 2,
  receiver: {
    model: 'DJI Mic Mini 2',
    firmware: '02.03.17.00',
    monitoring_gain_db: -1,
    channel_mode: 2,
    noise_cancellation: 'low',
    auto_off: true,
    safety_track: false,
    clipping_control: true,
    plug_free_external_speaker: true,
    attached_over_usb: true,
  },
  transmitters: [sampleTx],
};

export function demoChange(s: Status, key: string, value: string) {
  const on = value === 'on';
  switch (key) {
    case 'rx.gain':
      s.gain_db = Number(value);
      break;
    case 'rx.monitoring-gain':
      s.receiver.monitoring_gain_db = Number(value);
      break;
    case 'rx.channel':
      s.stereo = value === 'stereo';
      s.receiver.channel_mode = s.stereo ? 2 : 0;
      break;
    case 'rx.safety-track':
      s.receiver.safety_track = on;
      break;
    case 'rx.clipping-control':
      s.receiver.clipping_control = on;
      break;
    case 'rx.auto-off':
      s.receiver.auto_off = on;
      break;
    case 'tx.low-cut':
      s.transmitters.forEach(t => {
        t.low_cut = on;
      });
      break;
    case 'tx.led':
      s.transmitters.forEach(t => {
        t.led_on = on;
      });
      break;
    case 'tx.auto-off':
      s.transmitters.forEach(t => {
        t.auto_off = on;
      });
      break;
    case 'tx1.voice-tone':
    case 'tx2.voice-tone': {
      const t = s.transmitters.find(item => item.slot === Number(key[2]));
      if (t && (value === 'regular' || value === 'rich' || value === 'bright')) {
        t.voice_tone = value;
      }
      break;
    }
  }
}
