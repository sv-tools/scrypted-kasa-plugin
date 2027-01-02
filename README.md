# scrypted-kasa

[![npm version](https://img.shields.io/npm/v/scrypted-kasa.svg)](https://www.npmjs.com/package/scrypted-kasa)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Adds support for the TP-Link Kasa device family to [Scrypted](https://www.scrypted.app): cameras, plugs/outlets,
switches/dimmers, and bulbs — including Matter-era KLAP and TPAP models (KS205, KS225,
EP40M). Discovery is unified — UDP/9999 and UDP/20002 sweeps run together and the plugin
routes each device to the right Scrypted interfaces.

## Installation

In Scrypted:

1. Open the **Plugins** page.
2. Choose **Install** and enter `scrypted-kasa`.
3. The plugin appears as **Kasa Plugin** in the device list — see [Setup](#setup) below.

## Cameras

- Supports both pre-2.4 firmware (HTTP Basic auth + standard HTTPS) and **2.4.x camera
  firmware** (e.g. EC70/EC71 HW 4.0 on firmware 2.4.3), automatically switching `:10443`
  controls to **TPAP (SPAKE2+)** and fetching the local media key via `get_media_psk` to
  open `:19443` (stream/snapshot) and `:18443` (talk) over **TLS-PSK** — no cloud or NOC
  enrollment required.
- Reads the camera's proprietary multipart stream (HTTPS port 19443, `/https/stream/mixed`)
  and re-streams H.264 video + G.711 µ-law audio over local RTSP for Scrypted, HomeKit, the
  NVR, etc.
- Streams talk audio back to the camera's speaker via the camera's separate uplink endpoint
  (HTTPS port 18443, `/https/speaker/audio/g711block`) — usable from HomeKit and any other
  Scrypted client that supports two-way audio.
- Exposes the camera's spotlight (when present, e.g. KC420WS) as an `OnOff` child light
  device in the same room as the camera. Driven by the LINKIE2 control protocol on port
  10443.
- Exposes the camera's siren (when present) as an `OnOff` child siren device, also in
  the camera's room. HomeKit shows it as a switch inside the camera accessory. Triggering it turns the siren on; the camera auto-stops after the
  duration configured in the Kasa app (default 30 s).
- Exposes the camera's own on/off ("camera off" in the Kasa app) as a **Privacy Mode**
  child switch. On turns the camera off, which stops video for every client, not just
  HomeKit, so it suits home/away automations. While the camera is off, stream attempts fail
  with a short "turned off" message instead of an error, and video resumes on its own when
  it's turned back on. The camera also exposes this state as a `PrivacyMode` interface. A
  HomeKit plugin with PrivacyMode support binds it to the camera's on/off in the Home app
  (including Home/Away camera modes). That needs HomeKit Secure Video recording (a motion
  source, or HomeKit Secure Video 3) and is turned on per camera with the HomeKit plugin's
  **Camera Privacy Mode** setting. Home hubs reapply the Home app's camera mode whenever
  they reconnect, so turning the camera on or off here or in the Kasa app only lasts until
  then.
- Exposes the camera's **status LED** as the camera's own `OnOff` interface, so HomeKit's
  per-camera "Link Status Indicator" toggle drives the LED.
- Exposes **pan/tilt** (when present, e.g. KC410S) as the camera's own `PanTiltZoom`
  interface: step moves in the Scrypted and NVR camera views, plus the viewpoints saved in
  the Kasa app as presets. HomeKit has no pan/tilt support, so this is not visible there.
- **Motion events from camera** (per-camera setting, off by default): uses the camera's own
  motion detection as the camera's `MotionSensor`, read over LINKIE2 once a second
  (`smartlife.cam.ipcamera.vod.get_detect_event_state`). No video is decoded on the server.
  Sensitivity and zones come from the Kasa app, and person detection or a doorbell ring also
  count as motion. Motion stays on for 10 s after the camera last reports it. With Video
  Analysis on the same camera, its **Built-In Motion Sensor** option picks which detector wins.
- **Snapshots from camera** (per-camera setting, off by default): answers snapshot requests
  from the camera's own JPEG endpoint (`/https/stream/snapshot.jpg` on port 19443) instead of
  decoding a frame from the video stream. It takes about half a second and works while the
  stream is in use, but the image is a fixed 640x360. If the camera fails a snapshot or takes
  longer than about 3 s, the last good one is returned instead (for up to 10 minutes, and never
  while the camera is turned off or for an event snapshot such as a motion notification).
- Adds a **Disconnect video stream** toggle to the camera's Settings tab (off by default).
  Because Kasa cameras only accept one live video stream at a time, turning this on closes
  Scrypted's stream connection and pauses reconnects so another app or system can connect
  to the camera. Controls keep working (and snapshots/motion if **Snapshots from camera** /
  **Motion events from camera** are enabled), while video-based snapshots and motion
  detection pause until you turn it back off.
- Adds a **Reboot camera** button to the camera's Settings tab
  (`smartlife.cam.ipcamera.system.set_reboot` over LINKIE2). Useful when the video stream
  stops — connection refused on port 19443 while the control port still answers — which
  otherwise needs a power cycle. The camera is back after about 30 s.
- Shows **SD card** status (`smartlife.cam.ipcamera.sdCard.get_sd_card_state`) in Settings
  and the Readme tab, and exposes a **Format SD card** button (`set_format_sd_card`) when
  a microSD card is inserted.

## Plugs / Switches / Dimmers / Bulbs (legacy IOT protocol)

Each device class is its own implementation, descended from a shared `KasaIotDevice`
base that holds the relay protocol:

- **`KasaPlug`** — plain plugs/outlets (HS100/HS103/HS105/HS107/HS110/KP100/...). `OnOff`,
  `ScryptedDeviceType.Outlet`.
- **`KasaSwitch`** — plain wall switches (HS200/HS210/KS200/...). `OnOff`,
  `ScryptedDeviceType.Switch`.
- **`KasaDimmer`** — dimmer plugs and switches (HS220 plug, KS230 3-way switch). `OnOff` +
  `Brightness`, `ScryptedDeviceType.Light` (dimmable devices are exposed as lights since
  they're almost always wired to a light fixture, matching the Kasa app's UX).
- **`KasaBulb`** — smart bulbs (LB1xx, KL1xx). `OnOff` + `Brightness`, plus
  `ColorSettingHsv` for color bulbs and `ColorSettingTemperature` for variable-temperature
  bulbs.

Plugs, switches and dimmers that report a status LED get a **Status LED** toggle in their
Settings.

Devices with energy monitoring (HS110, KP115, KP125, EP25, ...) show live power, voltage,
current and total energy on their Settings and Readme tabs, plus today's and this month's
usage. The Readme tab also lists daily usage for the last 30 days and monthly usage for the
last 12 months, read from the totals the plug keeps itself, so no history is stored in
Scrypted.

Multi-outlet legacy plug strips (HS300, KP303) aren't modeled yet — discovery skips them.

If a legacy device stops answering after a firmware update (seen on KP115 firmware 1.1.1),
turn on **Third-party Compatibility** in the Kasa app (**Me** → **Settings**) to reopen
TCP/UDP 9999.

## Matter-era Switches & Plugs (KLAP & TPAP)

Matter-capable switches, dimmers, and plugs (such as KS205, KS225, and EP40M) have no
TCP/UDP 9999 interface; instead they advertise over UDP/20002 (TDP v2) and speak TP-Link's
local HTTP SMART protocol over either **KLAP v2** or **TPAP** (SPAKE2+ / AES-128-CCM on
newer firmware):

- **`KasaKlapPlug`** — single-outlet and multi-outlet plugs (e.g. EP40M, which automatically
  publishes its child outlets as individual `Outlet` devices).
- **`KasaKlapSwitch`** — wall switches (e.g. KS205). `OnOff`, `ScryptedDeviceType.Switch`.
- **`KasaKlapDimmer`** — dimmer switches (e.g. KS225). `OnOff` + `Brightness`,
  `ScryptedDeviceType.Light`.

When supported by the device firmware, all three expose a **Status LED** toggle in
Settings; all poll every 30 s for external changes and update their reported firmware
version automatically after OTA updates. If a firmware update switches a device between
KLAP and TPAP (for example, KS205 or EP40M upgrading to firmware 1.4.0+), the plugin
detects the change on the next poll or command — as well as during **Refresh devices** —
and switches transport automatically.

- **Matter-only / factory-unbound units** authenticate automatically using TP-Link's built-in
  default credentials (KLAP `test@tp-link.net` / `test`, or TPAP MAC-derived default
  passcode), so no Kasa cloud account is required.
- **Kasa cloud-bound units** authenticate using your Kasa account email and password.

[docs/PROTOCOL.md](docs/PROTOCOL.md) documents every endpoint the plugin uses — including
[KLAP](docs/PROTOCOL.md#matter-era-switches-and-plugs-klap) and
[TPAP](docs/PROTOCOL.md#tpap-spake2--aes-128-ccm-on-newer-firmware) — in enough
detail to write a driver in another language.

Tested camera models: KD110, KC200, KC401, KC410S, KC420WS, EC70, EC71.

## Setup

### Auto-discovery (recommended)

1. Install the plugin.
2. Open the plugin's page and click **Discover Devices**. Discovery for new devices runs
   only when you click the button. If an already-adopted device becomes unreachable (for
   example, after a router reboot rotates DHCP leases), the plugin automatically runs a
   throttled **Refresh devices** sweep (5-minute cooldown, latched per device so an
   unplugged device doesn't cause repeated scans) to pick up rotated IPs.
3. Every LAN-visible Kasa device appears in the list — cameras, plugs, switches, dimmers,
   and bulbs are all discovered together.
4. For each device you want to adopt, fill in the adoption form and click adopt:
   - **Name** — pre-filled with the device's alias or model; edit to taste.
   - **Room** — optional, picked from a dropdown of rooms already in use by other
     Scrypted devices, or type a new one.
   - **Username** / **Password** *(cameras, and cloud-bound KLAP/TPAP devices)* — your Kasa
     account email and password. For Matter-only/unbound KLAP and TPAP devices, discovery
     verifies the built-in default credentials and pre-fills them automatically. After the
     first camera is configured, camera credentials are pre-populated from any other Kasa
     camera in Scrypted.

Adopted devices get their IP, port, name, model, MAC, serial number, and hardware
version populated automatically (HomeKit shows the hardware version as Hardware
Revision). The manufacturer is reported as `TP-Link Kasa`.

Discovery sweeps each connected /24 over UDP/9999 (legacy IOT & cameras), UDP/20002
(TDP v2 for Matter-era KLAP/TPAP devices), and TCP/10443 (read-only TPAP `discover`
probe for 2.4.x cameras that no longer answer UDP/9999):

- A **broadcast** probe on each port.
- A **paced unicast** probe at every IP on the subnet (~3 ms between sends).
  Some devices (e.g. KC420WS cameras) drop broadcast probes but still answer when the
  packet is addressed directly. Pacing keeps the kernel/network from coalescing or
  dropping the burst.

If a device is on a different VLAN/broadcast domain or a non-/24 subnet, use the manual
setup below.

### Manual setup

1. Install the plugin.
2. Use **Add Device** to create a new device. The Add form takes:
   - **Type** — Camera, Plug, Switch, Dimmer, Bulb, KLAP Plug, KLAP Switch, or KLAP Dimmer.
   - **Name** — required.
   - **Room** — optional, with the same dropdown of existing rooms as the discovery flow.
3. After creation, open the device's settings and fill in:
   - **IP Address** of the device on your LAN
   - **Port** (default 19443 for cameras, 80 for KLAP/TPAP devices, 9999 for legacy IOT)
   - For cameras and cloud-bound KLAP/TPAP devices: **Username** + **Password** (your Kasa
     account email + password); for KLAP/TPAP devices you can also select **Transport**
     (`KLAP` or `TPAP`, auto-switches if firmware changes)

## How it works

### Receive (camera → Scrypted)

- The plugin opens a single HTTPS connection to the camera on port 19443 and parses the
  `multipart/x-mixed-replace` body, splitting it into video parts (`video/x-h264`,
  annex-b) and audio parts (`audio/g711u`).
- It scans the first H.264 frames for SPS (NAL 7) and PPS (NAL 8) and inlines them into
  the locally served SDP as `sprop-parameter-sets` + `profile-level-id`. This lets short
  -timeout consumers (HomeKit, browser players) pick up the codec immediately.
- It then packetizes the raw H.264 and G.711 µ-law streams as RTP itself (no ffmpeg) and
  serves them from a local RTSP server that Scrypted reads from.

### Talk (Scrypted → camera speaker)

- When a client engages two-way audio, the plugin opens a long-lived chunked POST to
  `https://<ip>:18443/https/speaker/audio/g711block` and ffmpeg-transcodes the client's
  audio to 8 kHz mono G.711 µ-law.
- Each 20 ms (160 byte) audio block is wrapped in a `multipart/x-mixed-replace` part with
  `Content-Type: audio/g711u` and streamed to the camera. Empty `audio/heartbeat` parts
  are sent every 3 s during silence to keep the connection alive.

### Spotlight / control plane

- Non-streaming features go through the camera's "LINKIE2" RPC on port 10443. Wire format:
  HTTPS POST `/data/LINKIE2.json`, body `application/x-www-form-urlencoded` with a single `content=<base64(xor_ab(json))>` field. The XOR-AB autokey
  cipher is the same one used by Kasa's UDP/9999 discovery protocol.
- On adoption (and whenever credentials change) the plugin queries these LINKIE2 endpoints
  serially:
  - `smartlife.cam.ipcamera.dayNight.get_force_lamp_state` — if it returns `on`/`off`, a
    child `OnOff` light device named "<camera> Spotlight" is registered in the camera's
    room.
  - `smartlife.cam.ipcamera.siren.get_state` — same pattern; produces a "<camera> Siren"
    switch child device.
  - `smartlife.cam.ipcamera.switch.get_is_enable` — produces a "<camera> Privacy Mode"
    switch child device, inverted: on means `set_is_enable` `off`, and adds `PrivacyMode`
    to the camera's own interfaces. A turned-off camera keeps its stream port open but
    answers HTTP 503.
  - `smartlife.cam.ipcamera.led.get_status` — drives the camera's own `OnOff` so HomeKit
    can bind its `CameraOperatingModeIndicator` (a.k.a. "Status Light") characteristic to
    it. Enable **Link Status Indicator** in the HomeKit plugin's per-camera settings to
    activate the binding.
- Toggling any of the three calls the matching `set_*` method with `{"value": "on"|"off"}`.
- `smartlife.cam.ipcamera.ptz.get_capability` — if it succeeds, `PanTiltZoom` is added to
  the camera and `get_all_preset` populates its presets. Fixed-lens models answer with
  `-10008` and are left alone. Moves use `set_move` with `{"direction":
  "left"|"right"|"top"|"bottom", "speed": 1-10}`, where speed is the step size of a single
  discrete step (Scrypted's -1..1 magnitude maps to `ceil(|v| * 10)`); presets use
  `set_run_to_preset` with `{"index": n}`. There is no absolute-position, home, or zoom
  command, so those PTZ movements are rejected.

## Notes / limitations

- **Authentication** uses the cloud account password. All three endpoints take Basic auth
  with the plain Kasa email as the username; the password format differs by endpoint —
  receive uses base64(plaintext), talk and LINKIE2 use md5_hex(plaintext). The plugin
  uses each in the right place.
- LINKIE2 requests must include a `User-Agent: Kasa/...` header and the `Authorization`
  header on the very first request — the camera silently drops requests without them.
- The camera presents a self-signed TLS certificate; certificate verification is disabled.
- **One live stream connection per camera.** The camera serves a single client on the live
  stream (`/https/stream/mixed` on port 19443); a second connection opens at the TCP level but
  stalls in the TLS handshake until it times out. The snapshot endpoint on the same port isn't
  affected. Scrypted's rebroadcast (prebuffer) plugin holds that one connection
  and fans it out to HomeKit, the NVR and other clients, so keep it enabled. Another local
  client (a second NVR, a manual `curl`) can't connect to the stream while Scrypted holds it —
  enable **Disconnect video stream** in the camera's Settings tab whenever you want to free
  the stream slot for another app or test tool.
- Auto-discovery sweeps the local /24 only. Larger subnets (e.g. /23) are skipped to
  avoid flooding.

## Development

```bash
git clone https://github.com/sv-tools/scrypted-kasa-plugin.git
cd scrypted-kasa-plugin
npm install
```

Common scripts:

| Command | Purpose |
|---|---|
| `npm run build` | Webpack bundle into `out/main.nodejs.js` (+ `plugin.zip`) |
| `npm run fmt` | Format `src/**/*.ts` with prettier |
| `npm run fmt:check` | Verify formatting — what CI runs |
| `npm run lint` | ESLint |
| `npm run lint:fix` | ESLint with auto-fix |
| `npm run scrypted-deploy <host>` | Build and deploy to a Scrypted server |

CI on every PR runs `fmt:check`, `lint`, and `build`. Releases publish to npm
automatically when a `v*` tag is pushed (e.g. `git tag v1.2.3 && git push --tags`).
The publish workflow signs the package with [npm provenance](https://docs.npmjs.com/generating-provenance-statements)
via GitHub OIDC.

## License

MIT — see [LICENSE](LICENSE).
