import { t } from './i18n.ts';
import type { ToolContext } from './tools.ts';
import type { Status } from './types.ts';

// Never serialize raw device strings, IDs, settings or meter readings into a report.
function identity({model, firmware}: Status['receiver'] | Status['transmitters'][number]) {
  return {
    model: model && /^DJI Mic(?: Mini)?(?: [123]S?)?$/.test(model) ? model : 'unknown',
    firmware: firmware && /^\d{2}(?:\.\d{2}){3}$/.test(firmware) ? firmware : null,
  };
}

export function report(s: Status, supported: ToolContext['supported']) {
  return {
    format: 'djictl-web/1', usb: '2ca3:4011',
    receiver: identity(s.receiver),
    transmitters: s.transmitters.map(tx => ({slot: tx.slot, ...identity(tx)})),
    // Planner checks only; this report never sends a test command.
    planner_accepts: {
      receiver_gain: supported('rx.gain', '0'),
      shared_led: supported('tx.led', 'on'),
    },
  };
}

export function mountReport(container: HTMLElement, ctx: ToolContext) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'compat-report';
  button.textContent = t('复制兼容性报告', 'Copy compatibility report');
  button.title = t('仅复制型号、固件、USB 类型及兼容性信息，不含序列号。', 'Copies model, firmware, USB type and compatibility only. No serial numbers.');
  button.addEventListener('click', async () => {
    const s = ctx.status();
    if (ctx.mode() !== 'device' || !s || ctx.busy()) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(report(s, ctx.supported.bind(ctx)), null, 2));
      ctx.notify(t('兼容性报告已复制', 'Compatibility report copied.'));
    } catch {
      ctx.notify(t('复制失败，请检查剪贴板权限。', 'Could not copy. Check clipboard access.'), true);
    }
  });
  container.append(button);
  return () => {
    button.disabled = ctx.mode() !== 'device' || !ctx.status() || ctx.busy();
  };
}
