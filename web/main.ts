import { changeLanguage, language, t } from './i18n.js';
import { mountProfiles } from './profiles.js';
import { mountAudio } from './audio.js';
import { mountReport } from './report.js';
import type { ToolContext } from './tools.js';
import { BleSession } from './ble.js';
import init, { BleMic, Mic } from './pkg/djictl_wasm.js';
import { Session } from './usb.js';
import type { BleStatus, Status } from './types.js';
import { sample, demoChange } from './demo.js';
import { rx, tx, forSlot, txDivergent, validValue, settingFullName, signed, type Setting } from './settings.js';

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

const landing = element('landing');
const consoleView = element('console');
const connect = element<HTMLButtonElement>('connect');
const bleConnect = element<HTMLButtonElement>('ble-connect');
const bleLeave = element<HTMLButtonElement>('ble-leave');
const demo = element<HTMLButtonElement>('demo');
const leave = element<HTMLButtonElement>('leave');
const notice = element('notice');
const feedback = element('feedback');
const languageButtons = document.querySelectorAll<HTMLButtonElement>('#language button');
for (const button of languageButtons) {
  button.setAttribute('aria-pressed', String(button.value === language));
  button.addEventListener('click', () => changeLanguage(button.value));
}
document.documentElement.lang = language;
if (language === 'en') {
  document.title = 'djictl — Wireless Mic Control Panel';
  for (const node of document.querySelectorAll<HTMLElement>('[data-en]')) {
    node.textContent = node.dataset.en ?? '';
  }
  for (const node of document.querySelectorAll<HTMLElement>('[data-aria-en]')) {
    node.setAttribute('aria-label', node.dataset.ariaEn ?? '');
  }
}

let state: Status | undefined;
let mode: ReturnType<ToolContext['mode']> = 'idle';
let bleState: BleStatus | undefined;
let ready = false;
let allowAutoConnect = true;
let working = false;
let operation = 0;

let frame = 0;
let lastControls = '';

const compatible = window.isSecureContext && 'usb' in navigator;
const bluetooth = window.isSecureContext && 'bluetooth' in navigator;
const options = element('connection-options');
const instructions = compatible ? '' : t('蓝牙只读，请先让发射器进入配对模式。', 'Bluetooth is read-only. Put the transmitter in pairing mode first.');
if (compatible && bluetooth) {
  connect.setAttribute('popovertarget', options.id);
} else {
  element('connect-arrow').hidden = true;
  connect.addEventListener('click', () => bluetooth ? connectBle() : connectUsb());
}

const session = new Session(
  () => new Mic(),
  status => {
    // The read loop can produce its first status before connect() settles.
    if (mode !== 'connecting' && mode !== 'device') return;
    state = status;
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        render();
      });
    }
  },
  error => {
    if (mode === 'device' || mode === 'connecting') exit(error);
  },
);

const na = t('未知', 'Unknown');
const noise = (v?: string | null) =>
  ({ off: t('关闭 · O', 'Off · O'), low: t('弱 · L', 'Low · L'), high: t('强 · H', 'High · H') })[v as 'off' | 'low' | 'high'] ?? na;
type Control =
  | { kind: 'switch'; setting: Setting; button: HTMLButtonElement; note: HTMLElement }
  | { kind: 'segmented'; setting: Setting; buttons: { value: string; button: HTMLButtonElement }[]; note: HTMLElement }
  | { kind: 'range'; setting: Setting; slider: HTMLInputElement; display: (value: string) => void; note: HTMLElement };

const controls: Control[] = [];

function append<T extends keyof HTMLElementTagNameMap>(
  parent: HTMLElement,
  tag: T,
  className?: string,
  text?: string,
) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  parent.append(node);
  return node;
}

