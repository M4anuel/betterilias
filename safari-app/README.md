# BetterIlias Companion: Xcode project

The macOS and iOS apps that contain the Safari extension. Xcode's converter
**references** the files in `extensions/safari` (paths `../../../extensions/safari/...`)
instead of copying them: edit the extension there and rebuild.

Regenerate after adding or removing an extension file (needs a Mac with Xcode):

```
python3 scripts/configure_safari_xcode.py
```

It runs `xcrun safari-web-extension-converter` and then applies the settings
the converter cannot: bundle IDs `ch.betterilias.companion` / `.Extension`
(also in `Shared (App)/ViewController.swift`), team `RR69UV2QG5`,
`MARKETING_VERSION` from the manifest (the upload workflow checks they match),
deployment floors iOS 16.4 / macOS 11.0 (Safari 16.4), the macOS app category
`public.app-category.education`, `ITSAppUsesNonExemptEncryption = NO` (HTTPS
only), and it removes `README.md`, `icon.svg`, `logo.png`, `core.js`,
`unibe.js` and `background.js` from the bundle (`service-worker.js` contains
the last three), so the app ships the validated upload package's files.

## Run in Safari on a Mac

```
xcodebuild -project "safari-app/BetterIlias Companion/BetterIlias Companion.xcodeproj" \
  -scheme "BetterIlias Companion (macOS)" -configuration Debug \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= build
```

Open the built app once, then in Safari: Settings > Advanced > "Show features for
web developers"; Developer > "Allow unsigned extensions" (resets when Safari
quits); Extensions > enable BetterIlias Companion.

## Upload

`.github/workflows/safari-app-store.yml` (manual) archives and uploads both
platforms to App Store Connect with the newest released Xcode on `macos-26`.
Increase the manifest version and `MARKETING_VERSION` together for a new release.
