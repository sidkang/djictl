import { t } from './i18n.ts';
import type { Mic, MicUpdate, Status } from './types.js';

const VENDOR = 0x2ca3;
const PRODUCT = 0x4011;
const INTERFACE = 6;
const ENDPOINT = 6;
const TIMEOUT_MS = 5000;

interface Endpoint {
  endpointNumber: number;
  direction: 'in' | 'out';
  type: 'bulk' | 'interrupt' | 'isochronous';
}

interface UsbDevice {
  vendorId: number;
  productId: number;
  opened: boolean;
  configuration: {
    interfaces: readonly {
      interfaceNumber: number;
      alternate: { interfaceClass: number; endpoints: readonly Endpoint[] };
    }[];
  } | null;
  selectConfiguration(value: number): Promise<void>;
  open(): Promise<void>;
  claimInterface(index: number): Promise<void>;
  close(): Promise<void>;
  transferIn(endpoint: number, length: number): Promise<{ status: string; data?: DataView }>;
  transferOut(endpoint: number, data: Uint8Array): Promise<{ status: string; bytesWritten: number }>;
}

interface Usb {
  requestDevice(options: { filters: { vendorId: number; productId: number }[] }): Promise<UsbDevice>;
  getDevices?(): Promise<UsbDevice[]>;
  addEventListener(type: 'connect' | 'disconnect', listener: DeviceListener): void;
  removeEventListener(type: 'connect' | 'disconnect', listener: DeviceListener): void;
}

type DeviceListener = (event: { device: UsbDevice }) => void;

interface Write {
  timer: ReturnType<typeof setTimeout>;
  resolve(): void;
  reject(error: Error): void;
  sent: boolean;
  acked: boolean;
  confirmed: boolean;
}

interface Connection {
  usb: Usb;
  unplug: DeviceListener;
  device?: UsbDevice;
  mic?: Mic;
  setup?: Promise<void>;
  closing?: Promise<void>;
  write?: Write;
  ready: boolean;
  stopped: boolean;
  seq: number;
}

function message(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error) return error;
  return error instanceof Error && error.message ? error.message : fallback;
}

function usbAccess(): Usb {
  const usb = (globalThis.navigator as (Navigator & { usb?: Usb }) | undefined)?.usb;
  if (!usb) throw new Error(t('此浏览器不支持 WebUSB。请在 HTTPS 或 localhost 下使用 Chrome 或 Edge。', 'This browser does not support WebUSB. Use Chrome or Edge over HTTPS or on localhost.'));
  return usb;
}

function checkInterface(device: UsbDevice): void {
  const active = device.configuration?.interfaces.find((entry) => entry.interfaceNumber === INTERFACE)
    ?.alternate;
  if (
    !active || active.interfaceClass !== 0xff ||
    !(['in', 'out'] as const).every((direction) =>
      active.endpoints.some((ep) =>
        ep.endpointNumber === ENDPOINT && ep.direction === direction && ep.type === 'bulk'
      )
    )
  ) {
    throw new Error(t('当前 USB 配置中没有受支持的控制接口。未更改 USB 配置。', 'The active USB configuration has no supported control interface. No USB configuration was changed.'));
  }
}

function isSupportedDevice(device: UsbDevice): boolean {
  return device.vendorId === VENDOR && device.productId === PRODUCT;
}

export class Session {
  private connection?: Connection;
  private manualGeneration = 0;
  private readonly createMic: () => Mic;
  private readonly onStatus: (status: Status) => void;
  private readonly onDisconnect: (error?: string) => void;

  constructor(
    createMic: () => Mic,
    onStatus: (status: Status) => void,
    onDisconnect: (error?: string) => void,
  ) {
    this.createMic = createMic;
    this.onStatus = onStatus;
    this.onDisconnect = onDisconnect;
  }

  startAuto(canStart: () => boolean, onStart: () => void): () => void {
    const usb = (globalThis.navigator as (Navigator & { usb?: Usb }) | undefined)?.usb;
    if (!usb?.getDevices) return () => {};
    const getDevices = usb.getDevices.bind(usb);

    let listening = true;
    let scan = 0;
    const probe = async () => {
      const id = ++scan;
      if (!listening || this.connection || !canStart()) return;
      const manual = this.manualGeneration;
      // Listing already-authorized devices never opens the permission chooser.
      let devices: UsbDevice[];
      try {
        devices = (await getDevices()).filter(isSupportedDevice);
      } catch {
        // Discovery must not prevent the user from connecting manually.
        return;
      }
      if (!listening || id !== scan || manual !== this.manualGeneration ||
        this.connection || !canStart() || devices.length !== 1) return;
      try {
        await this.connectDevice(usb, () => Promise.resolve(devices[0]), undefined, onStart);
      } catch {
        // connectDevice reports the error via onDisconnect. No timer or retry.
      }
    };
    const hotplug: DeviceListener = ({ device }) => {
      if (isSupportedDevice(device)) void probe();
    };
    usb.addEventListener('connect', hotplug);
    usb.addEventListener('disconnect', hotplug);
    void probe();
    return () => {
      listening = false;
      usb.removeEventListener('connect', hotplug);
      usb.removeEventListener('disconnect', hotplug);
    };
  }