function row(parent: HTMLElement, setting: Setting) {
  const container = append(parent, 'div', `setting setting-${setting.kind}`);
  const info = append(container, 'div', 'setting-info');
  const labelId = `setting-${setting.key}-label`;
  const titleEl = append(info, 'div', 'setting-title', setting.label);
  titleEl.id = labelId;

  const describedIds: string[] = [];
  if (setting.description) {
    const desc = append(info, 'p', 'setting-desc', setting.description);
    desc.id = `setting-${setting.key}-desc`;
    describedIds.push(desc.id);
  }
  const note = append(info, 'p', 'setting-note');
  note.id = `setting-${setting.key}-note`;
  note.hidden = true;
  describedIds.push(note.id);
  const describedBy = describedIds.join(' ');

  const controlSlot = append(container, 'div', 'setting-control');

  if (setting.kind === 'switch') {
    const button = append(controlSlot, 'button', 'switch');
    button.type = 'button';
    button.id = `setting-${setting.key}`;
    button.setAttribute('role', 'switch');
    button.setAttribute('aria-checked', 'false');
    button.setAttribute('aria-labelledby', labelId);
    button.setAttribute('aria-describedby', describedBy);
    button.dataset.state = 'unknown';
    button.disabled = true;
    const thumb = append(button, 'span', 'switch-thumb');
    thumb.setAttribute('aria-hidden', 'true');
    button.addEventListener('click', () => {
      if (working || !state) return;
      const before = validValue(setting, setting.get(state));
      if (before !== 'on' && before !== 'off') return;
      const value = before === 'on' ? 'off' : 'on';
      applyChange(setting, before, value);
    });
    controls.push({ kind: 'switch', setting, button, note });
    return;
  }

  if (setting.kind === 'segmented') {
    const group = append(controlSlot, 'div', 'segmented');
    group.id = `setting-${setting.key}`;
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-labelledby', labelId);
    group.setAttribute('aria-describedby', describedBy);
    const buttons = setting.choices.map(([value, name]) => {
      const button = append(group, 'button', 'seg-btn', name);
      button.type = 'button';
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', 'false');
      button.disabled = true;
      button.addEventListener('click', () => {
        if (working || !state) return;
        const before = validValue(setting, setting.get(state));
        if (!before || before === value) return;
        applyChange(setting, before, value);
      });
      return { value, button };
    });
    controls.push({ kind: 'segmented', setting, buttons, note });
    return;
  }

  const slider = append(controlSlot, 'input', 'gain-slider');
  slider.type = 'range';
  slider.min = '-12';
  slider.max = '12';
  slider.step = setting.key === 'rx.gain' ? '6' : '1';
  slider.id = 'setting-' + setting.key;
  slider.setAttribute('aria-labelledby', labelId);
  slider.setAttribute('aria-describedby', describedBy);
  const output = append(controlSlot, 'output', 'gain-value');
  output.htmlFor.add(slider.id);
  const display = (raw: string) => {
    slider.value = raw || '0';
    output.value = raw ? signed(Number(raw)) + ' dB' : na;
    slider.setAttribute('aria-valuetext', output.value);
  };
  slider.addEventListener('input', () => display(slider.value));
  slider.addEventListener('change', () => {
    if (!state) return;
    const before = validValue(setting, setting.get(state));
    const value = slider.value;
    if (working || !supported(setting.key, value)) return display(before);
    applyChange(setting, before, value);
  });
  controls.push({ kind: 'range', setting, slider, display, note });
}

function datum(parent: HTMLElement, label: string, hint: string) {
  const container = append(parent, 'div', 'setting');
  const info = append(container, 'div', 'setting-info');
  const title = append(info, 'div', 'setting-title', label);
  const help = append(title, 'button', 'setting-hint', '?');
  help.type = 'button';
  help.setAttribute('aria-label', t(`${label}说明`, `${label} help`));
  const tip = append(help, 'span', 'hint-popup', hint);
  tip.id = 'hint-' + parent.childElementCount;
  tip.setAttribute('role', 'tooltip');
  help.setAttribute('aria-describedby', tip.id);
  help.addEventListener('keydown', event => {
    if (event.key === 'Escape') help.dataset.dismissed = 'true';
  });
  const reset = () => { delete help.dataset.dismissed; };
  help.addEventListener('pointerenter', reset);
  help.addEventListener('focus', reset);
  const controlSlot = append(container, 'div', 'setting-control');
  return append(controlSlot, 'span', 'readonly-pill', na);
}

