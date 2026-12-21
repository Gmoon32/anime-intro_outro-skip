import type { SkipConfig } from '../types/config.ts';
import type { SkipSegment } from '../types/segment.ts';
import { isPlayingAd, type PlayerMode, type PlayerTarget } from './player.ts';

const HOST_ID = 'anime-skip-host';
const TOAST_DURATION_MS = 1600;
const GENERIC_IDLE_HIDE_MS = 2500;

interface UIState {
  host: HTMLDivElement;
  player: HTMLElement;
  video: HTMLVideoElement;
  mode: PlayerMode;
  button: HTMLButtonElement;
  toast: HTMLDivElement;
  observer: MutationObserver | null;
  toastTimer: number | null;
  idleTimer: number | null;
  genericActive: boolean;
  hoveringHost: boolean;
  toastVisible: boolean;
  modifiedPlayerPosition: boolean;
  previousInlinePosition: string;
  config: SkipConfig;
  activeSegment: SkipSegment | null;
  cleanupListeners: () => void;
}

let uiState: UIState | null = null;

function formatButtonDescription(config: SkipConfig, activeSegment: SkipSegment | null): { label: string; title: string } {
  if (!config.autoDetect || !activeSegment) {
    return { label: `Skip ${config.skipSeconds}s`, title: '' };
  }

  const label = activeSegment.type === 'intro' ? 'Skip Intro' : 'Skip Outro';
  const exact = activeSegment.source === 'sponsorblock' || activeSegment.source === 'chapters';
  return { label, title: exact ? '' : `${label} (≤${config.skipSeconds}s)` };
}

function shouldShowButton(state: UIState): boolean {
  if (isPlayingAd(state.player)) return false;
  if (!state.config.enabled) {
    return false;
  }

  if (state.config.autoDetect) {
    return state.activeSegment !== null;
  }

  if (state.mode === 'youtube') {
    return !state.player.classList.contains('ytp-autohide');
  }

  return state.genericActive || state.hoveringHost;
}

function updateYouTubeHostPosition(state: UIState): void {
  if (state.mode !== 'youtube') {
    return;
  }

  const isBigMode =
    state.player.classList.contains('ytp-big-mode') ||
    (typeof document !== 'undefined' && document.fullscreenElement !== null);

  let right = isBigMode ? 76 : 68;
  let bottom = isBigMode ? 122 : 68;

  if (typeof state.player.getBoundingClientRect === 'function') {
    const playerRect = state.player.getBoundingClientRect();
    if (playerRect.width > 0 && playerRect.height > 0) {
      const quickActions = state.player.querySelectorAll<HTMLElement>(
        '.ytp-fullscreen-quick-actions, [class*="quick-action"], .ytp-fullscreen-grid-buttons',
      );
      quickActions.forEach((el) => {
        const rect = el.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.right > playerRect.right - 450 &&
          rect.bottom > playerRect.bottom - 220
        ) {
          const clearanceBottom = Math.ceil(playerRect.bottom - rect.top) + 12;
          if (clearanceBottom > bottom && clearanceBottom < playerRect.height * 0.45) {
            bottom = clearanceBottom;
          }
        }
      });

      const watermarks = state.player.querySelectorAll<HTMLElement>(
        '.iv-branding, .branding-img-container',
      );
      watermarks.forEach((el) => {
        const rect = el.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.right > playerRect.right - 120
        ) {
          const hostTop = playerRect.bottom - bottom - 44;
          const hostBottom = playerRect.bottom - bottom;
          if (rect.top < hostBottom && rect.bottom > hostTop) {
            const clearanceRight = Math.ceil(playerRect.right - rect.left) + 16;
            right = Math.max(right, clearanceRight);
          }
        }
      });
    }
  }

  state.host.style.right = `${right}px`;
  state.host.style.bottom = `${bottom}px`;
}

