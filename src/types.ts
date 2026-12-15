export interface IntervalSettings {
  color?: string | null;
  mode?: number;
}

export interface ChimeSchedule {
  interval?: IntervalSettings;
  id: string;
  time: string;
  enabled: boolean;
  soundId: string;
  label: string;
}

export interface LibrarySound {
  id: string;
  name: string;
  blob: Blob;
  addedAt: number;
}

export interface BuiltInSound {
  id: string;
  name: string;
  src: string;
}

export type ChimeSound = BuiltInSound | LibrarySound;

export interface BackupSound {
  id: string;
  name: string;
  type: string;
  addedAt: number;
  data: string;
}

export interface SettingsBackup {
  format: 'chime-clock-settings';
  version: 1;
  exportedAt: string;
  schedules: ChimeSchedule[];
  sounds: BackupSound[];
}
