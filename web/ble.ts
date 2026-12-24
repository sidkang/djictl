import { t } from './i18n.ts';
import type { BleStatus } from './types.js';

const SERVICE = 0xfff0;
const STATUS = 0xfff4;
const FIRST_STATUS_MS = 8000;
const MODELS = ['DJI Mic Mini', 'DJI Mic Mini 2'];

interface BluetoothAccess {
  requestDevice(options: {
    filters: ({ name: string } | { namePrefix: string })[];
    optionalServices: number[];
  }): Promise<Device>;
}
interface Device extends EventTarget {
  name?: string;
  gatt?: Gatt;
}
interface Gatt {
  connected: boolean;
  connect(): Promise<Gatt>;
  disconnect(): void;
  getPrimaryService(uuid: number): Promise<{ getCharacteristic(uuid: number): Promise<Characteristic> }>;
}
interface Characteristic extends EventTarget {
  value?: DataView;
  startNotifications(): Promise<Characteristic>;
}
interface Mic {
  push(bytes: Uint8Array): string;
  free(): void;
}
interface Connection {
  reject(error: Error): void;
  timeout?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

function canceled() {
  return new Error(t('蓝牙连接已取消。', 'Bluetooth connection canceled.'));
}

export class BleSession {
  private current?: Connection;
  private readonly opening = new WeakSet<Gatt>();

  private readonly createMic: () => Mic;
  private readonly onStatus: (status: BleStatus) => void;
  private readonly onDisconnect: (error?: string) => void;

  constructor(createMic: () => Mic, onStatus: (status: BleStatus) => void, onDisconnect: (error?: string) => void) {
    this.createMic = createMic;
    this.onStatus = onStatus;
    this.onDisconnect = onDisconnect;
  }

  async connect(): Promise<void> {
    if (this.current) throw new Error(t('已有蓝牙连接或正在连接。', 'A Bluetooth connection is already active or in progress.'));
    const bluetooth = (globalThis.navigator as (Navigator & { bluetooth?: BluetoothAccess }) | undefined)?.bluetooth;
    if (!bluetooth) throw new Error(t('当前环境不支持 Web Bluetooth。请使用支持蓝牙的桌面版 Chrome 或 Edge。', 'Web Bluetooth is unavailable. Try desktop Chrome or Edge with Bluetooth enabled.'));
    let state!: Connection;
    const stopped = new Promise<never>((_, reject) => { state = { reject }; });
    this.current = state;
    // Start the chooser in the original click handler, before any await.
    await Promise.race([stopped, this.open(bluetooth, state)]);
  }

  async disconnect(): Promise<void> {
    if (this.current) this.finish(this.current);
  }

  private async open(bluetooth: BluetoothAccess, state: Connection): Promise<void> {
    const check = () => { if (this.current !== state) throw canceled(); };
    let failure = t('无法选择蓝牙设备，请检查蓝牙及站点权限。', 'Could not select a Bluetooth device. Check Bluetooth and site permissions.');
    try {
      let device: Device;
      try {
        device = await bluetooth.requestDevice({
          filters: MODELS.flatMap(name => [{ name }, { namePrefix: `${name}-` }]),
          optionalServices: [SERVICE],
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') {
          this.finish(state);
          return;
        }
        throw error;
      }
      check();
      const gatt = device.gatt;
      const name = device.name;
      if (!gatt || !name || !MODELS.some(model => name === model || name.startsWith(`${model}-`))) {
        failure = t('仅支持 DJI Mic Mini 或 Mini 2 发射器。', 'Only DJI Mic Mini and Mini 2 transmitters are supported.');
        throw new Error(failure);
      }
      if (this.opening.has(gatt)) {
        failure = t('上一次蓝牙连接尚未结束，请稍后重试。', 'The previous Bluetooth connection is still closing. Try again shortly.');
        throw new Error(failure);
      }

      const gone = () => this.finish(state, t('蓝牙设备已断开。', 'The Bluetooth device disconnected.'));
      let characteristic: Characteristic | undefined;
      let mic: Mic | undefined;
      let seenStatus = false;
      let subscribed = false;
      const notify = () => {
        const value = characteristic?.value;
        if (this.current !== state || !mic || !value) return;
        let status: BleStatus | null;
        try {
          status = JSON.parse(mic.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))) as BleStatus | null;
        } catch {
          this.finish(state, t('无法读取蓝牙状态。', 'Could not read Bluetooth status.'));
          return;
        }
        if (status === null) return;
        seenStatus = true;
        if (subscribed) clearTimeout(state.timeout);
        this.onStatus(status);
      };
      state.cleanup = () => {
        device.removeEventListener('gattserverdisconnected', gone);
        characteristic?.removeEventListener('characteristicvaluechanged', notify);
        mic?.free();
        if (gatt.connected) gatt.disconnect();
      };
      device.addEventListener('gattserverdisconnected', gone);
      state.timeout = setTimeout(() => this.finish(state, t('未收到蓝牙设备状态。请唤醒发射器后重试。', 'No Bluetooth status received. Wake the transmitter and try again.')), FIRST_STATUS_MS);

      failure = t('无法连接发射器。请确认设备已开启并关闭其他控制工具。', 'Could not connect to the transmitter. Check that it is on and close other control tools.');
      this.opening.add(gatt);
      let server: Gatt;
      try {
        server = await gatt.connect();
        if (this.current !== state && gatt.connected) gatt.disconnect();
      } finally {
        this.opening.delete(gatt);
      }
      check();
      failure = t('无法订阅发射器的蓝牙状态。', 'Could not subscribe to transmitter status.');
      const service = await server.getPrimaryService(SERVICE);
      check();
      characteristic = await service.getCharacteristic(STATUS);
      check();
      mic = this.createMic();
      characteristic.addEventListener('characteristicvaluechanged', notify);
      await characteristic.startNotifications();
      check();
      subscribed = true;
      if (seenStatus) clearTimeout(state.timeout);
    } catch {
      if (this.current === state) this.finish(state, failure);
      // The paired rejection from finish() is the caller-visible reason.
      throw canceled();
    }
  }

  private finish(state: Connection, error?: string) {
    if (this.current !== state) return;
    this.current = undefined;
    clearTimeout(state.timeout);
    try {
      state.cleanup?.();
    } finally {
      state.reject(error ? new Error(error) : canceled());
      this.onDisconnect(error);
    }
  }
}
