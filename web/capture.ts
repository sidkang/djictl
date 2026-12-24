import { t } from './i18n.ts';

// Chromium may decorate CoreAudio names with the USB VID:PID or an input prefix.
function isReceiverLabel(label: string): boolean {
  const name = label.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const usb = name.match(/\(([0-9a-f]{4}:[0-9a-f]{4})\)$/i);
  if (usb) return usb[1].toLowerCase() === '2ca3:4011';
  const bare = name.replace(/^(?:microphone|麦克风)\s*\((.+)\)$/i, '$1');
  return /^(?:DJI )?Wireless Mic Rx(?: \(DJI Technology Co\.,? Ltd\.?\))?$/i.test(bare);
}
export const DURATION_MS = 5000;

interface AudioDeps {
  media: Pick<MediaDevices, 'enumerateDevices' | 'getUserMedia'>;
  recorder(stream: MediaStream): MediaRecorder;
  timeout(callback: () => void, ms: number): () => void;
}

const stopTracks = (stream: MediaStream) => stream.getTracks().forEach(track => track.stop());

function receiver(inputs: MediaDeviceInfo[]): string | undefined {
  const ids = new Set(inputs.filter(device => device.kind === 'audioinput' && isReceiverLabel(device.label)
    && device.deviceId && device.deviceId !== 'default' && device.deviceId !== 'communications')
    .map(device => device.deviceId));
  if (ids.size > 1) throw new Error(t('发现多个 Wireless Mic Rx 输入，请只连接一个。', 'Multiple Wireless Mic Rx inputs found. Connect only one.'));
  return ids.values().next().value;
}

/** Capture nothing from an unspecified input; permission discovery never creates a recorder. */
export async function captureSample(deps: AudioDeps, signal: AbortSignal): Promise<Blob> {
  const { media } = deps;
  let devices = await media.enumerateDevices();
  signal.throwIfAborted();
  let id = receiver(devices);
  const inputs = devices.filter(device => device.kind === 'audioinput');
  if (!id && (!inputs.length || inputs.some(device => !device.label))) {
    // Browser privacy can hide labels until any audio stream is live. The UI
    // discloses this temporary, unrecorded permission probe before the click.
    const probe = await media.getUserMedia({ audio: true });
    const stopProbe = () => stopTracks(probe);
    try {
      signal.throwIfAborted();
      signal.addEventListener('abort', stopProbe, { once: true });
      devices = await media.enumerateDevices();
      signal.throwIfAborted();
      id = receiver(devices);
    } finally {
      signal.removeEventListener('abort', stopProbe);
      stopProbe();
    }
  }
  if (!id) throw new Error(t('未找到 Wireless Mic Rx 音频输入。请检查系统声音输入和 Chrome 麦克风权限，然后重试。', 'Wireless Mic Rx input not found. Check system sound inputs and Chrome microphone permissions, then retry.'));
  signal.throwIfAborted();
  const stream = await media.getUserMedia({ audio: {
    deviceId: { exact: id }, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
  } });
  try {
    signal.throwIfAborted();
    const tracks = stream.getAudioTracks();
    if (tracks.length !== 1 || tracks[0].getSettings().deviceId !== id || tracks[0].readyState !== 'live') {
      throw new Error(t('浏览器未打开指定的接收器输入。', 'The browser did not open the selected receiver input.'));
    }
    const recorder = deps.recorder(stream);
    return await new Promise<Blob>((resolve, reject) => {
      const chunks: Blob[] = [];
      let deadline = false;
      let finished = false;
      let untimer = () => {};
      let unguard = () => {};
      const cleanup = () => {
        untimer();
        unguard();
        signal.removeEventListener('abort', abort);
        tracks[0].removeEventListener('ended', ended);
        recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      };
      const fail = (error: unknown) => {
        if (finished) return;
        finished = true;
        cleanup();
        try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* Already stopped. */ }
        reject(error);
      };
      const abort = () => fail(signal.reason);
      const ended = () => fail(new Error(t('录音输入已断开。', 'The recording input disconnected.')));
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = () => fail(new Error(t('录音失败。', 'Recording failed.')));
      recorder.onstop = () => {
        if (!deadline || !chunks.length) {
          fail(new Error(t('录音未完成或没有音频。', 'Recording ended early or produced no audio.')));
          return;
        }
        finished = true;
        cleanup();
        resolve(new Blob(chunks, { type: recorder.mimeType || chunks[0].type }));
      };
      signal.addEventListener('abort', abort, { once: true });
      tracks[0].addEventListener('ended', ended, { once: true });
      try {
        recorder.start();
        untimer = deps.timeout(() => {
          deadline = true;
          try { recorder.stop(); } catch (error) { fail(error); }
          finally { stopTracks(stream); }
          // Never keep the UI waiting for a recorder that fails to emit stop.
          if (!finished) unguard = deps.timeout(() => fail(new Error(t('无法完成录音。', 'Could not finish the recording.'))), 2000);
        }, DURATION_MS);
      } catch (error) { fail(error); }
    });
  } finally {
    stopTracks(stream);
  }
}