const batteryPercent = (grade: number) => `≈${Math.round((7 - grade) / 6 * 100)}%`;
const bleData = element('ble-data');
const bleFields = [
  ['battery_level', t('电量', 'Battery')], ['charging', t('充电中', 'Charging')],
  ['led_on', t('指示灯', 'LED')], ['auto_off', t('自动关机', 'Auto-off')],
  ['noise_cancellation_via_button', t('按键切换降噪', 'Noise reduction button')],
  ['firmware', t('固件版本', 'Firmware')],
] as const;
const bleRows = bleFields.map(([key, label]) => {
  const row = append(bleData, 'div', 'setting');
  append(row, 'span', 'setting-title', label);
  return { key, value: append(row, 'span', 'readonly-pill') };
});
const ble = new BleSession(() => new BleMic(), status => {
  if (mode !== 'ble') return;
  const first = !bleState;
  bleState = status;
  for (const {key, value} of bleRows) {
    const v = status[key];
    value.textContent = v == null ? na : typeof v === 'boolean' ? (v ? t('是', 'Yes') : t('否', 'No'))
      : typeof v === 'number' ? batteryPercent(v) : v;
  }
  if (first) { render(); bleLeave.focus(); }
}, error => { if (mode === 'ble') exit(error); });

const receiverSettings = element('rx-settings');
rx.forEach(s => row(receiverSettings, s));
const nc = datum(receiverSettings, t('硬件降噪', 'Hardware noise reduction'), t('只能用接收器拨杆调节：O 关闭，L 弱，H 强。', 'Use the receiver switch: O off, L low, H high.'));
const speaker = datum(receiverSettings, t('手机扬声器播放', 'Phone speaker playback'), t('开启后，插着接收器也能用手机扬声器回放录音。此处只显示设置，不会切换电脑的音频输出。', 'Play recordings through the phone speaker with the receiver plugged in. This does not change computer audio output.'));

const txSettings = element('tx-settings');
tx.forEach(s => row(txSettings, s));

const slots = [1, 2].map(slot => {
  const panel = append(element('slots'), 'div', 'slot');
  const head = append(panel, 'div', 'slot-head');
  append(head, 'h3', undefined, `TX${slot}`);
  const badge = append(head, 'span', 'status-badge offline', t('未连接', 'Disconnected'));
  const empty = append(panel, 'p', 'slot-empty', t('未收到此槽位的发射器状态', 'No transmitter status for this slot'));
  const metrics = append(panel, 'div', 'slot-metrics');

  const batteryRow = append(metrics, 'div', 'telemetry-row');
  append(batteryRow, 'span', 'telemetry-label', t('电量', 'Battery'));
  const battery = append(batteryRow, 'span', 'telemetry-value');
  const gauge = append(battery, 'span', 'battery-gauge');
  gauge.setAttribute('aria-hidden', 'true');
  const bars = Array.from({ length: 6 }, () => append(gauge, 'span'));
  const batteryText = append(battery, 'span');

  const meterBlock = append(metrics, 'div', 'telemetry-row');
  const inputLabel = append(meterBlock, 'span', 'telemetry-label');
  const meter = append(meterBlock, 'meter');
  // Relative display only: the receiver does not report a calibrated full scale.
  meter.max = 120;

  row(metrics, forSlot(slot));
  return { slot, panel, badge, empty, metrics, gauge, bars, batteryText, meterBlock, meter, inputLabel };
});

function setNote(note: HTMLElement, text: string, tone: 'warn' | 'muted' = 'warn') {
  note.textContent = text;
  note.hidden = !text;
  note.dataset.tone = tone;
}

