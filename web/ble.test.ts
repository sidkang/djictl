import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { BleSession } from './ble.ts';

function deferred() {
  let done!: () => void;
  const promise = new Promise<void>(resolve => { done = resolve; });
  return { promise, done };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t: TestContext, name = 'DJI Mic Mini 2-ABC123') {
  const history: string[] = [], errors: (string | undefined)[] = [];
  const states: unknown[] = [];
  const selection = deferred(), connection = deferred();
  let chooseLater = false, openLater = false;
  let json = 'null';
  const characteristic = Object.assign(new EventTarget(), {
    value: new DataView(Uint8Array.of(99, 1, 2, 99).buffer, 1, 2),
    async startNotifications() { history.push('subscribe'); return this; },
  });
  const device = Object.assign(new EventTarget(), {
    name,
    gatt: {
      connected: false,
      async connect() {
        history.push('open');
        if (openLater) await connection.promise;
        this.connected = true;
        return this;
      },
      disconnect() { history.push('close'); this.connected = false; },
      async getPrimaryService(id: number) {
        history.push(`service:${id}`);
        return { async getCharacteristic(id: number) { history.push(`char:${id}`); return characteristic; } };
      },
    },
  });
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { bluetooth: {
    async requestDevice(options: unknown) {
      history.push('choose');
      assert.deepEqual(options, {
        filters: [{name: 'DJI Mic Mini'}, {namePrefix: 'DJI Mic Mini-'}, {name: 'DJI Mic Mini 2'}, {namePrefix: 'DJI Mic Mini 2-'}],
        optionalServices: [0xfff0],
      });
      if (chooseLater) await selection.promise;
      return device;
    },
  } } });
  const session = new BleSession(() => ({
    push: bytes => { assert.deepEqual([...bytes], [1, 2]); return json; },
    free: () => { history.push('free'); },
  }), state => states.push(state), error => errors.push(error));
  t.after(async () => {
    await session.disconnect();
    if (before) Object.defineProperty(globalThis, 'navigator', before);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  return {
    session, history, errors, states, characteristic,
    notify(value: string) { json = value; characteristic.dispatchEvent(new Event('characteristicvaluechanged')); },
    unplug() { device.gatt.connected = false; device.dispatchEvent(new Event('gattserverdisconnected')); },
    delayChoice() { chooseLater = true; return selection.done; },
    delayOpen() { openLater = true; return connection.done; },
  };
}

test('chooser runs synchronously, subscribes read-only and respects notification offsets', async t => {
  const f = fixture(t);
  const ready = f.session.connect();
  assert.deepEqual(f.history, ['choose']);
  await ready;
  assert.deepEqual(f.history, ['choose', 'open', 'service:65520', 'char:65524', 'subscribe']);
  f.notify('null');
  assert.equal(f.states.length, 0);
  f.notify('{"charging":true}');
  assert.deepEqual(f.states, [{ charging: true }]);
  f.unplug();
  f.notify('{"charging":false}');
  assert.equal(f.states.length, 1);
  assert.deepEqual(f.errors, ['蓝牙设备已断开。']);
  assert.equal(f.history.at(-1), 'free');
});

test('does not open unsupported transmitters even if returned by the chooser', async t => {
  const f = fixture(t, 'DJI Mic Mini 2S-ABC123');
  await assert.rejects(f.session.connect(), /仅支持/);
  assert.deepEqual(f.history, ['choose']);
  assert.equal(f.errors.length, 1);
  assert.doesNotMatch(f.errors[0] ?? '', /ABC123/);
});

test('timeout tears down the subscription if the transmitter never reports status', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(t);
  await f.session.connect();
  t.mock.timers.tick(8000);
  f.notify('{"charging":true}');
  assert.deepEqual(f.history.slice(-2), ['free', 'close']);
  assert.equal(f.states.length, 0);
  assert.match(f.errors[0] ?? '', /未收到/);
});

test('canceling the chooser prevents a late selection from opening the transmitter', async t => {
  const f = fixture(t);
  const finishChooser = f.delayChoice();
  const canceled = assert.rejects(f.session.connect(), /已取消/);
  await f.session.disconnect();
  await canceled;
  finishChooser();
  await flush();
  assert.deepEqual(f.history, ['choose']);
  assert.deepEqual(f.errors, [undefined]);
});

test('cancel during GATT open closes the late connection without subscribing', async t => {
  const f = fixture(t);
  const finishOpen = f.delayOpen();
  const canceled = assert.rejects(f.session.connect(), /已取消/);
  await flush();
  await f.session.disconnect();
  await canceled;
  await assert.rejects(f.session.connect(), /上一次/);
  finishOpen();
  await flush();
  assert.deepEqual(f.history, ['choose', 'open', 'choose', 'close']);
  await f.session.connect();
  assert.equal(f.history.at(-1), 'subscribe');
});

test('GATT subscription failure cleans up and keeps platform error details private', async t => {
  const f = fixture(t);
  f.characteristic.startNotifications = async () => { throw new Error('private device name or address'); };
  await assert.rejects(f.session.connect(), /无法订阅/);
  assert.deepEqual(f.history.slice(-2), ['free', 'close']);
  assert.equal(f.errors.length, 1);
  assert.doesNotMatch(f.errors[0] ?? '', /private/);
});
