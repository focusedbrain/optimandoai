# Optirando brand assets (Wave 1)

Official raster marks used by the Electron app and Chromium extension:

| File | Role |
|------|------|
| `optirando-wordmark-sm.png` | Compact horizontal logo (200×41, transparent) — Electron app header |
| `optirando-wordmark.png` | Larger horizontal swirl + text — auth / wide surfaces |
| `optirando-logo.png` | Stacked symbol + text — extension login / about hero |
| `optirando-symbol.png` | Symbol master, 1024×1024, transparent, square with ~4 % margin. Every other symbol size derives from it |
| `optirando-symbol-256.png` | 256×256 symbol |
| `optirando-icon.ico` | Windows app / window / tray / installer icon, 16–256 (7 frames) |
| `optirando-icon-512.png` | 512×512 symbol: Linux icon, notification icon |
| `wrdesk-logo.png` | **Legacy filename**; content is the Optirando 256×256 symbol (favicon, auth fallback) |

The extension's `public/` additionally has dedicated symbol sizes `optirando-symbol-{16,18,24,32,36,40,48,72,80,128}.png`
(manifest icons and small content-script marks, 1x + 2x) and `icon-128.png` (notifications).

The wordmarks and the stacked logo carry the same symbol: the text block of each was kept and the symbol
next to it (or above it) was redrawn from `optirando-symbol.png`. The Keycloak login theme files in
`ops/keycloak-theme-wrdesk-deploy/` are derived from the same master.

Do not hand-author SVG recreations of the mark. Prefer these PNGs.

`giraffe.svg` is legacy and must not be shown in user-facing UI.
