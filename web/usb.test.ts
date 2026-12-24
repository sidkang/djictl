import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Session } from './usb.ts';
import type { Mic, MicUpdate, Status } from './types.ts';

const snapshot: Status = {
  gain_db: 0,
  stereo: false,
  tx_mask: 0,
  transmitters: [],
  receiver: {
    model: null,
    firmware: null,
    monitoring_gain_db: null,
    channel_mode: 0,
    noise_cancellation: 'off',
    auto_off: false,
    safety_track: false,
    clipping_control: null,
    plug_free_external_speaker: null,
    attached_over_usb: true,
  },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function fixture(
  t: TestContext,
  options: { chooseLater?: boolean; writeLater?: boolean; configured?: boolean; missingInterface?: boolean; busy?: boolean } = {},
) {
  const history: string[] = [];
  const chooser = deferred<typeof device>();
  const output = deferred<{ status: string; bytesWritten: number }>();
  const statuses: Status[] = [];
  const disconnects: (string | undefined)[] = [];
  const updates: MicUpdate[] = [];
  let input: ReturnType<typeof deferred<{ status: string; data: DataView }>> | undefined;
  type Listener = (event: { device: typeof device }) => void;
  const listeners = new Map<string, Set<Listener>>();
  let active = false;
  const device = {
    vendorId: 0x2ca3,
    productId: 0x4011,
    opened: false,
    get configuration() {
      if (options.configured === false && !history.includes('config 1')) return null;
      if (options.missingInterface) return { interfaces: [] };
      return {
        interfaces: [{
          interfaceNumber: 6,
          alternate: {
            interfaceClass: 0xff,
            endpoints: [
              { endpointNumber: 6, direction: 'in', type: 'bulk' },
              { endpointNumber: 6, direction: 'out', type: 'bulk' },
            ],
          },
        }],
      };
    },
    async selectConfiguration(value: number) { history.push('config ' + value); },
    async open() {
      history.push('open');
      this.opened = true;
    },
    async claimInterface(index: number) {
      history.push(`claim ${index}`);
      if (options.busy) throw new Error('busy');
    },
    async close() {
      history.push('close');
      this.opened = false;
      input?.resolve({ status: 'stall', data: new DataView(new ArrayBuffer(0)) });
    },
    transferIn(endpoint: number, length: number) {
      assert.equal(endpoint, 6);
      assert.equal(length, 512);
      input = deferred();
      return input.promise;
    },
    async transferOut(endpoint: number, bytes: Uint8Array) {
      history.push(`write ${endpoint}`);
      assert.deepEqual([...bytes], [4, 5, 6]);
      return options.writeLater ? output.promise : { status: 'ok', bytesWritten: bytes.length };
    },
  };
  let discover = (): Promise<typeof device[]> => Promise.resolve([]);
  const usb = {
    getDevices() { return discover(); },
    requestDevice(filter: unknown) {
      history.push('choose');
      assert.deepEqual(filter, { filters: [{ vendorId: 0x2ca3, productId: 0x4011 }] });
      return options.chooseLater ? chooser.promise : Promise.resolve(device);
    },
    addEventListener(type: string, fn: Listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: Listener) {
      listeners.get(type)?.delete(fn);
    },
  };
  const mic: Mic = {
    push(bytes) {
      assert.equal(active, true);
      assert.deepEqual([...bytes], [89, 90], 'uses the DataView offset and length');
      return JSON.stringify(updates.shift());
    },
    prepare(key, value, seq) {
      assert.equal(active, true);
      assert.equal(key, 'rx.gain');
      assert.ok(Number.isInteger(seq) && seq >= 0 && seq <= 65535);
      return value === '0' ? new Uint8Array() : new Uint8Array([4, 5, 6]);
    },
    cancel() {
      history.push('cancel');
    },
    supported(key) {
      return active && key === 'rx.gain';
    },
    free() {
      assert.equal(active, true);
      active = false;
      history.push('free');
    },
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { usb } });
  const session = new Session(
    () => {
      active = true;
      return mic;
    },
    (status) => statuses.push(status),
    (error) => disconnects.push(error),
  );
  t.after(async () => {
    await session.disconnect();
    if (before) Object.defineProperty(globalThis, 'navigator', before);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  async function receive(payload: MicUpdate) {
    assert.ok(input, 'reader is ready');
    updates.push(payload);
    input.resolve({ status: 'ok', data: new DataView(Uint8Array.of(88, 89, 90, 91).buffer, 1, 2) });
    await flush();
  }
  const hotplug = (type: 'connect' | 'disconnect', receiver = device) => {
    for (const fn of listeners.get(type) ?? []) fn({ device: receiver });
  };
  return {
    session,
    device,
    hotplug,
    discovery: (get: () => Promise<typeof device[]>) => { discover = get; },
    startAuto: (canStart: () => boolean, onStart: () => void) => {
      const stop = session.startAuto(canStart, onStart);
      t.after(stop);
      return stop;
    },
    history,
    statuses,
    disconnects,
    receive,
    output,
    choose: () => chooser.resolve(device),
    unplug: () => hotplug('disconnect'),
  };
}

test('chooser runs synchronously; only the control interface opens; no-op sends nothing', async (t) => {
  const { session, history, statuses, receive } = fixture(t);
  const connecting = session.connect();
  assert.deepEqual(history, ['choose']);
  await connecting;
  assert.deepEqual(history, ['choose', 'open', 'claim 6']);
  assert.equal(session.supported('rx.gain', '6'), false);
  await receive({ status: snapshot });
  assert.deepEqual(statuses, [snapshot]);
  assert.equal(session.supported('rx.gain', '6'), true);
  await session.set('rx.gain', '0');
  assert.deepEqual(history, ['choose', 'open', 'claim 6']);
  await session.disconnect();
  assert.deepEqual(history.slice(-2), ['free', 'close']);
});

test('selects configuration 1 only when unconfigured', async (t) => {
  const { session, history } = fixture(t, { configured: false });
  await session.connect();
  assert.deepEqual(history, ['choose', 'open', 'config 1', 'claim 6']);
});

test('connection failure reaches the UI instead of silently resetting it', async (t) => {
  const { session, disconnects } = fixture(t, { busy: true });
  await assert.rejects(session.connect(), /接口 6/);
  assert.match(disconnects[0] ?? '', /接口 6.*busy/);
});

test('configuration is never changed or claimed if control endpoints are absent', async (t) => {
  const { session, history } = fixture(t, { missingInterface: true });
  await assert.rejects(session.connect(), /没有受支持的控制接口/);
  assert.deepEqual(history, ['choose', 'open', 'close']);
});

test('cancelling the chooser prevents a late selection from opening the device', async (t) => {
  const { session, history, choose } = fixture(t, { chooseLater: true });
  const promise = assert.rejects(session.connect(), /连接已取消/);
  await session.disconnect();
  choose();
  await promise;
  assert.deepEqual(history, ['choose']);
});

test('serial writes require ACK, fresh confirmation and completed transferOut', async (t) => {
  const { session, receive, history, output } = fixture(t, { writeLater: true });
  await session.connect();
  await receive({ status: snapshot });
  let finished = false;
  const write = session.set('rx.gain', '6').then(() => {
    finished = true;
  });
  await assert.rejects(session.set('rx.gain', '6'), /请等待/);
  await receive({ confirmed: true });
  assert.equal(finished, false);
  output.resolve({ status: 'ok', bytesWritten: 3 });
  await receive({ ack: 'ok' });
  assert.equal(finished, false);
  await receive({ status: { ...snapshot, gain_db: 6 }, confirmed: true });
  await write;
  assert.equal(finished, true);
  assert.equal(history.filter((entry) => entry === 'write 6').length, 1);
});

test('disconnect rejects a pending write and does not read through the freed core', async (t) => {
  const { session, receive, unplug, disconnects, history } = fixture(t, { writeLater: true });
  await session.connect();
  await receive({ status: snapshot });
  const rejected = assert.rejects(session.set('rx.gain', '6'), /USB 设备已断开/);
  unplug();
  await rejected;
  await flush();
  assert.deepEqual(disconnects, ['USB 设备已断开。']);
  assert.deepEqual(history.slice(-3), ['cancel', 'free', 'close']);
});

test('write timeout closes without retry and marks the result unknown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { session, receive, history } = fixture(t, { writeLater: true });
  await session.connect();
  await receive({ status: snapshot });
  const rejected = assert.rejects(session.set('rx.gain', '6'), /设置结果未知/);
  t.mock.timers.tick(1000);
  await receive({ status: snapshot });
  t.mock.timers.tick(4000);
  await rejected;
  await flush();
  assert.equal(history.filter((entry) => entry === 'write 6').length, 1);
  assert.equal(history.at(-1), 'close');
});

test('automatic discovery only opens a single authorized receiver without choosing or writing', async (t) => {
  const { device, discovery, startAuto, history, statuses, receive } = fixture(t);
  discovery(async () => [device, { ...device, productId: 0xffff }]);
  startAuto(() => true, () => history.push('auto start'));
  await flush();
  assert.deepEqual(history, ['auto start', 'open', 'claim 6']);
  await receive({ status: snapshot });
  assert.deepEqual(statuses, [snapshot]);
});

test('automatic hotplug skips multiple receivers and honors suppression after manual disconnect', async (t) => {
  const { session, device, hotplug, discovery, startAuto, history } = fixture(t);
  discovery(async () => [device, { ...device }]);
  let allow = true;
  startAuto(() => allow, () => history.push('auto start'));
  await flush();
  assert.deepEqual(history, []);
  discovery(async () => [device]);
  hotplug('disconnect', { ...device });
  await flush();
  assert.deepEqual(history, ['auto start', 'open', 'claim 6']);
  allow = false;
  await session.disconnect();
  hotplug('connect');
  await flush();
  assert.deepEqual(history, ['auto start', 'open', 'claim 6', 'free', 'close']);
});

test('manual connection wins even if it finishes before pending auto discovery', async (t) => {
  const { session, device, discovery, startAuto, history } = fixture(t);
  const pending = deferred<typeof device[]>();
  discovery(() => pending.promise);
  startAuto(() => true, () => history.push('auto start'));
  await session.connect();
  await session.disconnect();
  pending.resolve([device]);
  await flush();
  assert.deepEqual(history, ['choose', 'open', 'claim 6', 'free', 'close']);
});

test('pending discovery rechecks UI eligibility and unsubscribe invalidates later scans', async (t) => {
  const { device, discovery, startAuto, hotplug, history } = fixture(t);
  const pending = deferred<typeof device[]>();
  discovery(() => pending.promise);
  let allow = true;
  const stop = startAuto(() => allow, () => history.push('auto start'));
  allow = false;
  pending.resolve([device]);
  await flush();
  assert.deepEqual(history, []);
  allow = true;
  const later = deferred<typeof device[]>();
  discovery(() => later.promise);
  hotplug('connect');
  stop();
  later.resolve([device]);
  hotplug('connect');
  await flush();
  assert.deepEqual(history, []);
});

test('auto connection errors are surfaced once without retry or USB reconfiguration', async (t) => {
  const { device, discovery, startAuto, history, disconnects } = fixture(t, { configured: false });
  discovery(async () => [device]);
  startAuto(() => true, () => history.push('auto start'));
  await flush();
  await flush();
  assert.deepEqual(history, ['auto start', 'open', 'close']);
  assert.match(disconnects[0] ?? '', /没有受支持的控制接口/);
  assert.equal(disconnects.length, 1);
});
