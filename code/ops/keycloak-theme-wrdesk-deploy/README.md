# Keycloak login theme `wrdesk`: new Optirando symbol (manual deploy)

The sign-in page at `https://auth.optirando.com/realms/wrdesk/...` is rendered by the
Keycloak **login theme `wrdesk`** (Keycloak 26, parent `keycloak.v2`). That theme is
deployed only on the server; it is not part of this repository. The page showed the
old "WR DESK" shield, which comes from the theme's CSS:

```css
/* login/wrdesk/css/wrdesk.css (served as ?v=20260129) */
.pf-v5-c-login__main::before { background: url("../img/wrdesk-logo-512.png") center/contain no-repeat; }
```

Only the image files change. File names stay the same, so `wrdesk.css`,
`theme.properties` and the realm do not need edits. The realm name `wrdesk` stays as it is.

## Files to replace

| File in this folder | Replaces on the server (theme dir) | Size |
|---|---|---|
| `themes/wrdesk/login/resources/img/wrdesk-logo-512.png` | `<keycloak>/themes/wrdesk/login/resources/img/wrdesk-logo-512.png` | 512×512 RGBA, transparent |
| `themes/wrdesk/login/resources/img/favicon.ico` | `<keycloak>/themes/wrdesk/login/resources/img/favicon.ico` | 16/32/48 |

`<keycloak>` is the Keycloak home. In the official container image it is
`/opt/keycloak`, so the target is `/opt/keycloak/themes/wrdesk/login/resources/img/`.
If the theme ships as a JAR in `/opt/keycloak/providers/`, replace
`theme/wrdesk/login/resources/img/…` inside that JAR instead and run `kc.sh build`.

The public URLs that must show the new files afterwards:

- `https://auth.optirando.com/resources/<version>/login/wrdesk/img/wrdesk-logo-512.png`
- `https://auth.optirando.com/resources/<version>/login/wrdesk/img/favicon.ico`

## Steps

1. Copy the two files over the existing ones (keep a backup of the old ones).
2. Restart Keycloak. Themes are cached in production mode.
3. Open the sign-in page in a private window. Browsers that visited before may hold the
   old image until their cache expires.

## Remaining "wrdesk" text on that page (admin setting, not a theme file)

The browser tab reads "Sign in to wrdesk", and the hidden header reads "wrdesk". Both
show the realm's **display name**, which falls back to the realm name when it is empty.
To show "Optirando" there, go to Admin Console → realm `wrdesk` → Realm settings → General
and set **Display name** to `Optirando` and **HTML display name** to `Optirando`. This
does **not** rename the realm: issuer URLs, clients and tokens are unaffected.
