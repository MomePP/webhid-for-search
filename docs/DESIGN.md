# Design

WebHID (`navigator.hid`) for the [Search](https://github.com/driceroland/Search)
browser, which runs on WebKit and has no WebHID. A Chrome MV3 extension
supplies the page API; a small Swift native messaging host does the device
I/O with IOKit. A Homebrew cask installs and removes both.

First target: `code-coach.gogoboard.org` (GoGo Board 7). It uses
`getDevices`, `requestDevice` with `vendorId`/`productId`/`usagePage`
filters, `connect`/`disconnect` events, `collections[].usagePage`, `open`,
`close`, `opened`, `productName`, `vendorId`, `productId`,
`sendReport(0, data)` and `inputreport`. The rest of the WebHID API is
implemented too.

## Pieces and who owns which state

```
page (MAIN world)          extension/page.js
  navigator.hid, HIDDevice, events, HIDDevice identity per page
      │ MessagePort (handed over once through window.postMessage)
bridge (ISOLATED world)    extension/bridge.js
  user-activation check, device chooser overlay, relay
      │ chrome.runtime port, one per frame
worker (service worker)    extension/background.js
  permissions per origin, filter matching, open counts, input routing
      │ chrome.runtime.connectNative("dev.momepp.webhid_for_search")
host (Swift)               host/  → webhid-for-search-host
  enumeration, report descriptor parsing, protected-report policy, I/O
      │ IOHIDManager / IOHIDDevice
device
```

| State | Owner |
|---|---|
| Which devices exist, open IOHIDDevice handles, descriptor-derived collections, protected report ids | host |
| Which origin may use which device, which frame opened which device | worker |
| `HIDDevice` objects (one per device id per page), `opened` flag seen by the page | page |
| Chooser UI and the user's pick | bridge |

The page never reaches the worker except through the bridge, and never
reaches the host except through the worker. The worker takes the origin from
`port.sender` (never from a message). A grant only comes from a trusted click
in the bridge's chooser.

WebHID works only in frames whose origin is the top-level page's origin
(`sender.origin` against the origin of `sender.tab.url`), close to the `hid`
permissions policy's default `'self'` in Chrome. The worker answers every
request from any other frame, or from a sender without a tab, with
`SecurityError` and sends it no events. Grants are keyed by that origin, so a
third-party iframe never gets a grant of its own.

## Host protocol

Chrome native messaging framing: 4-byte little-endian length, then UTF-8
JSON. Binary report data is base64 (`data`). Search starts the host with one
argument, the caller origin `chrome-extension://<id>/`; stderr goes to
`/dev/null`. The host exits when stdin closes.

Requests (worker → host) carry an integer `id`; each gets exactly one reply.

| op | fields | reply |
|---|---|---|
| `list` | | `{id, ok: true, devices: DeviceInfo[]}` |
| `open` | `device` | `{id, ok: true}` |
| `close` | `device` | `{id, ok: true}` |
| `send` | `device`, `type`: `"output"` or `"feature"`, `reportId`, `data` | `{id, ok: true}` |
| `receive` | `device`, `reportId` (feature report) | `{id, ok: true, data}`; `data` starts with the report id byte, `0` included, as Chrome returns it |

Failure: `{id, ok: false, error: {name, message}}`, `name` a DOMException
name: `NotFoundError` (no such device), `InvalidStateError` (not open),
`NotAllowedError` (protected report, or macOS refused: Input Monitoring),
`NetworkError` (I/O failed).

Events (host → worker), no `id`:

| event | fields |
|---|---|
| `added` | `device: DeviceInfo` (devices that arrive after the host starts; `list` covers the rest) |
| `removed` | `device` (id) |
| `input` | `device`, `reportId`, `data` (without the report id byte) |

`DeviceInfo`:

```
{ id: string,            // IORegistry entry id, hex; stable for one attachment
  vendorId, productId: number,
  productName: string,
  serialNumber: string,  // "" when none; used for remembered grants only, never given to pages
  collections: HIDCollectionInfo[] }   // WebHID spec shape, protected reports removed
```

`HIDCollectionInfo` and `HIDReportItem` follow the WebHID spec
(https://wicg.github.io/webhid/) field for field, parsed from the device's
report descriptor (`kIOHIDReportDescriptorKey`).

### Protected reports

As Chromium does: collections with usage page FIDO (`0xF1D0`), and Generic
Desktop (`0x01`) usages Pointer `0x01`, Mouse `0x02`, Keyboard `0x06`, Keypad
`0x07`, System Control `0x80` are protected. Their reports are removed from
`collections`. `send`/`receive` accept only report ids that an unprotected
collection declares; `input` with any other id is dropped. A device left with
no unprotected report is not listed. This
also means a keyboard interface is never opened, so macOS never asks for
Input Monitoring for it.

### Report bytes on macOS

- Input callback: when the descriptor uses report ids, byte 0 of the
  callback buffer is the id; strip it. Otherwise `reportId` is 0.
- `send`: `IOHIDDeviceSetReport(type, reportId, bytes)` with
  `bytes = reportId != 0 ? [reportId] + data : data`.
- `receive`: buffer of max feature size + 1. Report id 0: read into
  `buf + 1`, `buf[0] = 0`. Otherwise read into `buf` (id included). Return
  the bytes read, id byte first.
- Report sizes come from the descriptor's Report Size × Report Count sums,
  computed in 64 bits and capped at 65535 bytes per report as Chromium does,
  so a malformed descriptor cannot crash the host or make it allocate a huge
  input or feature buffer.

## Extension

MV3, classic scripts, no build step, no dependencies.

- `manifest.json`: `background.service_worker`, permissions `nativeMessaging`
  and `storage`; content scripts at `document_start`, `all_frames`, matching
  `https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`: `bridge.js`
  (ISOLATED) and `page.js` (`"world": "MAIN"`). Search supports `MAIN` world
  content scripts (its own passkey patch uses one).
- `page.js` defines `HID`, `HIDDevice`, `HIDInputReportEvent`,
  `HIDConnectionEvent` and `navigator.hid` in secure contexts when
  `navigator.hid` is absent. The bridge connection is opened lazily on first
  use of the API, so a page that never touches WebHID costs one parsed
  script and nothing more. A `connect`/`disconnect` listener or `onconnect`/
  `ondisconnect` handler counts as use: it sends `watch`, which registers the
  frame and starts the host so the page hears plugs and unplugs. When the
  worker stops and the bridge's port closes, the page reopens the devices it
  had open over a new connection; one it cannot reopen gets `disconnect` and
  `opened = false` once the listeners return. `opened` stays `true` while
  `disconnect` listeners run, as in Chrome; some sites check it in their handler.
- `bridge.js` checks `navigator.userActivation.isActive` for
  `requestDevice` (`SecurityError` otherwise), shows the chooser in a closed
  shadow root, accepts only `isTrusted` input. Cancel, Escape or a click
  outside resolves `[]`, as the spec and Chrome do. The chooser runs inside
  the page, which can draw over it or restyle it, so the bridge hardens it:
  - the chooser's host element is a `popover="manual"` shown with
    `showPopover()`, so it sits in the top layer above any `z-index`. A
    `MutationObserver` puts back its inline `!important` style and strips
    attributes the page adds. If the page hides it or opens its own popover,
    the bridge shows the chooser on top again. If the page removes it, the
    chooser resolves `[]`;
  - clicks on the chooser's controls (and Enter or Space, which arrive as
    clicks) are ignored for 500 ms after it appears or is raised again;
  - after a chooser closes, `requestDevice` throws `SecurityError` until a
    trusted `pointerdown` or `keydown` (not Escape, not a key repeat) happens
    on the page. Clicks inside the chooser give the page activation too, and
    without this the page could reopen the chooser after every Cancel.

  An extension-owned window would be the stronger fix, but Search's
  one-window model makes that uncertain.
- `background.js`:
  - connects to the host on the first frame that uses WebHID and
    disconnects 30 s after the last such frame goes;
  - grants: devices with a serial number are remembered in
    `chrome.storage.local` by vendor id, product id and serial; devices
    without one are granted for that attachment only (`chrome.storage.session`,
    by device id), and the grant ends when the host reports the device
    removed or starts without it in its list;
  - opens the host device on the first `open` from any frame and closes it
    after the last frame closes it or goes away;
  - sends `input` only to the frames that opened the device, and
    `connect`/`disconnect` only to frames whose origin holds a grant;
  - host missing (connectNative fails): `getDevices` resolves `[]`,
    `requestDevice` rejects `NotFoundError` with the install command.
  - host crash: every granted device gets `disconnect`; while frames
    remain, the worker restarts the host after 1 s, doubling up to 60 s
    when it keeps crashing, and sends `connect` for each granted device
    the new host lists to the frames that saw the crash.
- Action popup: the granted devices per site, each with Remove.

## Packaging

Release asset `webhid-for-search-<version>.zip`: `webhid-for-search-host`
(universal, ad-hoc signed) and `extension/`. Cask
`momepp/tap/webhid-for-search` (repo MomePP/homebrew-tap):

- `binary "webhid-for-search-host"`;
- `artifact "extension"` to
  `~/Library/Application Support/WebHID for Search/extension`, a path that
  never changes, because Search derives an unpacked extension's id from
  SHA-256 of its real path (`Crx.unpackedID`: first 16 bytes, each nibble
  as `a`+n) and ignores the manifest `key`;
- `postflight_steps`: run `webhid-for-search-host --register`. The host
  computes the id from the real path of that folder and writes
  `~/Library/Application Support/Chromium/NativeMessagingHosts/dev.momepp.webhid_for_search.json`
  with `allowed_origins: ["chrome-extension://<id>/"]` and `path` = the
  path it was invoked by, made absolute without resolving symlinks
  (`$(brew --prefix)/bin/webhid-for-search-host`, so upgrades keep
  working). Search reads that Chromium folder as well as Chrome's. Homebrew's
  cask sandbox cannot create `Google/Chrome` (macOS refuses with EPERM), and
  this keeps Chrome's own folder untouched. The host does this itself because
  a cask's declarative steps cannot compute the id, and Homebrew 7 deprecates
  Ruby `postflight`;
- `uninstall_preflight_steps`: run `webhid-for-search-host --unregister`,
  which deletes that JSON, then `Chromium/NativeMessagingHosts` and
  `Chromium` if each is empty;
- `uninstall rmdir:` only the now-empty `WebHID for Search` folder. Not
  `uninstall delete:`: it runs as root, and on upgrade it would remove the
  extension before the `artifact` stanza moves it back.

`postflight_steps` first removes the quarantine flag from the host:
macOS kills the quarantined, ad-hoc signed binary when Homebrew's sandbox
runs `--register`. Search itself starts it fine with or without the flag.

The user loads the folder once in Search › Settings › Extensions › Load
Unpacked. After an upgrade, Reload there picks up the new extension.