  async connect(progress?: (text: string) => void): Promise<void> {
    ++this.manualGeneration;
    const usb = usbAccess();
    return this.connectDevice(usb, async () => {
      try {
        // Keep this before the first await so the browser sees the click gesture.
        return await usb.requestDevice({ filters: [{ vendorId: VENDOR, productId: PRODUCT }] });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') {
          throw error;
        }
        throw new Error(t('无法取得 USB 访问权限。', 'Could not obtain USB access.'));
      }
    }, progress);
  }

  private async connectDevice(
    usb: Usb,
    choose: () => Promise<UsbDevice>,
    progress?: (text: string) => void,
    onStart?: () => void,
  ): Promise<void> {
    if (this.connection) throw new Error(t('已有连接或正在连接。', 'A connection is already active or in progress.'));
    const state: Connection = {
      usb,
      ready: false,
      stopped: false,
      seq: globalThis.crypto.getRandomValues(new Uint16Array(1))[0],
      unplug: (event) => {
        if (event.device === state.device) void this.stop(state, t('USB 设备已断开。', 'The USB device was disconnected.'));
      },
    };
    this.connection = state;
    try {
      onStart?.();
      const device = await choose();
      if (state.stopped) throw new Error(t('连接已取消。', 'Connection canceled.'));
      if (!isSupportedDevice(device)) throw new Error(t('不支持此 USB 设备。', 'This USB device is not supported.'));
      state.device = device;
      usb.addEventListener('disconnect', state.unplug);
      progress?.(t('已选择接收器，正在打开 USB 设备…', 'Receiver selected. Opening the USB device…'));
      state.setup = this.open(state, device, progress, !onStart);
      await state.setup;
      if (state.stopped) throw new Error(t('连接已取消。', 'Connection canceled.'));
      state.mic = this.createMic();
      void this.read(state, device, state.mic);
    } catch (error) {
      const dismissed = !state.device && error instanceof DOMException && error.name === 'NotFoundError';
      await this.stop(state, dismissed ? undefined : message(error, t('USB 连接失败。', 'USB connection failed.')));
      throw error;
    }
  }

  private async open(
    state: Connection,
    device: UsbDevice,
    progress: ((text: string) => void) | undefined,
    allowConfiguration: boolean,
  ): Promise<void> {
    try {
      await device.open();
    } catch {
      throw new Error(t('无法打开接收器，请检查浏览器和系统的 USB 权限。', 'Could not open the receiver. Check browser and system USB permissions.'));
    }
    if (state.stopped) return;
    // Never replace an active configuration on this composite audio device.
    if (!device.configuration && allowConfiguration) {
      progress?.(t('正在启用 USB 配置 1…', 'Selecting USB configuration 1…'));
      try {
        await device.selectConfiguration(1);
      } catch (e) {
        throw new Error(t('无法启用 USB 配置 1：', 'Could not select USB configuration 1: ') + message(e, t('请重新插入接收器。', 'Unplug the receiver and plug it back in.')));
      }
      if (state.stopped) return;
    }
    checkInterface(device);
    progress?.(t('正在连接接收器控制接口 6…', 'Opening receiver control interface 6…'));
    try {
      await device.claimInterface(INTERFACE);
    } catch (e) {
      throw new Error(t('无法打开接口 6。请关闭占用接收器的其他工具。', 'Could not open interface 6. Close other tools using the receiver. ') + message(e, t('请检查 USB 驱动或权限。', 'Check the USB driver or permissions.')));
    }
  }

  async disconnect(): Promise<void> {
    ++this.manualGeneration;
    if (this.connection) await this.stop(this.connection);
  }

  supported(key: string, value: string): boolean {
    const state = this.connection;
    return Boolean(state?.ready && !state.stopped && state.mic?.supported(key, value));
  }

  async set(key: string, value: string): Promise<void> {
    const state = this.connection;
    if (!state?.ready || state.stopped || !state.mic || !state.device) {
      throw new Error(t('尚未读取接收器状态。', 'Receiver status is not available yet.'));
    }
    if (state.write) throw new Error(t('请等待上一项设置确认。', 'Wait for the previous setting to be confirmed.'));
    const mic = state.mic;
    state.seq = (state.seq + 1) & 0xffff;
    const packet = mic.prepare(key, value, state.seq);
    if (!packet.length) return;
    const device = state.device;
    return new Promise((resolve, reject) => {
      const write: Write = {
        resolve,
        reject,
        sent: false,
        acked: false,
        confirmed: false,
        timer: setTimeout(() => {
          const error = t('等待设备确认超时，设置结果未知。请重新连接并查看状态。', 'Confirmation timed out; the result is unknown. Reconnect and check the current setting.');
          void this.stop(state, error);
        }, TIMEOUT_MS),
      };
      state.write = write;
      void this.send(state, write, device, packet);
    });
  }

  private async send(state: Connection, write: Write, device: UsbDevice, packet: Uint8Array): Promise<void> {
    try {
      const result = await device.transferOut(ENDPOINT, packet);
      if (state.write !== write) return;
      if (result.status !== 'ok' || result.bytesWritten !== packet.length) throw new Error();
      write.sent = true;
      this.finishWrite(state);
    } catch {
      if (state.write === write) void this.stop(state, t('USB 写入未完成，设置结果未知。', 'The USB write did not complete; the result is unknown.'));
    }
  }

  private finishWrite(state: Connection): void {
    const write = state.write;
    if (write?.sent && write.acked && write.confirmed) this.settle(state);
  }

  private settle(state: Connection, error?: string): void {
    const write = state.write;
    if (!write) return;
    state.write = undefined;
    clearTimeout(write.timer);
    // The core may already have discarded the transaction after a reply.
    state.mic?.cancel();
    if (error) write.reject(new Error(error));
    else write.resolve();
  }

  private async read(state: Connection, device: UsbDevice, mic: Mic): Promise<void> {
    let lastStatus = Date.now();
    try {
      while (!state.stopped) {
        // close() on timeout cancels a pending transfer; the stopped check prevents
        // an old transfer from reaching a freed decoder or the next connection.
        const remaining = TIMEOUT_MS - (Date.now() - lastStatus);
        const timeout = t('读取设备状态超时。请重新连接。', 'Reading device status timed out. Reconnect and try again.');
        if (remaining <= 0) {
          void this.stop(state, timeout);
          return;
        }
        const timer = setTimeout(() => {
          void this.stop(state, timeout);
        }, remaining);
        const result = await device.transferIn(ENDPOINT, 512).finally(() => clearTimeout(timer));
        if (state.stopped) return;
        if (result.status !== 'ok' || !result.data) throw new Error();
        const data = result.data;
        const update = JSON.parse(
          mic.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
        ) as MicUpdate;
        if (update.status) {
          lastStatus = Date.now();
          state.ready = true;
        }
        if (state.write) {
          if (update.ack === 'rejected' || update.error) {
            const error = message(update.error, t('设备拒绝了这项设置。', 'The device rejected this setting.'));
            // A rejected reply can arrive before transferOut settles. Close the
            // session rather than allowing a new command while USB is still busy.
            if (!state.write.sent) {
              void this.stop(state, error);
              return;
            }
            this.settle(state, error);
          } else {
            if (update.ack === 'ok') state.write.acked = true;
            if (update.confirmed && state.write.acked) state.write.confirmed = true;
            this.finishWrite(state);
          }
        }
        if (update.status) this.onStatus(update.status);
      }
    } catch {
      if (!state.stopped) void this.stop(state, t('无法读取设备状态。请重新连接。', 'Could not read device status. Reconnect and try again.'));
    }
  }

  private stop(state: Connection, error?: string): Promise<void> {
    if (state.closing) return state.closing;
    state.stopped = true;
    state.usb.removeEventListener('disconnect', state.unplug);
    this.settle(state, error ?? t('设备已断开，设置结果未知。', 'The device disconnected; the result is unknown.'));
    state.mic?.free();
    state.mic = undefined;
    state.closing = (async () => {
      try {
        await state.setup?.catch(() => {});
        if (state.device?.opened) await state.device.close();
      } catch {
        // A physically disconnected device may refuse to close.
      } finally {
        if (this.connection === state) {
          this.connection = undefined;
          this.onDisconnect(error);
        }
      }
    })();
    return state.closing;
  }
}
