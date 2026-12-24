type Language = 'zh-CN' | 'en';

const storageKey = 'djictl-language';

function detectLanguage(): Language {
  if (typeof window === 'undefined') return 'zh-CN';
  try {
    const preferred = window.localStorage.getItem(storageKey);
    if (preferred === 'zh-CN' || preferred === 'en') return preferred;
  } catch {
    // Storage may be unavailable; browser locale still works.
  }
  return window.navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

export const language = detectLanguage();

export function t(zh: string, en: string): string {
  return language === 'zh-CN' ? zh : en;
}

export function changeLanguage(value: string): void {
  if (value !== 'zh-CN' && value !== 'en') return;
  if (value === language) return;
  try {
    window.localStorage.setItem(storageKey, value);
  } catch {
    return;
  }
  window.location.reload();
}
