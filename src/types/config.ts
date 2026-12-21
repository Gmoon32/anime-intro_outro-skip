export interface SkipConfig {
  skipSeconds: number;
  hotkey: string;
  enabled: boolean;
  autoDetect: boolean;
}

export const DEFAULT_CONFIG: SkipConfig = {
  skipSeconds: 85,
  hotkey: 's',
  enabled: true,
  autoDetect: true,
};