function syncUIState(state: UIState): void {
  if (state.mode === 'youtube') {
    updateYouTubeHostPosition(state);
  }

  const buttonVisible = shouldShowButton(state);
  const hostVisible = buttonVisible || state.toastVisible;

  const { label, title } = formatButtonDescription(state.config, state.activeSegment);
  if (state.button.textContent !== label) state.button.textContent = label;
  state.button.title = title;
  state.button.disabled = !buttonVisible;
  state.button.classList.toggle('visible', buttonVisible);

  state.host.style.opacity = hostVisible ? '1' : '0';
  state.host.style.pointerEvents = buttonVisible ? 'auto' : 'none';
}

function bumpGenericActivity(state: UIState): void {
  if (state.mode !== 'generic') {
    return;
  }

  state.genericActive = true;
  syncUIState(state);

  if (state.idleTimer !== null) {
    window.clearTimeout(state.idleTimer);
  }

  state.idleTimer = window.setTimeout(() => {
    state.genericActive = false;
    state.idleTimer = null;
    syncUIState(state);
  }, GENERIC_IDLE_HIDE_MS);
}

function buildShadowMarkup(shadow: ShadowRoot): {
  button: HTMLButtonElement;
  toast: HTMLDivElement;
} {
  const style = document.createElement('style');
  style.textContent = `
    :host {
      all: initial;
      font-family: "YouTube Sans", "Roboto", system-ui, -apple-system, sans-serif;
    }

    .skip-wrapper {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
    }

    #skip-toast {
      background: rgba(40, 38, 56, 0.94);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
      color: #fffbf2;
      border: 1px solid rgba(240, 214, 224, 0.45);
      border-radius: 20px;
      padding: 6px 10px;
      font-size: 12px;
      font-weight: 600;
      line-height: 1.3;
      white-space: nowrap;
      opacity: 0;
      transform: translateY(4px);
      transition: opacity 0.16s ease, transform 0.16s ease;
      pointer-events: none;
      user-select: none;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
    }

    #skip-toast.visible {
      opacity: 1;
      transform: translateY(0);
    }

    #skip-btn {
      appearance: none;
      background: rgba(40, 38, 56, 0.89);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
      color: #fffbf2;
      border: 1px solid rgba(240, 214, 224, 0.54);
      border-radius: 20px;
      padding: 0 16px 0 14px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 9px;
      min-height: 40px;
      line-height: 1.2;
      cursor: pointer;
      user-select: none;
      white-space: nowrap;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.38);
      opacity: 0;
      transform: translateY(3px);
      pointer-events: none;
      transition:
        opacity 0.2s ease,
        transform 0.2s ease,
        background-color 0.15s ease,
        border-color 0.15s ease,
        box-shadow 0.15s ease;
    }

    #skip-btn::before {
      content: "";
      width: 14px;
      height: 14px;
      background: #f2c6d1;
      mask: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><path d='M1 2.6Q1 .8 2.6 1.8L11 7Q12.5 8 11 9L2.6 14.2Q1 15.2 1 13.4Z'/><rect x='13' y='1' width='2.5' height='14' rx='1.25'/></svg>") center / contain no-repeat;
    }

    @media (prefers-reduced-motion: reduce) {
      :host, #skip-toast, #skip-btn { transition: none !important; }
    }

    #skip-btn.visible {
      opacity: 1;
      transform: translateY(0);
      pointer-events: auto;
    }

    #skip-btn:hover {
      background: rgba(70, 62, 85, 0.97);
      border-color: rgba(255, 211, 228, 0.95);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.55);
    }

    #skip-btn.visible:active {
      transform: scale(0.96);
    }

    #skip-btn:focus-visible {
      outline: 2px solid #fffbf2;
      outline-offset: 2px;
    }
  `;

  const wrapper = document.createElement('div');
  wrapper.className = 'skip-wrapper';

  const toast = document.createElement('div');
  toast.id = 'skip-toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');

  const button = document.createElement('button');
  button.id = 'skip-btn';
  button.type = 'button';

  wrapper.append(toast, button);
  shadow.append(style, wrapper);

  return { button, toast };
}

export function hasUI(): boolean {
  return uiState !== null;
}

