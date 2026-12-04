# Decisions

| Date | Choice | Why | Turned down |
|---|---|---|---|
| 2026-12-04 | Cask + small Swift host + MV3 extension (user) | Clean install/remove; only a subset of WebHID needed at first | Porting OpenPolyfill/WebHID (Firefox-only pieces, Rust daemon) |
| 2026-12-04 | Ad-hoc signing; cask strips quarantine in postflight (user) | No Developer ID on this Mac | Developer ID + notarization |
| 2026-12-04 | Host is policy-light: enumerate, parse descriptors, protected-report filter, I/O. Grants, chooser, routing live in the extension worker | One owner per state; descriptor knowledge stays with the parser, user decisions stay with the UI | Host owning grants (safari-webusb shape): duplicates per-origin state the worker already sees |
| 2026-12-04 | Extension folder at fixed `~/Library/Application Support/WebHID for Search/extension` | Search derives unpacked ids from the real path and ignores `key`; Homebrew's versioned paths would change the id each upgrade | Extension inside Caskroom/Cellar |
| 2026-12-04 | Names: repo/cask `webhid-for-search`, host `dev.momepp.webhid_for_search` | Small decision | — |
| 2026-12-04 | No virtual HID device in tests | `IOHIDUserDeviceCreateWithProperties` fails without `com.apple.developer.hid.virtual.device`; ad-hoc signing with it is SIGKILLed (tried) | — |
| 2026-12-04 | `requestDevice` cancel resolves `[]` | WebHID spec and Chrome do; first design said NotFoundError | NotFoundError |
| 2026-12-04 | WebHID only in frames same-origin with the top-level page | Approximates the `hid` permissions-policy default `'self'`; stops third-party iframes collecting grants (review finding 5) | Grants per iframe origin |
| 2026-12-04 | In-page chooser hardened: top-layer popover, a fresh gesture per chooser, 500 ms click guard | Search has one window, so an extension-owned chooser window is uncertain (review finding 4) | `chrome.windows.create` popup chooser |
| 2026-12-04 | Cask uses `postflight_steps` running `webhid-for-search-host --register`/`--unregister`, plus `uninstall rmdir:` | Homebrew 7 deprecates Ruby `postflight`; steps cannot compute the id, so the host does. `uninstall delete:` runs as root and on upgrade removes the extension before the artifact moves back (review finding 1) | Ruby `postflight`/`uninstall_postflight`; `uninstall delete:` |
| 2026-12-04 | Manifest in `~/Library/Application Support/Chromium/NativeMessagingHosts` | Homebrew's cask sandbox gets EPERM creating `Google/Chrome` (tested); Search also reads the Chromium folder; Chrome's own folder stays untouched | `Google/Chrome/NativeMessagingHosts` |
| 2026-12-04 | Cask clears quarantine before `--register` | Homebrew's sandboxed run of the quarantined ad-hoc host is SIGKILLed (tested); Search starts it either way | No quarantine step |
| 2026-12-04 | Oversize reports clamped to 65535 bytes | The host must not trap on any descriptor on the Mac; Chromium ignores such reports instead, no user-visible difference | Ignoring them as Chromium does |
