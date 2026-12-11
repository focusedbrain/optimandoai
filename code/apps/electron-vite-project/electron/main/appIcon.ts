import path from 'node:path'

/**
 * Optirando app icon for windows, tray and notifications.
 * Files live in `public/` (copied into `dist/` by Vite, which is `VITE_PUBLIC` when packaged).
 * Windows gets the multi-size .ico (16–256) so title bar, taskbar and tray pick a sharp size;
 * other platforms get the 512 px PNG. `VITE_PUBLIC` is set at startup in `electron/main.ts`.
 */
export function appIconPath(): string {
  const file = process.platform === 'win32' ? 'optirando-icon.ico' : 'optirando-icon-512.png'
  return path.join(process.env.VITE_PUBLIC ?? '', file)
}

/** PNG variant, for APIs that expect a plain image (e.g. notification images). */
export function appIconPngPath(): string {
  return path.join(process.env.VITE_PUBLIC ?? '', 'optirando-icon-512.png')
}
