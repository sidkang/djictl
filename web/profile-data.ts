import { t } from './i18n.ts';
import type { Status } from './types.js';
import type { ToolContext } from './tools.js';

type Changes = Record<string, string>;
export type Profiles = Map<string, Changes>;
export const validName = /^(?!--dry-run$)[\p{L}\p{N}_-]+$/u;
const boolKeys = new Set([
  'rx.auto-off', 'rx.safety-track', 'rx.clipping-control',
  'tx.auto-off', 'tx.low-cut', 'tx.led',
]);
const gainKeys = new Set(['rx.gain', 'rx.monitoring-gain']);

export function parseProfiles(text: string): Profiles {
  const profiles: Profiles = new Map();
  const sections = new Set<string>();
  let section: { name: string; scope: string } | undefined;
  for (const [i, raw] of text.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    // The supported subset never permits '#' in a name or value.
    const line = raw.split('#', 1)[0].trim();
    if (!line) continue;
    const bad = () => new Error(t(`TOML 第 ${i + 1} 行：不支持的格式或设置。`, `TOML line ${i + 1}: unsupported syntax or setting.`));
    const header = /^\[\s*([\w-]+|"[^"\\]+"|'[^']+')\s*\.\s*(rx|tx)\s*\]$/.exec(line);
    if (header) {
      const name = /^['"]/.test(header[1]) ? header[1].slice(1, -1) : header[1];
      const scope = header[2];
      const id = `${name}.${scope}`;
      if (!validName.test(name) || sections.has(id)) throw bad();
      sections.add(id);
      if (!profiles.has(name)) profiles.set(name, Object.create(null) as Changes);
      section = { name, scope };
      continue;
    }
    const property = /^([a-z-]+)\s*=\s*(\S.*)$/.exec(line);
    if (!section || !property) throw bad();
    const key = `${section.scope}.${property[1]}`;
    const profile = profiles.get(section.name)!;
    const token = property[2];
    let value: string;
    if (gainKeys.has(key)) {
      const db = Number(token);
      if (!/^[+-]?(?:0|[1-9]\d*)$/.test(token) || Math.abs(db) > 12 || (key === 'rx.gain' && db % 6 !== 0)) throw bad();
      value = String(db);
    } else if (key === 'rx.channel' && /^("(mono|stereo)"|'(mono|stereo)')$/.test(token)) {
      value = token.slice(1, -1);
    } else if (boolKeys.has(key) && (token === 'true' || token === 'false')) {
      value = token === 'true' ? 'on' : 'off';
    } else {
      throw bad();
    }
    if (Object.hasOwn(profile, key)) throw bad();
    profile[key] = value;
  }
  for (const name of sections) {
    const dot = name.lastIndexOf('.');
    if (!Object.keys(profiles.get(name.slice(0, dot))!).some(key => key.startsWith(name.slice(dot + 1) + '.'))) {
      throw new Error(t(`预设分区「${name}」为空。`, `Profile section “${name}” is empty.`));
    }
  }
  return profiles;
}

export function formatProfiles(profiles: Profiles): string {
  const blocks: string[] = [];
  for (const [name, profile] of profiles) {
    for (const scope of ['rx', 'tx']) {
      const entries = Object.entries(profile).filter(([key]) => key.startsWith(`${scope}.`));
      if (!entries.length) continue;
      const properties = entries.map(([key, value]) => {
        const raw = key === 'rx.channel' ? JSON.stringify(value) : boolKeys.has(key) ? String(value === 'on') : value;
        return `${key.slice(3)} = ${raw}`;
      });
      const key = /^[\w-]+$/.test(name) ? name : JSON.stringify(name);
      blocks.push([`[${key}.${scope}]`, ...properties].join('\n'));
    }
  }
  return blocks.length ? blocks.join('\n\n') + '\n' : '';
}

export function readSettings(status: Status): Changes {
  const changes: Changes = { 'rx.gain': String(status.gain_db) };
  const rx = status.receiver;
  const flag = (key: string, v: boolean | null | undefined) => {
    if (v != null) changes[key] = v ? 'on' : 'off';
  };
  if (rx.monitoring_gain_db != null) changes['rx.monitoring-gain'] = String(rx.monitoring_gain_db);
  if (rx.channel_mode === 0 || rx.channel_mode === 2) changes['rx.channel'] = rx.channel_mode === 0 ? 'mono' : 'stereo';
  flag('rx.auto-off', rx.auto_off);
  flag('rx.safety-track', rx.safety_track);
  flag('rx.clipping-control', rx.clipping_control);
  const online = [1, 2].filter(slot => status.tx_mask & (1 << (slot - 1))).map(slot => status.transmitters.find(tx => tx.slot === slot));
  const first = online[0];
  if (first && online.every(tx => tx != null)) {
    for (const [key, field] of [['tx.low-cut', 'low_cut'], ['tx.led', 'led_on'], ['tx.auto-off', 'auto_off']] as const) {
      if (online.every(tx => tx?.[field] === first[field])) flag(key, first[field]);
    }
  }
  return changes;
}

export function planProfile(status: Status, profile: Changes, supported: ToolContext['supported']): Changes {
  const current = readSettings(status);
  const mode = profile['rx.channel'] ?? current['rx.channel'];
  const safety = profile['rx.safety-track'] ?? current['rx.safety-track'];
  if ((profile['rx.channel'] === 'stereo' && safety !== 'off') || (profile['rx.safety-track'] === 'on' && mode !== 'mono')) {
    throw new Error(t('安全音轨只能与单声道一起使用。', 'Safety track requires mono.'));
  }
  const changes = Object.entries(profile).filter(([key, value]) => current[key] !== value);
  for (const [key, value] of changes) {
    if (current[key] == null || !supported(key, value)) {
      throw new Error(t(`当前设备无法应用 ${key}。如有依赖，请先手动更改相关设置。`, `Cannot apply ${key} to the current device. If it depends on another setting, change that setting first.`));
    }
  }
  const rank = ([key, value]: [string, string]) => (key === 'rx.channel' && value === 'mono') || (key === 'rx.safety-track' && value === 'off') ? 0 : 1;
  return Object.fromEntries(changes.sort((a, b) => rank(a) - rank(b)));
}
