export type NoiseCancellation = 'off' | 'low' | 'high' | 'unknown';
export type VoiceTone = 'regular' | 'rich' | 'bright' | 'unknown';

export interface Receiver {
  model: string | null;
  firmware: string | null;
  monitoring_gain_db: number | null;
  channel_mode: number;
  noise_cancellation: NoiseCancellation;
  auto_off: boolean;
  safety_track: boolean | null;
  clipping_control: boolean | null;
  plug_free_external_speaker: boolean | null;
  attached_over_usb: boolean | null;
}

export interface Transmitter {
  slot: number;
  model: string | null;
  firmware: string | null;
  battery_level: number | null;
  charging: boolean | null;
  input_level: number | null;
  gain_db: number | null;
  muted: boolean | null;
  low_cut: boolean | null;
  auto_off: boolean | null;
  led_on: boolean | null;
  clipping_control: boolean | null;
  noise_cancellation: NoiseCancellation | null;
  noise_cancellation_via_button: boolean | null;
  auto_off_timer_active: boolean | null;
  loudness_balance: boolean | null;
  voice_tone: VoiceTone | null;
}

export interface Status {
  gain_db: number;
  stereo: boolean;
  tx_mask: number;
  receiver: Receiver;
  transmitters: Transmitter[];
}

// Direct BLE has no receiver, channel mapping, or USB slot number.
export type BleStatus = Pick<Transmitter,
  'firmware' | 'battery_level' | 'charging' | 'auto_off' | 'led_on' |
  'noise_cancellation_via_button'>;

export interface Mic {
  push(bytes: Uint8Array): string;
  prepare(key: string, value: string, seq: number): Uint8Array;
  cancel(): void;
  supported(key: string, value: string): boolean;
  free(): void;
}

export interface MicUpdate {
  status?: Status | null;
  ack?: 'ok' | 'rejected' | null;
  confirmed?: boolean | null;
  error?: string | null;
}
