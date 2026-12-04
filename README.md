# WebHID for Search

Search runs on WebKit, which has no WebHID, so sites that talk to USB and Bluetooth gadgets through `navigator.hid` (the GoGo Board's [Code Coach](https://code-coach.gogoboard.org), for one) cannot see them. This adds it back: a small extension gives pages the standard WebHID API, and a small helper program does the actual talking to the device. How it fits together is in [docs/DESIGN.md](docs/DESIGN.md).

## Install

1. In Terminal:

   ```sh
   brew install --cask momepp/tap/webhid-for-search
   ```

2. In Search, open Settings › Extensions, choose Load Unpacked, and pick this folder:

   ```
   ~/Library/Application Support/WebHID for Search/extension
   ```

   Press ⇧⌘G in the file picker to type the path. You only do this once. After `brew upgrade`, press Reload next to the extension in Search.

3. Open a site that uses WebHID and connect a device from its own button. Search shows a list of matching devices; tick yours and press Connect.

Without Homebrew: copy the `extension` folder from the release zip to `~/Library/Application Support/WebHID for Search/extension` and put `webhid-for-search-host` somewhere permanent. The host is signed ad hoc, and macOS stops it while the download is quarantined, so run `xattr -d com.apple.quarantine webhid-for-search-host`. Then run `webhid-for-search-host --register` once. It writes a manifest to `~/Library/Application Support/Chromium/NativeMessagingHosts` that tells Search's native messaging where the host is and which extension may use it; `webhid-for-search-host --unregister` removes it and any folders it created. Then load the folder as in step 2. If you move the host, run `--register` again.

The toolbar button lists every site you have given access to and lets you take it back with Remove.

## Remove

1. In Search, press Remove next to WebHID for Search in Settings › Extensions.
2. In Terminal:

   ```sh
   brew uninstall --cask webhid-for-search
   ```

## What to expect

- Works on `https://` sites and on `localhost`, in the page and in iframes. Not in web workers.
- Keyboards, mice, pointers, system controls and security keys (FIDO) are never offered to a page, as in Chrome. A gadget that is both a keyboard and something else shows only the something else.
- A device with a serial number is remembered, so the site finds it again without asking. One without a serial is remembered only until you unplug it.
- If another program has the device open exclusively, opening it from a page fails with a network error until that program lets go.
- The chooser is drawn inside the page (inside the iframe, for a site that asks from one), not as a macOS window. There is no "device in use" indicator.
- The helper is signed ad hoc, not notarized. The cask clears its quarantine flag so Homebrew can run `--register`.
- macOS only. Search's own extension support needs macOS 15.4 or later.

## Development

- Host: `cd host && swift build -c release && swift test`.
- Extension without hardware: `node test/extension/run.mjs` runs `page.js`, `bridge.js` and `background.js` in node against a stand-in host.
- Host against real devices: `node scripts/probe-host.mjs host/.build/release/webhid-for-search-host` lists devices; add `--open <id> --send <reportId> <hex> --wait <ms>` to talk to one.
- Release zip: `scripts/release.sh <version>`.
- How it fits together: [docs/DESIGN.md](docs/DESIGN.md).
