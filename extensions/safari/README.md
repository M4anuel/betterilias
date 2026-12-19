# BetterIlias Companion for Safari 1.2.0

An independently authored Safari Web Extension for macOS and iPhone/iPad,
requiring Safari/iOS 16.4 or later. The manifest explicitly declares one service
worker, bundled from the Safari-owned sources. It uses neither the `persistent`
nor `background.scripts` key, and needs no worker imports.

See [the analysis](../../docs/SAFARI_REBUILD_ANALYSIS.md) for existing companion
behaviour, the previous prototype's coupling and what Apple's empty errors do
and do not establish. Only translations and existing brand artwork are shared.

## Create the Apple upload

From the repository root, use a fresh output directory:

```powershell
node scripts/sync-extension-locales.mjs
python scripts/package_companions.py --browser safari --app-origin https://betterilias.ch --output scratch/safari-1.2.0-upload
python scripts/validate_safari_package.py scratch/safari-1.2.0-upload/betterilias-safari.zip
```

Apple's web-based Safari Web Extension Packager ended every build in "service
error" without a log, so it is no longer used. The Xcode project in
[`safari-app/`](../../safari-app/README.md) references these files directly and the
manual `safari-app-store.yml` workflow uploads it. The ZIP stays the reference for
which files ship; the workflow validates it first.

Formerly: upload `betterilias-safari.zip` through App Store Connect > Users and Access >
Xcode Cloud > Safari Web Extension Packager. Use the ZIP itself, not the containing
output directory, a Chrome/Firefox ZIP or the validation report. Keep the existing
`ch.betterilias.companion` app record/bundle ID. Version 1.1.3 explicitly declares
a service worker after Apple's build 16 classified background scripts as persistent.
Apple assigns the native build number.
The manifest name is exactly `BetterIlias Companion`, matching the product name
in Apple's diagnostic. Do not insert a space between Better and Ilias. It has
20 letters and 21 characters including the space before Companion.

The ZIP includes only Safari resources, with `manifest.json` at its root. A
separate `betterilias-safari.validation.json` records the artifact's SHA-256 and
local checks. Neither output proves Apple's packaging/signing has succeeded.

For another BetterIlias installation, change `--app-origin` and build a separate
package. Its configuration and permissions will target that exact HTTPS origin.
Host addresses cannot be changed in the popup without matching host permissions.
The source defaults already target betterilias.ch; no localhost substitution is
needed for the standard package.

## Enable and use

Since 1.2.0 the default is the shared SWITCH/UniBE login of the Chrome/Firefox
Companion ([UNIBE_LOGIN.md](../../docs/UNIBE_LOGIN.md)); the server keeps the
SWITCH `offline_access` token, the extension only BetterIlias capabilities.

1. Enable the extension in Safari settings.
2. Open the popup and choose **Log in**. Allow `login.eduid.ch` and the
   BetterIlias host when Safari asks: the extension must read SWITCH's reply
   on `login.eduid.ch`.
3. Sign in on the official SWITCH page. `eduid.js` takes SWITCH's reply form
   off the page in the login tab the extension opened (never login fields), so
   Safari does not try to open the UniBE app; the server exchanges it.
4. A `unibe.ch` affiliation is chosen and ILIAS connected automatically;
   otherwise choose the affiliation in the popup. A different ILIAS account
   than the open app's needs confirmation.
5. **Open BetterIlias**. Logout in the popup or app ends both connections.

**Use browser cookies (deprecated)** under advanced settings restores the
previous flow: sign in to ILIAS in Safari, then **Sync session with
BetterIlias**; automatic checks follow tab activity and optional alarms. In
SWITCH mode no ILIAS cookies are read or synced. Cookie mode reads the cookie
store of the focused tab's Safari profile. UniSport participant lists and the
server presets of the Chrome/Firefox popup are not part of the Safari client.

## Development and release acceptance

Edit Safari's authored files directly. The build regenerates translations and
`service-worker.js` from Safari's own `config.js`, `core.js` and `background.js`;
it never copies Chrome/Firefox code or overwrites Safari's authored sources.
Packaging bundles again with the configured server origin embedded and omits
the unreferenced core/background source files from the upload. All network/cookie
work belongs to `core.js` in that worker. The popup
only sends a restricted command protocol; content scripts cannot force operations
or choose backend addresses.

Before public release, test Apple's generated app through TestFlight on a Mac
and an iPhone/iPad. Check granting/denying access, login, expired/offline sessions,
manual and automatic sync, account changes, already-open app tabs, one-use app
navigation and background suspension/resume. Local mocked APIs and Playwright
WebKit do not replace native Safari testing.
