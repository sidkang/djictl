import { t } from './i18n.ts';
import type { Status } from './types.js';

const sw = (v?: boolean | null) => (v == null ? '' : v ? 'on' : 'off');
const val = (v?: number | null) => (v == null ? '' : String(v));
export const signed = (v: number) => (v > 0 ? `+${v}` : String(v));

const switches = [['on', t('开启', 'On')], ['off', t('关闭', 'Off')]] as const;
const channels = [['mono', t('单声道', 'Mono')], ['stereo', t('立体声', 'Stereo')]] as const;
const tones = [['regular', t('原声', 'Natural')], ['rich', t('浑厚', 'Rich')], ['bright', t('明亮', 'Bright')]] as const;

const range = (step: number) =>
  Array.from({ length: 24 / step + 1 }, (_, i) => {
    const db = -12 + i * step;
    return [String(db), `${signed(db)} dB`] as const;
  });

type SharedTxField = 'low_cut' | 'led_on' | 'auto_off';

function shared(s: Status, field: SharedTxField): string {
  if (s.transmitters.length === 0) return '';
  const first = s.transmitters[0]?.[field];
  return s.transmitters.every(tx => tx[field] === first) ? sw(first) : '';
}

export function txDivergent(s: Status, field: SharedTxField): boolean {
  if (s.transmitters.length < 2) return false;
  const values = s.transmitters.map(tx => tx[field]);
  return values.every(v => v != null) && values.some(v => v !== values[0]);
}

type Choice = readonly [string, string];
type ControlKind = 'switch' | 'segmented' | 'range';

export interface Setting {
  key: string;
  label: string;
  description?: string;
  kind: ControlKind;
  sharedField?: SharedTxField;
  choices: readonly Choice[];
  get(s: Status): string;
}

export const rx: Setting[] = [
  { key: 'rx.gain', label: t('接收增益', 'Receiver gain'), kind: 'range', choices: range(6), get: s => val(s.gain_db) },
  { key: 'rx.monitoring-gain', label: t('监听增益', 'Monitoring gain'), kind: 'range', choices: range(1), get: s => val(s.receiver.monitoring_gain_db) },
  {
    key: 'rx.channel',
    label: t('声道', 'Channel'),
    kind: 'segmented',
    choices: channels,
    get: s => (s.receiver.channel_mode === 2 ? 'stereo' : s.receiver.channel_mode === 0 ? 'mono' : ''),
  },
  { key: 'rx.safety-track', label: t('安全音轨', 'Safety track'), kind: 'switch', choices: switches, get: s => sw(s.receiver.safety_track) },
  { key: 'rx.clipping-control', label: t('大音量防失真', 'Clipping protection'), kind: 'switch', choices: switches, get: s => sw(s.receiver.clipping_control) },
  { key: 'rx.auto-off', label: t('自动关机', 'Auto power-off'), kind: 'switch', choices: switches, get: s => sw(s.receiver.auto_off) },
];

export const tx: Setting[] = [
  {
    key: 'tx.low-cut',
    label: t('过滤低频噪声', 'Low-cut filter'),
    kind: 'switch',
    sharedField: 'low_cut',
    choices: switches,
    get: s => shared(s, 'low_cut'),
  },
  {
    key: 'tx.led',
    label: t('指示灯', 'Indicator light'),
    kind: 'switch',
    sharedField: 'led_on',
    choices: switches,
    get: s => shared(s, 'led_on'),
  },
  {
    key: 'tx.auto-off',
    label: t('自动关机', 'Auto power-off'),
    kind: 'switch',
    sharedField: 'auto_off',
    choices: switches,
    get: s => shared(s, 'auto_off'),
  },
];

export const forSlot = (slot: number): Setting => ({
  key: `tx${slot}.voice-tone`,
  label: t('音色', 'Voice tone'),
  kind: 'segmented',
  choices: tones,
  get: s => s.transmitters.find(t => t.slot === slot)?.voice_tone ?? '',
});

export function validValue(setting: Setting, raw: string): string {
  return setting.choices.some(([key]) => key === raw) ? raw : '';
}

export function settingFullName(setting: Setting): string {
  const target = setting.key.startsWith('tx.')
    ? t('所有发射器', 'All transmitters')
    : setting.key.startsWith('rx.')
      ? t('接收器', 'Receiver')
      : setting.key.slice(0, 3).toUpperCase();
  return `${target} · ${setting.label}`;
}