function focusControl(control: Control) {
  if (control.kind === 'switch') {
    if (!control.button.disabled) control.button.focus();
    return;
  }
  if (control.kind === 'range') {
    if (!control.slider.disabled) control.slider.focus();
    return;
  }
  const target =
    control.buttons.find(b => b.button.getAttribute('aria-checked') === 'true' && !b.button.disabled)
    ?? control.buttons.find(b => !b.button.disabled);
  target?.button.focus();
}

function supported(key: string, value: string): boolean {
  if (mode !== 'demo') return mode === 'device' && session.supported(key, value);
  if (!state || (key.startsWith('tx') && !state.tx_mask)) return false;
  if (key === 'rx.safety-track' && value === 'on' && state.stereo) return false;
  if (key === 'rx.channel' && value === 'stereo' && state.receiver.safety_track) return false;
  return true;
}

function renderDeviceInfo(s: Status) {
  element('info-transport').textContent = mode === 'demo'
    ? t('模拟设备', 'Simulated device')
    : t('USB 控制接口 6 · 2CA3:4011', 'USB control interface 6 · 2CA3:4011');

  element('info-rx-state').textContent = t('在线', 'Online');
  element('info-rx-model').textContent = s.receiver.model ?? 'DJI Mobile RX';
  element('info-rx-fw').textContent = s.receiver.firmware ?? na;

  for (const slotNum of [1, 2] as const) {
    const online = !!(s.tx_mask & (1 << (slotNum - 1)));
    const txStatus = s.transmitters.find(item => item.slot === slotNum);
    const stateEl = element(`info-tx${slotNum}-state`);
    stateEl.textContent = online ? t('在线', 'Online') : t('未连接', 'Disconnected');
    stateEl.classList.toggle('muted', !online);
    element(`info-tx${slotNum}-model`).textContent = online ? (txStatus?.model ?? na) : '—';
    element(`info-tx${slotNum}-fw`).textContent = online ? (txStatus?.firmware ?? na) : '—';
  }
}