function overlayRoot(player: HTMLElement): HTMLElement | ShadowRoot {
  return player.shadowRoot?.querySelector('video') ? player.shadowRoot : player;
}

export function isUIMountedIn(target: PlayerTarget): boolean {
  return (
    uiState !== null &&
    uiState.player === target.player && uiState.video === target.video &&
    uiState.host.isConnected &&
    uiState.host.parentNode === overlayRoot(target.player)
  );
}

export function mountUI(
  target: PlayerTarget,
  config: SkipConfig,
  activeSegment: SkipSegment | null,
  onSkip: () => void,
): void {
  const { player: playerEl, video, mode } = target;
  if (isUIMountedIn(target)) {
    updateUIState(config, activeSegment);
    return;
  }

  unmountUI();

  // Clean up any orphaned host left behind by a previous mount cycle.
  const mount = overlayRoot(playerEl);
  const staleHost = mount.querySelector<HTMLElement>(`#${HOST_ID}`);
  if (staleHost) {
    staleHost.remove();
  }

  let modifiedPlayerPosition = false;
  let previousInlinePosition = '';

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.opacity = '0';
  host.style.pointerEvents = 'none';
  host.style.transition = 'opacity 0.18s ease, bottom 0.15s ease, right 0.15s ease';

  if (mode === 'youtube') {
    host.style.position = 'absolute';
    host.style.right = '68px';
    host.style.bottom = '68px';
    host.style.zIndex = '60';
  } else {
    const isBody = playerEl === document.body;
    if (!isBody && typeof window.getComputedStyle === 'function') {
      if (window.getComputedStyle(playerEl).position === 'static') {
        previousInlinePosition = playerEl.style.position;
        playerEl.style.position = 'relative';
        modifiedPlayerPosition = true;
      }
    }
    host.style.position = isBody ? 'fixed' : 'absolute';
    host.style.right = '20px';
    host.style.bottom = '58px';
    host.style.zIndex = '2147483647';
  }

  const shadow = host.attachShadow({ mode: 'open' });
  const { button, toast } = buildShadowMarkup(shadow);

  const onButtonPointerDown = (e: PointerEvent): void => {
    e.stopPropagation();
  };

  const onButtonMouseDown = (e: MouseEvent): void => {
    e.stopPropagation();
  };

  const onButtonClick = (e: MouseEvent): void => {
    e.stopPropagation();
    onSkip();
  };

  button.addEventListener('pointerdown', onButtonPointerDown);
  button.addEventListener('mousedown', onButtonMouseDown);
  button.addEventListener('click', onButtonClick);

  const observer = new MutationObserver(() => {
    if (uiState?.player === playerEl) syncUIState(uiState);
  });
  observer.observe(playerEl, { attributes: true, attributeFilter: ['class', 'data-ad-playing'] });
  let cleanupExtraListeners = (): void => {};

  if (mode === 'generic') {
    // Loose HTML5 players may share a container with the entire page.
    // Anchor to the rendered video, including when it resizes or scrolls.
    const fixed = playerEl === document.body;
    const position = () => {
      const rect = video.getBoundingClientRect();
      const parent = playerEl.getBoundingClientRect();
      const right = fixed ? window.innerWidth : parent.left + playerEl.clientLeft + playerEl.clientWidth - playerEl.scrollLeft;
      const bottom = fixed ? window.innerHeight : parent.top + playerEl.clientTop + playerEl.clientHeight - playerEl.scrollTop;
      // Some skins crop an oversized video. Stay inside their control area.
      const x = !fixed && parent.width >= 160 ? Math.max(0, right - rect.right) : right - rect.right;
      const y = !fixed && parent.height >= 90 ? Math.max(0, bottom - rect.bottom) : bottom - rect.bottom;
      host.style.right = Math.round(x + Math.min(20, rect.width * 0.05)) + 'px';
      host.style.bottom = Math.round(y + Math.min(58, rect.height * 0.28)) + 'px';
    };
    host.style.transition = 'opacity 0.18s ease';
    const resize = new ResizeObserver(position);
    resize.observe(video);
    resize.observe(playerEl);
    window.addEventListener('resize', position);
    if (fixed) window.addEventListener('scroll', position, { passive: true });
    position();
    const onPlayerActivity = (): void => {
      if (uiState && uiState.player === playerEl) {
        bumpGenericActivity(uiState);
      }
    };

    const onPlayerMouseLeave = (): void => {
      if (uiState && uiState.player === playerEl) {
        uiState.genericActive = false;
        syncUIState(uiState);
      }
    };

    const onHostMouseEnter = (): void => {
      if (uiState && uiState.player === playerEl) {
        uiState.hoveringHost = true;
        syncUIState(uiState);
      }
    };

    const onHostMouseLeave = (): void => {
      if (uiState && uiState.player === playerEl) {
        uiState.hoveringHost = false;
        bumpGenericActivity(uiState);
      }
    };

    playerEl.addEventListener('mousemove', onPlayerActivity);
    playerEl.addEventListener('touchstart', onPlayerActivity, { passive: true });
    playerEl.addEventListener('mouseleave', onPlayerMouseLeave);
    host.addEventListener('mouseenter', onHostMouseEnter);
    host.addEventListener('mouseleave', onHostMouseLeave);

    cleanupExtraListeners = () => {
      resize.disconnect();
      window.removeEventListener('resize', position);
      if (fixed) window.removeEventListener('scroll', position);
      playerEl.removeEventListener('mousemove', onPlayerActivity);
      playerEl.removeEventListener('touchstart', onPlayerActivity);
      playerEl.removeEventListener('mouseleave', onPlayerMouseLeave);
      host.removeEventListener('mouseenter', onHostMouseEnter);
      host.removeEventListener('mouseleave', onHostMouseLeave);
    };
  }

  uiState = {
    host,
    player: playerEl,
    video,
    mode,
    button,
    toast,
    observer,
    toastTimer: null,
    idleTimer: null,
    genericActive: mode === 'generic',
    hoveringHost: false,
    toastVisible: false,
    modifiedPlayerPosition,
    previousInlinePosition,
    config,
    activeSegment,
    cleanupListeners: () => {
      button.removeEventListener('pointerdown', onButtonPointerDown);
      button.removeEventListener('mousedown', onButtonMouseDown);
      button.removeEventListener('click', onButtonClick);
      cleanupExtraListeners();
    },
  };

  if (mode === 'generic') {
    bumpGenericActivity(uiState);
  } else {
    syncUIState(uiState);
  }

  mount.appendChild(host);
  if (mode === 'youtube') {
    updateYouTubeHostPosition(uiState);
  }
}

