import type { ReactNode, SVGProps } from 'react';

export type IconName = 'info' | 'success' | 'warning' | 'error' | 'import' | 'export' | 'play' | 'pause' | 'volume' | 'trash' | 'maximize' | 'minimize' | 'plus' | 'settings' | 'close' | 'clock';

const paths: Record<IconName, ReactNode> = {
  info: <><circle cx="12" cy="12" r="10" /><path d="M12 11v6m0-10v.5" /></>,
  success: <path d="m4 12 5 5L20 6" />,
  warning: <><path d="M10.3 4a2 2 0 0 1 3.4 0l8.2 14.1a2 2 0 0 1-1.7 3H3.8a2 2 0 0 1-1.7-3Z" /><path d="M12 9v5m0 3v.2" /></>,
  error: <><circle cx="12" cy="12" r="10" /><path d="m8 8 8 8m0-8-8 8" /></>,
  import: <path d="M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4M12 3v12m-5-5 5 5 5-5" />,
  export: <path d="M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4M12 15V3M7 8l5-5 5 5" />,
  play: <polygon points="6 3 20 12 6 21 6 3" />,
  pause: <><rect x="14" y="4" width="4" height="16" rx="1" /><rect x="6" y="4" width="4" height="16" rx="1" /></>,
  volume: <><path d="M11 5 6 9H3v6h3l5 4V5Z" /><path d="M15 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12" /></>,
  trash: <><path d="M3 6h18" /><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" /><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" /><path d="M10 11v6" /><path d="M14 11v6" /></>,
  maximize: <><path d="M15 3h6v6" /><path d="m21 3-7 7" /><path d="M9 21H3v-6" /><path d="m3 21 7-7" /></>,
  minimize: <><path d="M4 14h6v6" /><path d="m10 14-7 7" /><path d="M20 10h-6V4" /><path d="m14 10 7-7" /></>,
  plus: <><path d="M12 5v14" /><path d="M5 12h14" /></>,
  settings: <><path d="M16 5H3" /><path d="M11 12H3" /><path d="M16 19H3" /><path d="M21 16V5" /><circle cx="18" cy="16" r="3" /></>,
  close: <><path d="M18 6 6 18" /><path d="m6 6 12 12" /></>,
  clock: <><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></>,
};

interface IconProps extends SVGProps<SVGSVGElement> {
  name: IconName;
}

export function Icon({ name, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {paths[name]}
    </svg>
  );
}
