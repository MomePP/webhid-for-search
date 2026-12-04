# Decisions

| Date | Choice | Why | Turned down |
|---|---|---|---|
| 2026-12-04 | Cask + small Swift host + MV3 extension (user) | Clean install/remove; only GoGo's subset of WebHID needed | Porting OpenPolyfill/WebHID (Firefox-only pieces, Rust daemon) |
| 2026-12-04 | Ad-hoc signing; cask strips quarantine in postflight (user) | No Developer ID on this Mac | Developer ID + notarization |
| 2026-12-04 | Host is policy-light: enumerate, parse descriptors, protected-report filter, I/O. Grants, chooser, routing live in the extension worker | One owner per state; descriptor knowledge stays with the parser, user decisions stay with the UI | Host owning grants (safari-webusb shape): duplicates per-origin state the worker already sees |
| 2026-12-04 | Extension folder at fixed `~/Library/Application Support/WebHID for Search/extension` | Search derives unpacked ids from the real path and ignores `key`; Homebrew's versioned paths would change the id each upgrade | Extension inside Caskroom/Cellar |
| 2026-12-04 | Names: repo/cask `webhid-for-search`, host `dev.momepp.webhid_for_search` | Small decision | — |
| 2026-12-04 | No virtual HID device in tests | `IOHIDUserDeviceCreateWithProperties` fails without `com.apple.developer.hid.virtual.device`; ad-hoc signing with it is SIGKILLed (tried) | — |