export function updateUIState(
  config: SkipConfig,
  activeSegment: SkipSegment | null,
): void {
  if (!uiState) {
    return;
  }

  uiState.config = config;
  uiState.activeSegment = activeSegment;
  syncUIState(uiState);
}

export function showToast(message: string): void {
  if (!uiState) {
    return;
  }

  if (uiState.toastTimer !== null) {
    window.clearTimeout(uiState.toastTimer);
    uiState.toastTimer = null;
  }

  uiState.toast.textContent = message;
  uiState.toast.classList.add('visible');
  uiState.toastVisible = true;
  syncUIState(uiState);

  const currentState = uiState;
  currentState.toastTimer = window.setTimeout(() => {
    currentState.toast.classList.remove('visible');
    currentState.toastVisible = false;
    currentState.toastTimer = null;
    syncUIState(currentState);
  }, TOAST_DURATION_MS);
}

export function unmountUI(): void {
  if (!uiState) {
    return;
  }

  if (uiState.toastTimer !== null) {
    window.clearTimeout(uiState.toastTimer);
  }

  if (uiState.idleTimer !== null) {
    window.clearTimeout(uiState.idleTimer);
  }

  uiState.observer?.disconnect();
  uiState.cleanupListeners();

  if (uiState.modifiedPlayerPosition) {
    uiState.player.style.position = uiState.previousInlinePosition;
  }

  uiState.host.remove();
  uiState = null;
}
