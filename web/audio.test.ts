import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureSample } from './capture.ts';

function track(id: string) {
  const state = Object.assign(new EventTarget(), {
    readyState: 'live', getSettings: () => ({ deviceId: id }),
    stop() { this.readyState = 'ended'; },
  });
  const stream = { getTracks: () => [state], getAudioTracks: () => [state] } as unknown as MediaStream;
  return { stream, state };
}
const device = (label: string, deviceId: string) => ({ kind: 'audioinput', label, deviceId }) as MediaDeviceInfo;
const expected = { audio: {
  deviceId: { exact: 'rx' }, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
} };
function fixture(inputs = [device('Wireless Mic Rx', 'rx')]) {
  const probe = track('laptop'), selected = track('rx');
  const calls: MediaStreamConstraints[] = [];
  let enumerations = 0;
  let timer: (() => void) | undefined;
  let started = 0;
  const deps = {
    media: {
      async enumerateDevices() {
        ++enumerations;
        return inputs[0]?.label === '' && enumerations > 1 ? [device('Wireless Mic Rx', 'rx')] : inputs;
      },
      async getUserMedia(c: MediaStreamConstraints) {
        calls.push(c);
        if (c.audio === true) return probe.stream;
        assert.equal(probe.state.readyState, inputs[0]?.label === '' ? 'ended' : 'live');
        return selected.stream;
      },
    },
    recorder(stream: MediaStream) {
      assert.equal(stream, selected.stream);
      const r = {
        state: 'inactive', mimeType: 'audio/webm', onstop: null, ondataavailable: null, onerror: null,
        start() { ++started; this.state = 'recording'; },
        stop() {
          this.state = 'inactive';
          const self = this as unknown as MediaRecorder;
          self.ondataavailable?.({ data: new Blob(['mock']) } as BlobEvent);
          self.onstop?.(new Event('stop'));
        },
      };
      return r as unknown as MediaRecorder;
    },
    timeout(callback: () => void, ms: number) {
      assert.equal(ms, 5000);
      timer = callback;
      return () => { timer = undefined; };
    },
  };
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  return { deps, calls, probe, selected, flush, finish: () => timer?.(), started: () => started };
}

test('only the exact receiver is recorded (not the default alias); releases after 5s', async () => {
  const f = fixture([device('Wireless Mic Rx', 'default'), device('Wireless Mic Rx', 'rx')]);
  const pending = captureSample(f.deps, new AbortController().signal);
  await f.flush();
  assert.deepEqual(f.calls, [expected]);
  assert.equal(f.started(), 1);
  assert.equal(f.selected.state.readyState, 'live');
  f.finish();
  assert.equal(await (await pending).text(), 'mock');
  assert.equal(f.selected.state.readyState, 'ended');
});

test('Chrome USB suffix and localized receiver labels select only the physical input', async () => {
  for (const label of ['Wireless Mic Rx (2ca3:4011)', '麦克风 (Wireless Mic Rx) (2CA3:4011)', ' Microphone (Wireless  Mic RX) ']) {
    const f = fixture([device(`Default - ${label}`, 'default'), device('Built-in Microphone', 'internal'), device(label, 'rx')]);
    const pending = captureSample(f.deps, new AbortController().signal);
    await f.flush();
    assert.deepEqual(f.calls, [expected]);
    f.finish();
    await pending;
  }
});

test('wrong USB product, aliases and virtual loopbacks are not recording sources', async () => {
  const f = fixture([device('Wireless Mic Rx (1234:abcd)', 'other'), device('Wireless Mic Rx (2ca3:4011)', 'default'), device('Virtual Wireless Mic Rx', 'virtual')]);
  await assert.rejects(captureSample(f.deps, new AbortController().signal), /Wireless Mic Rx/);
  assert.deepEqual(f.calls, []);
});

test('permission discovery does not create a recorder for the default input', async () => {
  const f = fixture([device('', '')]);
  const pending = captureSample(f.deps, new AbortController().signal);
  await f.flush();
  assert.deepEqual(f.calls, [{ audio: true }, expected]);
  assert.equal(f.probe.state.readyState, 'ended');
  assert.equal(f.started(), 1);
  f.finish();
  await pending;
});

test('missing or ambiguous named receiver fails closed', async () => {
  for (const inputs of [[device('Mac microphone', 'laptop')], [device('Wireless Mic Rx', 'rx'), device('Wireless Mic Rx', 'rx2')]]) {
    const f = fixture(inputs);
    await assert.rejects(captureSample(f.deps, new AbortController().signal), /Wireless Mic Rx/);
    assert.deepEqual(f.calls, []);
  }
});

test('cancellation before permission resolves stops the late stream without recording', async () => {
  const f = fixture([device('', '')]);
  let grant!: (stream: MediaStream) => void;
  f.deps.media.getUserMedia = () => new Promise(resolve => { grant = resolve; });
  const controller = new AbortController();
  const pending = captureSample(f.deps, controller.signal);
  await f.flush();
  controller.abort();
  grant(f.probe.stream);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(f.started(), 0);
  assert.equal(f.probe.state.readyState, 'ended');
});

test('unexpected selected input is released without recording', async () => {
  const f = fixture();
  f.deps.media.getUserMedia = async () => f.probe.stream;
  await assert.rejects(captureSample(f.deps, new AbortController().signal), /指定的接收器|selected receiver/);
  assert.equal(f.probe.state.readyState, 'ended');
  assert.equal(f.started(), 0);
});

test('disconnect aborts capture and releases the selected track', async () => {
  const f = fixture();
  const controller = new AbortController();
  const pending = captureSample(f.deps, controller.signal);
  await f.flush();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(f.selected.state.readyState, 'ended');
});