function render() {
  const waiting = mode === 'connecting' || (mode === 'device' && !state) || (mode === 'ble' && !bleState);
  element('ble-panel').hidden = mode !== 'ble' || !bleState;
  if (mode !== 'idle' && options.hidePopover) options.hidePopover();
  const s = mode === 'demo' || mode === 'device' ? state : undefined;
  landing.hidden = mode !== 'idle';
  element('connecting').hidden = !waiting;
  element('connection').hidden = waiting;
  consoleView.hidden = !s;
  connect.disabled = !ready || mode !== 'idle';
  demo.disabled = mode === 'connecting';
  for (const button of languageButtons) button.disabled = working || waiting;
  leave.textContent = mode === 'demo' ? t('退出演示', 'Exit demo') : t('断开设备', 'Disconnect');
  element('demo-banner').hidden = mode !== 'demo';
  element('connection').dataset.state =
    waiting ? 'busy' : mode === 'ble' || mode === 'device' ? 'ready' : mode;
  element('connection-text').textContent = ({
    idle: t('未连接', 'Disconnected'),
    ble: t('设备在线 · 蓝牙', 'Online · BLE'),
    connecting: t('正在连接', 'Connecting'),
    device: state ? t('设备在线 · USB', 'Online · USB') : t('等待设备状态', 'Waiting for device status'),
    demo: t('演示模式', 'Demo mode'),
  })[mode];

  for (const refreshTool of tools) refreshTool();
  if (!s) return;
  element('console-title').textContent = s.receiver.model ?? 'DJI Mobile RX';

  nc.textContent = noise(s.receiver.noise_cancellation);
  speaker.textContent = s.receiver.plug_free_external_speaker == null
    ? na
    : s.receiver.plug_free_external_speaker
      ? t('开启', 'On')
      : t('关闭', 'Off');

  for (const slot of slots) {
    const online = !!(s.tx_mask & (1 << (slot.slot - 1)));
    const txStatus = s.transmitters.find(item => item.slot === slot.slot);
    slot.panel.classList.toggle('is-online', online);
    slot.badge.textContent = online ? t('在线', 'Online') : t('未连接', 'Disconnected');
    slot.badge.classList.toggle('offline', !online);
    slot.empty.hidden = online;
    slot.empty.textContent = t('未收到此槽位的发射器状态', 'No transmitter status for this slot');
    slot.metrics.hidden = !online;
    if (online) {
      // Seven reported grades, including empty: 1 = full, 7 = empty.
      const grade = txStatus?.battery_level;
      const filled = grade && grade <= 7 ? 7 - grade : null;
      slot.gauge.hidden = filled === null;
      if (filled !== null && slot.gauge.dataset.filled !== String(filled)) {
        slot.gauge.dataset.filled = String(filled);
        slot.bars.forEach((bar, i) => bar.classList.toggle('filled', i < filled));
      }
      const percent = grade ? batteryPercent(grade) : '—';
      const text = percent + (txStatus?.charging ? t(' · 充电中', ' · Charging') : '');
      if (slot.batteryText.textContent !== text) slot.batteryText.textContent = text;
      slot.meterBlock.hidden = txStatus?.input_level == null;
      slot.meter.value = txStatus?.input_level ?? 0;
      const mixed = s.receiver.channel_mode === 0;
      const label = mixed ? t('混合输入电平', 'Mixed input level') : t('输入电平', 'Input level');
      if (slot.inputLabel.textContent !== label) {
        slot.inputLabel.textContent = label;
        slot.meter.setAttribute('aria-label', mixed ? label : 'TX' + slot.slot + ' ' + label);
      }
    }
  }

  renderDeviceInfo(s);

  // Meter pushes should not repeatedly revalidate every option through WASM.
  const key = JSON.stringify([
    mode,
    working,
    s.tx_mask,
    s.receiver.model,
    s.receiver.firmware,
    s.receiver.channel_mode,
    s.receiver.safety_track,
    s.transmitters.map(t => [t.slot, t.model, t.firmware, t.low_cut, t.led_on, t.auto_off]),
    controls.map(c => c.setting.get(s)),
  ]);
  if (key === lastControls) return;
  lastControls = key;

  for (const control of controls) {
    const { setting, note } = control;
    const current = validValue(setting, setting.get(s));

    if (control.kind === 'switch') {
      if (current !== 'on' && current !== 'off') {
        control.button.dataset.state = 'unknown';
        control.button.setAttribute('aria-checked', 'false');
        control.button.disabled = true;
        if (setting.key.startsWith('tx.') && !s.tx_mask) {
          setNote(note, t('未连接发射器', 'No transmitter connected'), 'muted');
        } else if (setting.sharedField && txDivergent(s, setting.sharedField)) {
          setNote(note, t('各发射器状态不一致，暂不可切换', 'Transmitters have different settings'), 'muted');
        } else {
          setNote(note, t('状态未知', 'Unknown status'), 'muted');
        }
        continue;
      }
      const nextValue = current === 'on' ? 'off' : 'on';
      const canToggle = supported(setting.key, nextValue);
      control.button.dataset.state = current;
      control.button.setAttribute('aria-checked', current === 'on' ? 'true' : 'false');
      control.button.disabled = working || !canToggle;
      if (setting.key === 'rx.safety-track' && s.receiver.channel_mode === 2) {
        setNote(note, t('开启前，请先切换为单声道', 'Switch to mono before enabling'), 'warn');
      } else if (!canToggle) {
        setNote(note, t('当前状态不可修改', 'Not editable in the current state'), 'muted');
      } else {
        setNote(note, '');
      }
      continue;
    }

    if (control.kind === 'segmented') {
      if (!current) {
        for (const item of control.buttons) {
          item.button.setAttribute('aria-checked', 'false');
          item.button.disabled = true;
        }
        setNote(note, t('状态未知', 'Unknown status'), 'muted');
        continue;
      }
      const enabled = control.buttons.filter(item => item.value !== current && supported(setting.key, item.value));
      const editable = enabled.length > 0;
      for (const item of control.buttons) {
        const isCurrent = item.value === current;
        item.button.setAttribute('aria-checked', String(isCurrent));
        item.button.disabled = working || !(isCurrent ? editable : enabled.includes(item));
      }
      if (setting.key === 'rx.channel' && s.receiver.safety_track) {
        setNote(note, t('切换立体声前，请先关闭安全音轨', 'Turn off the safety track before switching to stereo'), 'warn');
      } else if (!editable) {
        setNote(note, t('当前状态不可修改', 'Not editable in the current state'), 'muted');
      } else {
        setNote(note, '');
      }
      continue;
    }

    const editable = setting.choices.some(([v]) => v !== current && supported(setting.key, v));
    if (!working && !control.slider.matches(':active')) control.display(current);
    control.slider.disabled = working || !current || !editable;
    if (!current) {
      setNote(note, t('状态未知', 'Unknown status'), 'muted');
    } else if (!editable) {
      setNote(note, t('当前状态不可修改', 'Not editable in the current state'), 'muted');
    } else {
      setNote(note, '');
    }
  }
}

