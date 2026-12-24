import { t } from './i18n.ts';
import type { ToolContext } from './tools.js';
import { captureSample, DURATION_MS } from './capture.ts';

export function mountAudio(container: HTMLElement, ctx: ToolContext): () => void {
  const add = <K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, text?: string) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    parent.append(node);
    return node;
  };
  const details = add(container, 'details');
  details.className = 'audio-tool';
  add(details, 'summary', t('试听对比', 'Audio comparison'));
  const note = add(details, 'p', t(
    '每段 5 秒，仅在本页试听。首次授权可能短暂打开默认输入以识别设备，不会录制该输入。',
    '5 seconds per take, kept on this page only. The default input may open briefly for identification, without recording.',
  ));
  const available = !!navigator.mediaDevices && typeof MediaRecorder !== 'undefined';
  if (!available) note.textContent = t('此浏览器不支持录音。', 'Recording is not supported in this browser.');
  const group = add(details, 'div');
  group.className = 'takes';
  const slots = (['A', 'B'] as const).map(letter => {
    const row = add(group, 'div');
    row.className = 'take';
    add(row, 'strong', letter);
    const play = add(row, 'button');
    play.className = 'take-play';
    play.type = 'button';
    const progress = add(row, 'progress');
    progress.max = DURATION_MS;
    progress.value = 0;
    progress.setAttribute('aria-label', t(letter + ' 进度', letter + ' progress'));
    const time = add(row, 'span', '0:05');
    const button = add(row, 'button');
    button.type = 'button';
    button.className = 'take-record';
    const player = add(row, 'audio');
    player.hidden = true;
    return { letter, row, button, player, play, progress, time, url: '' };
  });
  type Slot = typeof slots[number];
  let active: AbortController | undefined;
  let recording: Slot | undefined;
  let live = false;
  const clearSlot = (slot: Slot) => {
    if (!slot.url) return;
    slot.player.pause();
    slot.player.removeAttribute('src');
    slot.player.load();
    URL.revokeObjectURL(slot.url);
    slot.url = '';
  };
  const cancel = () => {
    active?.abort();
    active = undefined;
    recording = undefined;
    slots.forEach(paint);
  };
  const clear = () => {
    slots.forEach(clearSlot);
    cancel();
    details.open = false;
  };
  const canRecord = () => available && ctx.mode() === 'device' && !!ctx.status() && !ctx.busy() && !active;
  const position = (slot: Slot, elapsed: number) => {
    slot.progress.value = elapsed;
    slot.time.textContent = '0:0' + Math.max(0, Math.ceil((DURATION_MS - elapsed) / 1000));
  };
  function paint(slot: Slot) {
    const busy = recording === slot;
    const playing = !slot.player.paused;
    slot.row.classList.toggle('recording', busy);
    slot.play.hidden = !slot.url || busy;
    slot.play.disabled = !!active;
    slot.play.classList.toggle('playing', playing);
    slot.play.setAttribute('aria-label', (playing ? t('暂停', 'Pause') : t('播放', 'Play')) + ' ' + slot.letter);
    const action = busy ? t('取消', 'Cancel') : slot.url ? t('重录', 'Retake') : t('录制', 'Record');
    slot.button.textContent = action;
    slot.button.setAttribute('aria-label', action + ' ' + slot.letter);
    if (!busy) position(slot, slot.player.ended ? 0 : slot.player.currentTime * 1000);
  }
  const update = () => {
    const next = ctx.mode() === 'device' && !!ctx.status();
    if (live && !next) clear();
    live = next;
    details.hidden = !live;
    for (const slot of slots) slot.button.disabled = recording === slot ? !!active?.signal.aborted : !canRecord();
  };
  window.addEventListener('pagehide', clear);
  for (const slot of slots) {
    paint(slot);
    slot.play.onclick = async () => {
      if (active || !slot.url) return;
      if (!slot.player.paused) return slot.player.pause();
      for (const other of slots) if (other !== slot) other.player.pause();
      try { await slot.player.play(); }
      catch { if (live && slot.url && !active) ctx.notify(t('无法播放这段录音。', 'Could not play this sample.'), true); }
    };
    for (const event of ['play', 'pause', 'ended', 'timeupdate']) {
      slot.player.addEventListener(event, () => paint(slot));
    }
    slot.button.addEventListener('click', async () => {
      if (recording === slot) { cancel(); update(); return; }
      if (!canRecord()) return;
      slots.forEach(other => other.player.pause());
      const controller = new AbortController();
      active = controller;
      recording = slot;
      slots.forEach(paint);
      slot.time.textContent = '…';
      slot.progress.value = 0;
      let timer: number | undefined;
      update();
      try {
        const blob = await captureSample({
          media: navigator.mediaDevices,
          recorder: stream => {
            const start = performance.now();
            position(slot, 0);
            timer = window.setInterval(() => position(slot, performance.now() - start), 80);
            return new MediaRecorder(stream);
          },
          timeout: (callback, ms) => {
            const timer = window.setTimeout(callback, ms);
            return () => window.clearTimeout(timer);
          },
        }, controller.signal);
        if (controller.signal.aborted || ctx.mode() !== 'device' || !ctx.status()) return;
        clearSlot(slot);
        slot.url = URL.createObjectURL(blob);
        slot.player.src = slot.url;
        slot.player.load();
      } catch (error) {
        if (!controller.signal.aborted) {
          const text = error instanceof DOMException && error.name === 'NotAllowedError'
            ? t('麦克风权限未授予，请检查浏览器站点权限。', 'Microphone access was not granted. Check the site permissions.')
            : error instanceof DOMException
              ? t('无法访问接收器音频输入。', 'Could not access the receiver audio input.')
              : error instanceof Error ? error.message : t('录音失败。', 'Recording failed.');
          ctx.notify(text, true);
        }
      } finally {
        window.clearInterval(timer);
        if (active === controller) {
          active = undefined;
          recording = undefined;
          slots.forEach(paint);
        }
        update();
      }
    });
  }
  update();
  return update;
}
