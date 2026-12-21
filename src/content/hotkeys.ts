import type { SkipConfig } from '../types/config.ts';
import type { SkipSegment } from '../types/segment.ts';
import { hasUndoState, isSupportedPage, skipSegmentOrBy, undo } from './player.ts';

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  if (target.isContentEditable) {
    return true;
  }

  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export interface HotkeyOptions {
  getConfig: () => SkipConfig;
  getActiveSegment: () => SkipSegment | null;
  onToast: (message: string) => void;
  onAfterSkip?: (segment: SkipSegment | null) => void;
  onAfterUndo?: () => void;
  isActive?: () => boolean;
}

export function registerHotkeys(options: HotkeyOptions): () => void {
  const handleKeyDown = (e: KeyboardEvent): void => {
    const config = options.getConfig();
    if (!config.enabled) {
      return;
    }

    if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) {
      return;
    }

    if (isEditableTarget(e.target) || e.composedPath?.().some(isEditableTarget)) {
      return;
    }

    const pressed = e.key.toLowerCase();
    const configuredHotkey = config.hotkey.trim().toLowerCase();
    if (pressed !== 'z' && pressed !== configuredHotkey) return;
    if (!(options.isActive ? options.isActive() : isSupportedPage())) return;

    if (configuredHotkey.length > 0 && pressed === configuredHotkey) {
      const segment = options.getActiveSegment();
      const message = skipSegmentOrBy(segment, config.skipSeconds);
      if (message) {
        e.preventDefault();
        e.stopPropagation();
        options.onAfterSkip?.(segment);
        options.onToast(message);
      }
      return;
    }

    if (pressed === 'z' && hasUndoState()) {
      if (undo()) {
        e.preventDefault();
        e.stopPropagation();
        options.onAfterUndo?.();
        options.onToast('Reverted to previous timestamp');
      }
    }
  };

  window.addEventListener('keydown', handleKeyDown, true);
  return () => {
    window.removeEventListener('keydown', handleKeyDown, true);
  };
}