let feedbackTimer: number | undefined;

function message(node: HTMLElement, text: string, error = false) {
  if (node === feedback) {
    window.clearTimeout(feedbackTimer);
    if (text) feedbackTimer = window.setTimeout(() => message(feedback, ''), 10_000);
  }
  node.textContent = text;
  node.hidden = !text;
  node.toggleAttribute('data-error', error);
}

const explain = (e: unknown) => (e instanceof Error ? e.message : String(e));

function exit(error?: string) {
  ++operation;
  working = false;
  state = undefined;
  bleState = undefined;
  lastControls = '';
  mode = 'idle';
  message(feedback, '');
  message(
    notice,
    error
      ? t(`连接已结束：${error}`, `Connection ended: ${error}`)
      : compatible || bluetooth
        ? instructions
        : t('此环境不支持 WebUSB。请使用桌面版 Chrome 或 Edge 打开 HTTPS 页面。', 'WebUSB is unavailable. Open this HTTPS page in desktop Chrome or Edge.'),
    !!error,
  );
  render();
  (connect.disabled ? demo : connect).focus();
}

bleConnect.addEventListener('click', connectBle);
element('usb-connect').addEventListener('click', connectUsb);

function connectBle() {
  if (mode !== 'idle' || !ready || !bluetooth) return;
  mode = 'ble';
  const id = ++operation;
  const connection = ble.connect();
  render();
  void connection.catch(e => { if (id === operation) exit(explain(e)); });
}
bleLeave.addEventListener('click', () => { void ble.disconnect(); });
window.addEventListener('pagehide', () => { if (mode === 'ble') void ble.disconnect(); });

function connectUsb() {
  if (mode !== 'idle' || !ready || !compatible) return;
  allowAutoConnect = true;
  mode = 'connecting';
  const id = ++operation;
  // WebUSB requires a transient user activation; do not await before connect().
  const connection = session.connect();
  render();
  void connection
    .then(() => {
      if (id !== operation) return;
      mode = 'device';
      render();
      leave.focus();
    })
    .catch(e => {
      if (id === operation) exit(explain(e));
    });
}

leave.addEventListener('click', () => {
  if (mode === 'demo') {
    exit();
    return;
  }
  if (mode !== 'device') return;
  allowAutoConnect = false;
  // Do not let a new request claim the device until async cleanup has completed.
  const id = ++operation;
  leave.disabled = true;
  void session
    .disconnect()
    .then(() => {
      if (id === operation) exit();
    })
    .catch(e => {
      if (id === operation) exit(explain(e));
    })
    .finally(() => {
      leave.disabled = false;
    });
});

