import { DEFAULT_CONFIG, type SkipConfig } from '../types/config.ts';

export const MIN_SKIP_SECONDS = 5;
export const MAX_SKIP_SECONDS = 300;

export function sanitizeConfig(partial: Partial<SkipConfig> | undefined): SkipConfig {
  const rawSeconds = partial?.skipSeconds;
  const skipSeconds =
    typeof rawSeconds === 'number' && Number.isFinite(rawSeconds)
      ? Math.min(MAX_SKIP_SECONDS, Math.max(MIN_SKIP_SECONDS, Math.round(rawSeconds)))
      : DEFAULT_CONFIG.skipSeconds;

  const rawHotkey = partial?.hotkey;
  const normalizedHotkey =
    typeof rawHotkey === 'string' ? rawHotkey.trim().toLowerCase().slice(0, 1) : '';
  const hotkey = normalizedHotkey.length === 1 ? normalizedHotkey : DEFAULT_CONFIG.hotkey;

  const enabled =
    typeof partial?.enabled === 'boolean' ? partial.enabled : DEFAULT_CONFIG.enabled;

  const autoDetect =
    typeof partial?.autoDetect === 'boolean'
      ? partial.autoDetect
      : DEFAULT_CONFIG.autoDetect;

  return {
    skipSeconds,
    hotkey,
    enabled,
    autoDetect,
  };
}

export async function getConfig(): Promise<SkipConfig> {
  const stored = (await chrome.storage.sync.get(DEFAULT_CONFIG)) as Partial<SkipConfig>;
  return sanitizeConfig(stored);
}

export async function saveConfig(partial: Partial<SkipConfig>): Promise<SkipConfig> {
  const current = await getConfig();
  const next = sanitizeConfig({ ...current, ...partial });
  await chrome.storage.sync.set(next);
  return next;
}

export function onConfigChange(cb: (config: SkipConfig) => void): () => void {
  const listener = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ): void => {
    if (areaName !== 'sync') {
      return;
    }

    const hasRelevantKey =
      'skipSeconds' in changes ||
      'hotkey' in changes ||
      'enabled' in changes ||
      'autoDetect' in changes;
    if (!hasRelevantKey) {
      return;
    }

    void getConfig().then((config) => {
      cb(config);
    });
  };

  chrome.storage.onChanged.addListener(listener);
  return () => {
    chrome.storage.onChanged.removeListener(listener);
  };
}
