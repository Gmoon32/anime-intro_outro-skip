import { DEFAULT_CONFIG } from '../types/config.ts';
import {
  MAX_SKIP_SECONDS,
  MIN_SKIP_SECONDS,
  getConfig,
  saveConfig,
} from '../utils/storage.ts';

const STATUS_DISPLAY_MS = 1500;

function requireElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required popup element: #${id}`);
  }
  return el as T;
}

async function initPopup(): Promise<void> {
  const form = requireElement<HTMLFormElement>('settings-form');
  const enabledToggle = requireElement<HTMLInputElement>('enabled-toggle');
  const autoDetectToggle = requireElement<HTMLInputElement>('auto-detect-toggle');
  const skipSecondsInput = requireElement<HTMLInputElement>('skip-seconds-input');
  const hotkeyInput = requireElement<HTMLInputElement>('hotkey-input');
  const saveStatus = requireElement<HTMLSpanElement>('save-status');

  let statusTimer: number | null = null;

  const initialConfig = await getConfig();
  enabledToggle.checked = initialConfig.enabled;
  autoDetectToggle.checked = initialConfig.autoDetect;
  skipSecondsInput.value = String(initialConfig.skipSeconds);
  hotkeyInput.value = initialConfig.hotkey;

  hotkeyInput.addEventListener('input', () => {
    hotkeyInput.value = hotkeyInput.value.trim().toLowerCase().slice(0, 1);
  });

  form.addEventListener('submit', (e: SubmitEvent) => {
    e.preventDefault();

    const parsedSeconds = Number(skipSecondsInput.value);
    const clampedSeconds = Number.isFinite(parsedSeconds)
      ? Math.min(MAX_SKIP_SECONDS, Math.max(MIN_SKIP_SECONDS, Math.round(parsedSeconds)))
      : DEFAULT_CONFIG.skipSeconds;

    const cleanHotkey =
      hotkeyInput.value.trim().toLowerCase().slice(0, 1) || DEFAULT_CONFIG.hotkey;

    void saveConfig({
      enabled: enabledToggle.checked,
      autoDetect: autoDetectToggle.checked,
      skipSeconds: clampedSeconds,
      hotkey: cleanHotkey,
    }).then((saved) => {
      enabledToggle.checked = saved.enabled;
      autoDetectToggle.checked = saved.autoDetect;
      skipSecondsInput.value = String(saved.skipSeconds);
      hotkeyInput.value = saved.hotkey;

      if (statusTimer !== null) {
        window.clearTimeout(statusTimer);
      }

      saveStatus.textContent = 'Saved!';
      saveStatus.classList.add('visible');
      statusTimer = window.setTimeout(() => {
        saveStatus.classList.remove('visible');
        statusTimer = null;
      }, STATUS_DISPLAY_MS);
    });
  });
}

void initPopup();