async function applyBatch(changes: Record<string, string>): Promise<void> {
  if (working || !state || (mode !== 'device' && mode !== 'demo')) {
    throw new Error(t('设备未就绪，或正在写入。', 'The device is not ready or a write is in progress.'));
  }
  const entries = Object.entries(changes);
  if (!entries.length) return;
  for (const [key, value] of entries) {
    const control = controls.find(item => item.setting.key === key);
    if (!control || !validValue(control.setting, value)) {
      throw new Error(t(`不支持的设置或数值：${key}。`, `Unsupported setting or value: ${key}.`));
    }
  }

  const id = operation;
  const entryMode = mode;
  const txMask = state.tx_mask;
  let confirmed = 0;
  working = true;
  render();
  try {
    for (const [key, value] of entries) {
      if (id !== operation || mode !== entryMode || !state) {
        throw new Error(t('连接已断开，已停止写入。', 'The connection ended; no further changes were sent.'));
      }
      if ((key.startsWith('tx') && state.tx_mask !== txMask) || !supported(key, value)) {
        throw new Error(t('设备状态已变化，请检查设置后重试。', 'Device state changed. Check the settings before trying again.'));
      }
      const total = entries.length;
      message(feedback, t(`正在应用设置（${confirmed + 1}/${total}）…`, `Applying settings (${confirmed + 1}/${total})…`));
      if (entryMode === 'demo') demoChange(state, key, value);
      else await session.set(key, value);
      confirmed++;
      if (id !== operation) {
        throw new Error(t('连接已断开。', 'The connection ended.'));
      }
    }
    message(feedback, '');
  } catch (e) {
    if (entries.length === 1) throw e;
    const summary = t(
      `已确认 ${confirmed}/${entries.length} 项。${explain(e)}`,
      `${confirmed}/${entries.length} changes confirmed. ${explain(e)}`,
    );
    if (id + 1 === operation && !state) {
      message(notice, summary, true);
    }
    throw new Error(summary);
  } finally {
    // The old batch must not unlock or re-render a newly connected session.
    if (id === operation) {
      working = false;
      render();
    }
  }
}

function applyChange(setting: Setting, before: string, value: string) {
  if (working || !state || before === value || !supported(setting.key, value)) return;
  const id = operation;
  const fullName = settingFullName(setting);
  void applyBatch({ [setting.key]: value })
    .then(() => {
      if (operation === id) message(feedback, t(`已应用「${fullName}」。`, `Applied ${fullName}.`));
    })
    .catch(e => {
      if (operation === id) message(feedback, t(`未能确认「${fullName}」：${explain(e)}。请检查当前状态后再试。`, `Could not confirm ${fullName}: ${explain(e)} Check the current state before retrying.`), true);
    })
    .finally(() => {
      if (operation !== id) return;
      const targetControl = controls.find(c => c.setting === setting);
      if (targetControl) focusControl(targetControl);
    });
}

demo.addEventListener('click', () => {
  if (mode !== 'idle') return;
  state = structuredClone(sample);
  mode = 'demo';
  render();
  leave.focus();
});

const toolContext: ToolContext = {
  status: () => state,
  mode: () => mode,
  busy: () => working,
  supported,
  apply: applyBatch,
  notify: (text, error = false) => {
    if (mode !== 'device' && mode !== 'demo') return;
    message(feedback, text, error);
  },
};
const tools = [
  mountProfiles(element('profiles-tool'), toolContext),
  mountAudio(element('audio-tool'), toolContext),
  mountReport(element('report-tool'), toolContext),
];

render();
if ('serviceWorker' in navigator) {
  // Do not compete with the first navigation's USB module downloads.
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js').catch(() => {
      // Connection and device controls still work without offline caching.
    });
  }, { once: true });
}
if (compatible || bluetooth) {
  void init()
    .then(() => {
      ready = true;
      if (compatible) session.startAuto(
        () => allowAutoConnect && mode === 'idle',
        () => {
          ++operation;
          mode = 'device';
          render();
        },
      );
      message(notice, instructions);
      render();
    })
    .catch(e => message(notice, t(`无法初始化 USB 控制模块：${explain(e)}。你仍可查看演示。`, `USB controls failed to load: ${explain(e)} You can still try the demo.`), true));
} else {
  message(notice, t('此环境不支持 WebUSB。请使用桌面版 Chrome 或 Edge 打开 HTTPS 页面。', 'WebUSB is unavailable. Open this HTTPS page in desktop Chrome or Edge.'));
}
