// ============================================================================
// Optirando symbol for content-script surfaces (field icons, popovers, overlay)
// ============================================================================
//
// Uses the dedicated raster for each rendered size (1x) plus its 2x
// counterpart for HiDPI, so small marks are never a large file scaled by CSS.
// All files live in public/ and are listed in web_accessible_resources.

/** Rendered CSS sizes that have dedicated 1x and 2x files in public/. */
export type OptirandoMarkSize = 16 | 18 | 24 | 36 | 40

function assetUrl(file: string): string {
  try {
    return chrome.runtime.getURL(file)
  } catch {
    // Content-script host may not expose chrome.runtime in unit tests.
    return file
  }
}

/** `<img>` markup for the Optirando symbol at `px` CSS pixels. */
export function optirandoMarkImg(px: OptirandoMarkSize, extraStyle = ''): string {
  const one = assetUrl(`optirando-symbol-${px}.png`)
  const two = assetUrl(`optirando-symbol-${px * 2}.png`)
  return (
    `<img src="${one}" srcset="${one} 1x, ${two} 2x" alt="" width="${px}" height="${px}" ` +
    `style="display:block;flex-shrink:0;width:${px}px;height:${px}px;object-fit:contain;${extraStyle}" />`
  )
}
