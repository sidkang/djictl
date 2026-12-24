import { t } from './i18n.ts';
import type { ToolContext } from './tools.js';
import { formatProfiles, parseProfiles, planProfile, readSettings, validName, type Profiles } from './profile-data.ts';

const storageKey = 'djictl-profiles';

export function mountProfiles(container: HTMLElement, ctx: ToolContext): () => void {
  const root = document.createElement('div');
  root.className = 'profile-tool';
  root.hidden = true;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'btn secondary toolbar-btn profile-trigger';
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-haspopup', 'true');
  trigger.setAttribute('aria-controls', 'profile-popover');

  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('width', '14');
  icon.setAttribute('height', '14');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '1.5');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  const iconPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  iconPath.setAttribute('d', 'M2.5 4h11M2.5 8h11M2.5 12h11M5.5 2.5v3M10.5 6.5v3M6.5 10.5v3');
  icon.append(iconPath);

  const triggerLabel = document.createElement('span');
  triggerLabel.className = 'profile-trigger-label';
  triggerLabel.textContent = t('预设', 'Profiles');

  const countBadge = document.createElement('span');
  countBadge.className = 'profile-count';
  countBadge.hidden = true;

  const chevron = document.createElement('span');
  chevron.className = 'profile-chevron';
  chevron.setAttribute('aria-hidden', 'true');

  trigger.append(icon, triggerLabel, countBadge, chevron);

  const popover = document.createElement('div');
  popover.id = 'profile-popover';
  popover.className = 'profile-popover';
  popover.setAttribute('role', 'region');
  popover.setAttribute('aria-label', t('预设管理', 'Profiles'));
  popover.hidden = true;

  const errorBanner = document.createElement('p');
  errorBanner.className = 'profile-error';
  errorBanner.hidden = true;

  const savedSection = document.createElement('div');
  savedSection.className = 'profile-section';
  const selectLabel = document.createElement('label');
  selectLabel.className = 'profile-label';
  selectLabel.htmlFor = 'profile-select';
  selectLabel.textContent = t('已保存预设', 'Saved profiles');

  const selectWrap = document.createElement('div');
  selectWrap.className = 'select-wrap profile-select-wrap';
  const select = document.createElement('select');
  select.id = 'profile-select';
  select.setAttribute('aria-label', t('选择预设', 'Choose profile'));
  selectWrap.append(select);

  const button = (text: string, variant: 'primary' | 'secondary' | 'danger-ghost' | 'io') => {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = variant === 'io' ? 'btn profile-io-btn' : `btn ${variant} profile-btn`;
    node.textContent = text;
    return node;
  };
  const apply = button(t('应用预设', 'Apply'), 'primary');
  const remove = button(t('删除', 'Delete'), 'danger-ghost');
  const actionsRow = document.createElement('div');
  actionsRow.className = 'profile-actions-row';
  actionsRow.append(apply, remove);
  savedSection.append(selectLabel, selectWrap, actionsRow);

  const saveSection = document.createElement('div');
  saveSection.className = 'profile-section';
  const nameLabel = document.createElement('label');
  nameLabel.className = 'profile-label';
  nameLabel.htmlFor = 'profile-name';
  nameLabel.textContent = t('保存接收器与发射器共享设置', 'Save receiver and shared transmitter settings');
  const name = document.createElement('input');
  name.id = 'profile-name';
  name.type = 'text';
  name.placeholder = t('输入预设名称', 'Profile name');
  name.setAttribute('aria-label', name.placeholder);
  name.maxLength = 64;
  name.autocomplete = 'off';
  name.spellcheck = false;
  const save = button(t('保存', 'Save'), 'secondary');
  const saveRow = document.createElement('div');
  saveRow.className = 'profile-save-row';
  saveRow.append(name, save);
  saveSection.append(nameLabel, saveRow);

  const footer = document.createElement('div');
  footer.className = 'profile-footer';
  const read = button(t('导入 TOML', 'Import TOML'), 'io');
  const download = button(t('导出 TOML', 'Export TOML'), 'io');
  const file = document.createElement('input');
  file.type = 'file';
  file.accept = '.toml';
  file.hidden = true;
  footer.append(read, download, file);

  popover.append(errorBanner, savedSection, saveSection, footer);
  root.append(trigger, popover);
  container.append(root);

  let profiles: Profiles = new Map();
  let available = true;
  let pending = false;
  let open = false;

  const setOpen = (next: boolean) => {
    if (open === next) return;
    open = next;
    popover.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    root.classList.toggle('is-open', open);
  };

  trigger.addEventListener('click', () => setOpen(!open));
  document.addEventListener('pointerdown', event => {
    if (open && event.target instanceof Node && !root.contains(event.target)) setOpen(false);
  });
  document.addEventListener('keydown', event => {
    if (!open || event.key !== 'Escape') return;
    event.stopPropagation();
    setOpen(false);
    trigger.focus();
  });

  const load = () => parseProfiles(window.localStorage.getItem(storageKey) ?? '');
  const notifyError = (error: unknown) => ctx.notify(error instanceof Error ? error.message : t('无法访问预设。', 'Could not access profiles.'), true);
  const active = () => ctx.mode() === 'device' && !!ctx.status();
  const update = () => {
    const visible = active();
    if (!visible && open) setOpen(false);
    root.hidden = !visible;
    const disabled = !available || !visible || pending || ctx.busy();
    select.disabled = disabled || profiles.size === 0;
    save.disabled = disabled;
    name.disabled = disabled;
    apply.disabled = disabled || !select.value;
    remove.disabled = apply.disabled;
    read.disabled = disabled;
    download.disabled = disabled || profiles.size === 0;
  };
  const refresh = (selected = select.value) => {
    const placeholder = profiles.size
      ? t('选择预设…', 'Choose a profile…')
      : t('暂无已保存预设', 'No saved profiles');
    select.replaceChildren(new Option(placeholder, ''));
    for (const key of profiles.keys()) select.add(new Option(key, key));
    select.value = profiles.has(selected) ? selected : '';
    countBadge.textContent = String(profiles.size);
    countBadge.hidden = profiles.size === 0;
    update();
  };
  const persist = (next: Profiles, selected?: string) => {
    const text = formatProfiles(next);
    parseProfiles(text); // Never persist a snapshot the CLI subset cannot read back.
    window.localStorage.setItem(storageKey, text);
    profiles = next;
    refresh(selected);
  };
  try {
    profiles = load();
  } catch {
    available = false;
    errorBanner.textContent = t('无法读取浏览器中的预设。', 'Could not read saved browser profiles.');
    errorBanner.hidden = false;
  }
  refresh();
  window.addEventListener('storage', event => {
    if (event.key !== storageKey && event.key !== null) return;
    try {
      profiles = load();
      available = true;
      errorBanner.hidden = true;
      refresh();
    } catch (e) {
      available = false;
      update();
      if (active()) notifyError(e);
    }
  });
  select.addEventListener('change', update);
  name.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !save.disabled) {
      event.preventDefault();
      save.click();
    }
  });
  save.addEventListener('click', () => {
    const status = ctx.status();
    if (save.disabled || !status) return;
    try {
      const label = name.value.trim();
      if (!validName.test(label)) throw new Error(t('名称只能包含字母、数字、下划线和连字符。', 'Use letters, numbers, underscores or hyphens in the name.'));
      const next = load();
      if (next.has(label)) throw new Error(t('该预设已存在，请使用其他名称。', 'That profile already exists. Choose another name.'));
      next.set(label, readSettings(status));
      persist(next, label);
      name.value = '';
      ctx.notify(t(`已保存「${label}」。`, `Saved “${label}”.`));
    } catch (e) { notifyError(e); }
  });
  apply.addEventListener('click', async () => {
    const status = ctx.status();
    const label = select.value;
    const profile = profiles.get(label);
    if (apply.disabled || !status || !profile) return;
    try {
      const changes = planProfile(status, profile, ctx.supported);
      if (!Object.keys(changes).length) {
        setOpen(false);
        ctx.notify(t('设备已使用此预设。', 'The device already matches this profile.'));
        return;
      }
      pending = true;
      update();
      await ctx.apply(changes);
      if (active()) {
        setOpen(false);
        ctx.notify(t(`已应用「${label}」。`, `Applied “${label}”.`));
      }
    } catch (e) {
      if (active()) notifyError(e);
    } finally {
      pending = false;
      update();
    }
  });
  remove.addEventListener('click', () => {
    const label = select.value;
    if (remove.disabled || !window.confirm(t(`删除预设「${label}」？`, `Delete the profile “${label}”?`))) return;
    try {
      const next = load();
      next.delete(label);
      persist(next, '');
    } catch (e) { notifyError(e); }
  });
  read.addEventListener('click', () => { if (!read.disabled) file.click(); });
  file.addEventListener('change', async () => {
    const picked = file.files?.[0];
    file.value = '';
    if (!picked || read.disabled) return;
    try {
      if (picked.size > 1024 * 1024) throw new Error(t('预设文件过大。', 'The profile file is too large.'));
      const imported = parseProfiles(await picked.text());
      if (read.disabled || !active()) return;
      if (!imported.size) throw new Error(t('文件中没有预设。', 'No profiles found in the file.'));
      const next = load();
      for (const [label, profile] of imported) {
        if (next.has(label)) throw new Error(t(`名称「${label}」已存在，未导入。`, `“${label}” already exists; nothing was imported.`));
        next.set(label, profile);
      }
      persist(next);
      ctx.notify(t('预设已导入，设备设置未更改。', 'Profiles imported. Device settings were not changed.'));
    } catch (e) { notifyError(e); }
  });
  download.addEventListener('click', () => {
    if (download.disabled) return;
    const url = URL.createObjectURL(new Blob([formatProfiles(profiles)], { type: 'application/toml' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'profiles.toml';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  return update;
}
