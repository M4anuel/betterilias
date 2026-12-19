"""Regenerate safari-app/ from extensions/safari and apply the BetterIlias settings.

Run on a Mac with Xcode:  python3 scripts/configure_safari_xcode.py
Apple's converter references the extension files in place; this script then
sets the registered bundle IDs, team, version and deployment floors, and makes
the extension bundle ship exactly the files of the validated upload package.
"""
import json
from pathlib import Path
import plistlib
import re
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]
APP = 'BetterIlias Companion'
BUNDLE_ID = 'ch.betterilias.companion'
TEAM = 'RR69UV2QG5'
PROJECT = ROOT / 'safari-app' / APP
# Bundled into service-worker.js or not needed at runtime.
EXCLUDED = ('README.md', 'icon.svg', 'logo.png', 'core.js', 'unibe.js', 'background.js')


def configure():
    version = json.loads((ROOT / 'extensions/safari/manifest.json').read_text(encoding='utf-8'))['version']
    path = PROJECT / f'{APP}.xcodeproj/project.pbxproj'
    text = path.read_text(encoding='utf-8')
    # The Xcode 15 converter ignores --bundle-identifier and derives its own.
    text = re.sub(r'PRODUCT_BUNDLE_IDENTIFIER = "?[^;"]*?(\.Extension)?"?;',
                  lambda m: f'PRODUCT_BUNDLE_IDENTIFIER = "{BUNDLE_ID}{m.group(1) or ""}";', text)
    text = re.sub(r'MARKETING_VERSION = [^;]*;', f'MARKETING_VERSION = {version};', text)
    text = re.sub(r'(\t+)CODE_SIGN_STYLE = Automatic;\n(?!\1DEVELOPMENT_TEAM)', rf'\1CODE_SIGN_STYLE = Automatic;\n\1DEVELOPMENT_TEAM = {TEAM};\n', text)
    # Safari 16.4 is the manifest's strict_min_version.
    text = re.sub(r'IPHONEOS_DEPLOYMENT_TARGET = [^;]*;', 'IPHONEOS_DEPLOYMENT_TARGET = 16.4;', text)
    text = re.sub(r'MACOSX_DEPLOYMENT_TARGET = [^;]*;', 'MACOSX_DEPLOYMENT_TARGET = 11.0;', text)
    # The Mac App Store requires a category on the macOS app target.
    if 'LSApplicationCategoryType' not in text:
        text = re.sub(rf'(\t+)(INFOPLIST_KEY_CFBundleDisplayName = "{APP}";\n(?:(?!\}};).)*?SDKROOT = macosx;)',
                      lambda m: m.group(1) + 'INFOPLIST_KEY_LSApplicationCategoryType = "public.app-category.education";\n' + m.group(1) + m.group(2),
                      text, flags=re.S)
    lines = [line for line in text.split('\n') if not any(f'/* {name} in Resources */' in line for name in EXCLUDED)]
    path.write_text('\n'.join(lines), encoding='utf-8')

    controller = PROJECT / 'Shared (App)/ViewController.swift'
    swift = controller.read_text(encoding='utf-8')
    controller.write_text(re.sub(r'let extensionBundleIdentifier = "[^"]*"', f'let extensionBundleIdentifier = "{BUNDLE_ID}.Extension"', swift), encoding='utf-8')
    for name in ('macOS (App)/Info.plist', 'iOS (App)/Info.plist'):
        plist = PROJECT / name
        data = plistlib.loads(plist.read_bytes())
        data['ITSAppUsesNonExemptEncryption'] = False  # HTTPS only
        plist.write_bytes(plistlib.dumps(data))


def main():
    if PROJECT.exists():
        shutil.rmtree(PROJECT)
    subprocess.run(['xcrun', 'safari-web-extension-converter', 'extensions/safari', '--project-location', 'safari-app',
                    '--app-name', APP, '--bundle-identifier', BUNDLE_ID, '--swift', '--no-open', '--no-prompt'],
                   cwd=ROOT, check=True)
    configure()
    print(f'Configured {PROJECT.relative_to(ROOT)}')


if __name__ == '__main__':
    main()
