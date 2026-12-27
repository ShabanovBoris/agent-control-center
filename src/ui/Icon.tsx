const arrowUp = 'M12 20V4m-7 7 7-7 7 7';
const paths = {
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',
  plus: 'M5 12h14M12 5v14',
  close: 'M6 6l12 12M18 6 6 18',
  minimize: 'M5 12h14',
  check: 'm5 12 4 4L19 6',
  settings: 'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm7 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  back: 'm14 5-7 7 7 7',
  down: 'm6 9 6 6 6-6',
  up: arrowUp,
  send: arrowUp,
  stop: 'M7 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z',
  more: 'M5 12a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Zm7.75 0a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Zm7.75 0a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Z',
  bell: 'M18.5 9a6.5 6.5 0 0 0-13 0c0 3-1 5-2.5 7.5h18C19.5 14 18.5 12 18.5 9Zm-9 10.5a3 3 0 0 0 5 0',
  refresh: 'M20 5v5h-5M4 19v-5h5M4.6 9a8 8 0 0 1 14.8 0m0 6a8 8 0 0 1-14.8 0',
  terminal: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm3 5 3 3-3 3m6 0h4',
  activity: 'M2 12h5l3-9 4 18 3-9h5',
  edit: 'm14 6 4 4M4 20l1-4L16 5a2.8 2.8 0 0 1 4 4L9 20Z',
  star: 'm12 2 3.1 6.4 7 1-5.05 5 1.2 7L12 18l-6.25 3.4 1.2-7-5.05-5 7-1Z',
  archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  restore: 'M4 12v8h16v-8M12 16V4m-5 5 5-5 5 5',
  folder: 'M2 7a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z',
  folderOpen: 'M2 18V6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v2M2 18l3-7a2 2 0 0 1 2-1h14a1 1 0 0 1 1 1.4l-3 7A2 2 0 0 1 17 20H4a2 2 0 0 1-2-2Z',
  file: 'M5 3h9l5 5v13H5ZM14 3v6h5',
  branch: 'M6 3v12m3 3a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12-12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm-3 3c0 6-5 9-9 9',
  chat: 'M8 19 3 22V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H8ZM8 9h8m-8 4h5',
  plan: 'm3 6 2 2 4-4M13 6h8m-18 7 2 2 4-4m4 2h8M5 20h.1m7.9 0h8',
  autopilot: 'M12 3 3 21l9-5 9 5-9-18Z',
  shield: 'M12 2c2 2 5 3 8 4v5c0 5-3 8-8 11-5-3-8-6-8-11V6c3-1 6-2 8-4Zm-3.5 9.5 2.5 2.5 4.5-5',
  review: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5M7.5 10.5l2 2 4-4',
  unlock: 'M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM8 10V7a4 4 0 0 1 7.8-1M12 15v2',
  model: 'm12 2 9 5v10l-9 5-9-5V7ZM3 7l9 5 9-5m-9 5v10',
  effort: 'M3 19a10 10 0 1 1 18 0H3Zm9-5 5-5M6 14h1m5-6V7m5 7h1',
};

export type IconName = keyof typeof paths;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
