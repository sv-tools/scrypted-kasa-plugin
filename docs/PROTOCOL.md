# TP-Link Kasa Local Protocols

This document describes the local network interfaces used by TP-Link Kasa devices in enough detail
to write a driver in any language. None of these interfaces require the TP-Link cloud at runtime;
cameras and Matter-era devices only need your Kasa account email and password, which they verify
locally.

Three protocol families are covered here, all implemented by this plugin:

| Family                                                               | Devices                              | Transport                          | Auth                            |
| -------------------------------------------------------------------- | ------------------------------------ | ---------------------------------- | ------------------------------- |
| [Smart home (IoT)](#smart-home-devices-plugs-switches-dimmers-bulbs) | plugs, wall switches, dimmers, bulbs | TCP 9999, XOR-obfuscated JSON      | none                            |
| [Cameras](#cameras)                                                  | indoor/outdoor cameras, doorbells    | HTTPS on 19443, 18443, 10443       | Kasa account, HTTP Basic (or TPAP + TLS-PSK on 2.4.x) |
| [Matter-era switches and plugs](#matter-era-switches-and-plugs-klap) | KS205, KS225, EP40M                  | HTTP on TCP 80, KLAP v2 or TPAP    | Kasa account or factory default |

Cameras and legacy smart home devices answer the [UDP 9999 discovery](#discovery-udp-9999) probe.
Matter-era switches and plugs do not listen on port 9999 at all; they are discovered on
[UDP port 20002](#discovery-port-20002) using TP-Link's TDP v2 binary envelope.

The devices verified with this plugin are listed under [Tested devices](#tested-devices).

## Contents

- [XOR autokey cipher](#xor-autokey-cipher)
- [Discovery (UDP 9999)](#discovery-udp-9999)
- [Smart home devices (plugs, switches, dimmers, bulbs)](#smart-home-devices-plugs-switches-dimmers-bulbs)
- [Cameras](#cameras)
    - [Authentication](#camera-authentication)
    - [Live stream](#live-stream-get-httpsstreammixed)
    - [Snapshot](#snapshot-get-httpsstreamsnapshotjpg)
    - [Audio-only stream](#audio-only-stream-get-httpsstreamaudiowavpcm)
    - [Talk (two-way audio)](#talk-post-httpsspeakeraudiog711block)
    - [LINKIE2 control API](#linkie2-control-api-post-datalinkie2json)
    - [Newer camera firmware (2.4.x): TPAP and TLS-PSK](#newer-camera-firmware-24x-tpap-and-tls-psk)
- [Matter-era switches and plugs (KLAP)](#matter-era-switches-and-plugs-klap)
- [Tested devices](#tested-devices)
- [References](#references)

## XOR autokey cipher

Discovery, the smart home protocol, and the camera control API all obfuscate their JSON payloads
with the same byte-wise XOR autokey cipher. This is a fixed obfuscation transform rather than real
encryption.

- The key starts at `0xAB` (171).
- In both directions, each **ciphertext** byte becomes the key for the next byte.

```
encrypt(plain):              decrypt(cipher):
  key = 0xAB                   key = 0xAB
  for each byte p:             for each byte c:
    c = key XOR p                p = key XOR c
    emit c                       emit p
    key = c                      key = c
```

Test vector: `{"system":{"get_sysinfo":{}}}` (29 bytes, UTF-8) encodes to:

```
d0f281f88bff9af7d5ef94b6d1b4c09fec95e68fe187e8caf08bf68bf6
```

## Discovery (UDP 9999)

Send the obfuscated `{"system":{"get_sysinfo":{}}}` payload (the exact 29-byte test vector above,
with no length prefix) as a UDP datagram to port 9999. Every Kasa device on the network that still
supports the legacy `system.get_sysinfo` command replies from port 9999 with a single datagram
containing its obfuscated system info JSON.

On cameras, port 9999 (both UDP and TCP) is handled by the `ulinkied` daemon, which accepts only
`system.get_sysinfo` over UDP and rejects any other command. Matter-era switches and plugs have no
port 9999 listener and no `get_sysinfo` command in their firmware at all, so they will not respond
to this probe (see [Matter-era switches and plugs (KLAP)](#matter-era-switches-and-plugs-klap)).

Addressing:

- Broadcast to `255.255.255.255` and to each network interface's subnet broadcast address.
- Some cameras (for example, the KC420WS) **ignore broadcast probes** but answer unicast probes.
  To find them, also send the probe directly to every host address on the local subnet. Pace the
  unicast sends (the plugin waits 3 ms between packets); a back-to-back burst of 254 datagrams
  gets dropped and cameras are missed.
- Listen on the same socket for about 2.5 s. Replies arrive from each device's IP address, which
  you then use for all subsequent requests.

### Reply

Smart home devices answer in the standard envelope:

```json
{
    "system": {
        "get_sysinfo": {
            "alias": "Garage Lights",
            "model": "EP25(US)",
            "deviceId": "8006…",
            "mac": "54:AF:97:2D:AA:24",
            "type": "IOT.SMARTPLUGSWITCH",
            "hw_ver": "1.0",
            "relay_state": 0,
            "feature": "TIM:ENE",
            "dev_name": "Smart Wi-Fi Plug Mini",
            "err_code": 0
        }
    }
}
```

Cameras return a differently structured JSON object: their identifying fields sit at a different
nesting depth and use `mic_mac` and `mic_type` instead of `mac` and `type`. A robust parser should
walk the JSON tree a few levels deep and pick the object containing the most identifying fields
(`model`, `alias`, `deviceId`/`dev_id`, `mac`/`mic_mac`, and `type`/`mic_type`).

Fields used:

| Field                                               | Meaning                                                                               |
| --------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `deviceId` (or `dev_id`)                            | Stable 40-hex-character device ID. Use it as the device's identity and serial number. |
| `alias`                                             | Name set in the Kasa app.                                                             |
| `model`                                             | Model string, e.g., `KC410S(US)`.                                                     |
| `mac` / `mic_mac`                                   | MAC address. Formatting varies (`54:AF:…` or `503DD1D278D4`).                         |
| `type` / `mic_type`                                 | Device family (see below).                                                            |
| `sw_ver`                                            | Software version.                                                                     |
| `hw_ver`                                            | Hardware revision, e.g., `1.0`.                                                       |
| `dev_name`                                          | Product description; distinguishes switches and dimmers from plugs.                   |
| `feature`                                           | Capability string; contains `ENE` for energy monitoring and `DIM` on some dimmers.    |
| `brightness`                                        | Present on dimmers.                                                                   |
| `is_color`, `is_variable_color_temp`, `is_dimmable` | Bulb capabilities (`1` = supported).                                                  |
| `children`                                          | Present (non-empty) on multi-outlet power strips.                                     |
| `relay_state`                                       | Plugs and switches: `1` = on, `0` = off.                                              |
| `light_state`                                       | Bulbs: current light state (see [Bulbs](#bulbs)).                                     |

### Classifying a device

| `type`                                                                            | Class                                                           |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `IOT.IPCAMERA`                                                                    | camera                                                          |
| `IOT.SMARTBULB`                                                                   | bulb                                                            |
| `IOT.SMARTPLUGSWITCH` with non-empty `children`                                   | multi-outlet strip (HS300, KP303; not supported by this plugin) |
| `IOT.SMARTPLUGSWITCH`, `dev_name` matches `switch` or `dimmer` (case-insensitive) | wall switch                                                     |
| `IOT.SMARTPLUGSWITCH`, otherwise                                                  | plug                                                            |

Treat a plug or switch as a **dimmer** if any of the following is true: `brightness` is a number,
`feature` contains `DIM`, or `dev_name` contains `dimmer`. The `dev_name` check is required for
the KS230 3-way dimmer, which omits both `brightness` and `DIM` while idle.

## Smart home devices (plugs, switches, dimmers, bulbs)

### Transport

- Open a TCP connection to port 9999 on the device. There is no TLS and no authentication.
- **Request framing:** a 4-byte **big-endian** payload length, followed by the XOR-obfuscated JSON.
  Because the cipher is byte-for-byte, the plaintext and ciphertext lengths are identical.
- **Response framing:** the same format. Read the 4-byte length prefix, read exactly that many
  bytes, then decrypt. Large replies (such as bulb state) often arrive across multiple TCP
  segments, so keep reading until all bytes have arrived.
- Opening a fresh connection per command (with a 5 s timeout) and closing it after receiving the
  reply works reliably.
- **Do not send concurrent requests to the same device:** parallel connections occasionally race
  and drop a reply.
- Some newer firmware (seen on KP115 1.1.1) closes TCP and UDP 9999 until **Third-party
  Compatibility** is enabled in the Kasa app (**Me → Settings**). Enabling that toggle does not
  help with Matter-era devices (KS205, KS225, EP40M): their firmware has no port 9999 listener at
  all (see [Matter-era switches and plugs (KLAP)](#matter-era-switches-and-plugs-klap)).

Framed test vector for `{"system":{"get_sysinfo":{}}}`:

```
0000001d d0f281f88bff9af7d5ef94b6d1b4c09fec95e68fe187e8caf08bf68bf6
```

### Envelope

Requests follow the shape `{"<module>":{"<method>":{<arguments>}}}`. Multiple modules or methods
can be combined in a single request. The response mirrors the request structure, replacing each
method's arguments with its result object. Every result includes an `err_code` (`0` = success).

```json
request:  {"system":{"set_relay_state":{"state":1}}}
response: {"system":{"set_relay_state":{"err_code":0}}}
```

### Commands

| Purpose                                          | Request                                                                      | Result                                                              |
| ------------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Read state                                       | `{"system":{"get_sysinfo":{}}}`                                              | system info, as in discovery                                        |
| Relay on/off (plugs, switches, dimmers)          | `{"system":{"set_relay_state":{"state":1}}}` (`0` = off)                     | `err_code`                                                          |
| Status LED (plugs, switches, dimmers)            | `{"system":{"set_led_off":{"off":1}}}` (`0` = LED on)                        | `err_code`; current state is `led_off` in `get_sysinfo`             |
| Dimmer brightness                                | `{"smartlife.iot.dimmer":{"set_brightness":{"brightness":N}}}`, N = 1–100    | `err_code`                                                          |
| Energy reading (devices with `ENE` in `feature`) | `{"emeter":{"get_realtime":{}}}`                                             | see below                                                           |
| Daily energy totals for one month                | `{"emeter":{"get_daystat":{"year":2026,"month":11}}}`                        | see below                                                           |
| Monthly energy totals for one year               | `{"emeter":{"get_monthstat":{"year":2026}}}`                                 | see below                                                           |
| Device clock                                     | `{"time":{"get_time":{}}}`                                                   | `{"year","month","mday","hour","min","sec","err_code"}`, local time |
| Bulb state change                                | `{"smartlife.iot.smartbulb.lightingservice":{"transition_light_state":{…}}}` | new light state                                                     |

For plugs, switches, and dimmers, poll `get_sysinfo` to read `relay_state` (`1` = on) and, on
dimmers, `brightness`. Devices do not push state changes; the plugin polls every 30 s to pick up
changes made in the Kasa app or via the physical button.

### Energy monitoring

`emeter.get_realtime` returns one of two unit schemas depending on the device:

| Milli-units       | Base units    |
| ----------------- | ------------- |
| `voltage_mv` (mV) | `voltage` (V) |
| `current_ma` (mA) | `current` (A) |
| `power_mw` (mW)   | `power` (W)   |
| `total_wh` (Wh)   | `total` (kWh) |

Inspect which keys are present rather than guessing the schema from the model name. A non-zero
`err_code` indicates no reading is available.

Energy-monitoring plugs also store their own usage history (the same data shown in the Kasa app's
charts):

```json
{"emeter":{"get_daystat":{"day_list":[
  {"year":2026,"month":11,"day":9,"energy_wh":21},
  {"year":2026,"month":11,"day":10,"energy_wh":4}],"err_code":0}}}

{"emeter":{"get_monthstat":{"month_list":[
  {"year":2026,"month":7,"energy_wh":1052},
  {"year":2026,"month":11,"energy_wh":118}],"err_code":0}}}
```

- Both `year` and `month` are required for `get_daystat`; omitting either returns `err_code: -3`
  ("invalid argument").
- Days and months with zero usage are omitted from the lists; treat missing entries as `0`.
- Devices using the base-unit schema report `energy` (in kWh) instead of `energy_wh`.
- Dates follow the plug's local clock. Determine "today" from `time.get_time` rather than the
  client's clock, which may be in a different time zone.
- Multiple methods under the same module can be batched in one request, such as
  `{"emeter":{"get_daystat":{…},"get_monthstat":{…}}}`, and the reply includes both results.
  Because each method name can appear only once per JSON object, fetching two different months of
  daily totals requires two requests.

### Bulbs

All bulb changes go through a single method; include only the fields you want to change:

```json
{
    "smartlife.iot.smartbulb.lightingservice": {
        "transition_light_state": {
            "ignore_default": 1,
            "on_off": 1,
            "brightness": 80,
            "hue": 120,
            "saturation": 100,
            "color_temp": 2700
        }
    }
}
```

| Field               | Meaning                                                                                                                                                                                |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ignore_default`    | `1` merges your changes with the current state instead of resetting unspecified fields. Always send `1`.                                                                               |
| `on_off`            | `1` = on, `0` = off.                                                                                                                                                                   |
| `brightness`        | `0`–`100`.                                                                                                                                                                             |
| `hue`, `saturation` | `0`–`360`, `0`–`100`. Color bulbs only (`is_color` = 1).                                                                                                                               |
| `color_temp`        | Kelvin; color-temperature bulbs only (`is_variable_color_temp` = 1). Send `0` alongside `hue`/`saturation` to switch to color mode; otherwise some bulbs ignore the color coordinates. |

Read current state from `light_state` in `get_sysinfo`. When the bulb is **off**, `light_state`
contains only `on_off: 0`, and the saved settings are nested under `light_state.dft_on_state`:

```json
on:  {"on_off":1,"brightness":80,"hue":0,"saturation":0,"color_temp":2700,…}
off: {"on_off":0,"dft_on_state":{"brightness":80,"hue":0,"saturation":0,"color_temp":2700,…}}
```

The supported color temperature range varies by model and is not reported by `get_sysinfo`; the
plugin assumes 2700–6500 K.

## Cameras

A camera exposes its local HTTPS endpoints across three ports:

| Port  | Path                             | Purpose                                             | Password encoding |
| ----- | -------------------------------- | --------------------------------------------------- | ----------------- |
| 19443 | `/https/stream/mixed`            | live H.264 + G.711 stream                           | base64            |
| 19443 | `/https/stream/snapshot.jpg`     | JPEG snapshot                                       | base64            |
| 19443 | `/https/stream/audio/wavpcm`     | audio-only stream                                   | base64            |
| 18443 | `/https/speaker/audio/g711block` | talk to the camera's speaker                        | MD5               |
| 10443 | `/data/LINKIE2.json`             | control API (LED, spotlight, siren, PTZ, motion, …) | MD5               |

Notes from firmware analysis:

- **Control port (`10443`):** Hardcoded in the `ulinkied` daemon, which listens on
  `httpds://0.0.0.0:10443/` and also serves `/data/LINKIE.json` (an older envelope format) and
  `/data/NOAUTH.json` (for unauthenticated calls).
- **Stream and speaker ports (`19443`, `18443`):** Not hardcoded in the firmware—`ulinkied` reads
  them from device configuration (`local_server_port`, `pri_port`, `pub_port`), so other models or
  firmware builds are not guaranteed to use these exact port numbers.
- **Internal architecture:** The `/https/...` routes act as an HTTPS front end in front of
  internal loopback services: the media service on `127.0.0.1:8088` (`/vod/data/mixstream`,
  `/vod/data/picturestream`) and the speaker service on `127.0.0.1:8081`.

Common to all camera endpoints:

- **Self-signed TLS certificate:** There is no CA to validate against, so clients must disable
  certificate verification.
- **Preemptive HTTP Basic auth:** Send the `Authorization` header on the **first** request. Do not
  wait for a `401` challenge—LINKIE2 silently drops requests without valid credentials.

### Camera authentication

The Basic auth username is your Kasa account email. The password field is an **encoded form** of
your Kasa account password, and the required encoding depends on the endpoint. Each endpoint
rejects the other encoding.

| Endpoints                            | Password field                |
| ------------------------------------ | ----------------------------- |
| stream, snapshot, audio-only (19443) | `base64(password)`            |
| talk (18443), LINKIE2 (10443)        | lowercase hex `md5(password)` |

```
stream:  Authorization: Basic base64( email + ":" + base64(password) )
control: Authorization: Basic base64( email + ":" + hex(md5(password)) )
```

Example for `user@example.com` / `secret`:

```
stream:  Basic dXNlckBleGFtcGxlLmNvbTpjMlZqY21WMA==
control: Basic dXNlckBleGFtcGxlLmNvbTo1ZWJlMjI5NGVjZDBlMGYwOGVhYjc2OTBkMmE2ZWU2OQ==
```

Why the encodings are not interchangeable: the camera's HTTP library (`libtpsocket.so`) stores one
pre-encoded credential string per service, and its Basic auth check (`tphttp_authentication_check`)
performs a literal `strcmp` against the decoded `user:password` string. As a result, a service
registered with the MD5 hash will only ever match the MD5 form, and one registered with base64 will
only match base64. The same library also implements MD5-based HTTP Digest authentication
(`Digest realm="smarthome@tp-link.com", qop=..., nonce=..., opaque=...`), but none of the endpoints
used here challenge with Digest (which would require obtaining a nonce from a `401` response).

Unlike LINKIE2, the audio-only endpoint responds to unauthenticated requests with `401 Unauthorized`
and `WWW-Authenticate: Basic realm="smarthome@tp-link.com"`.

The credential cannot be changed from the LAN. `ulinkied` has a `set_change_local_password` method,
but it rejects anything that is not the cloud passthrough channel (`set_change_local_password must be
called by passthrough`); the per-service credentials are read from the camera's UCI account entry,
which only the `account.bind` / `account_change` / `account.check_new_password` paths in `ucloud`
write. `ulinkied` also publishes `/data/NOAUTH.json`, the list of endpoints that need no credential.

### Live stream: `GET /https/stream/mixed`

```
GET /https/stream/mixed HTTP/1.1
Host: <camera>:19443
Authorization: Basic <stream credentials>
Accept: */*
Connection: keep-alive
```

The response runs indefinitely as `multipart/x-mixed-replace;boundary=<boundary>`. Read the
boundary value from the response's `Content-Type` header. Each part has the form:

```
--<boundary>\r\n
Content-Type: video/x-h264\r\n
Content-Length: 12345\r\n
\r\n
<12345 bytes of payload>
```

| Part `Content-Type` | Payload                                                                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `video/x-h264`      | H.264 in Annex B format (NAL units with `00 00 01` / `00 00 00 01` start codes). SPS (NAL type 7) and PPS (type 8) arrive in-band before key frames. |
| `audio/g711u`       | G.711 µ-law, 8 kHz, mono.                                                                                                                            |

Parsing notes:

- Read each payload using its `Content-Length` header rather than scanning for the next boundary.
- Tolerate blank lines before a boundary, LF-only line endings, and mixed-case header names.
- Parts carry no timestamps. Timestamp each part on arrival—video and audio are interleaved in real
  time. For audio, advance the timestamp by the sample count (1 byte = 1 sample at 8 kHz) rather
  than wall-clock arrival time to avoid audible jitter.
- To build an SDP or decoder configuration up front, scan the initial video parts for SPS and PPS.
  Caching them per camera lets subsequent connections start without waiting for the first key
  frame; the in-band SPS/PPS sent before each key frame will supersede cached values anyway.
- Typical video (KC410S, KD110, KC420WS): 1920x1080, H.264 Main profile, 15 fps. The SPS omits a
  bitstream restriction block, so decoders cannot assume "no frame reordering" (some ffmpeg muxers
  warn about unset timestamps as a result).

Limits and failure modes:

- **One live stream per camera.** Opening a second connection to `/https/stream/mixed` while one is
  active succeeds at the TCP level and then **stalls in the TLS handshake** until timeout. Because
  the connection is not refused, it looks like a hang rather than an error. Fan out a single
  connection to all consumers. This limit applies only to `/https/stream/mixed`: snapshots and the
  audio-only stream work concurrently alongside an active live stream.
- **Camera turned off** (Privacy Mode / "camera off" in the Kasa app): port 19443 stays open, and
  requests return **HTTP 503**. Requests succeed again once the camera is turned back on.
- **Dead stream server:** Some cameras occasionally stop serving port 19443 (`ECONNREFUSED`) while
  port 10443 still responds. Only a reboot fixes this; see [`system.set_reboot`](#linkie2-methods).
- On weak Wi-Fi, the stream can pause for a few seconds and then resume. Avoid short read timeouts
  once the response headers have been received; rely on TCP keepalive to detect a dead connection
  instead.

### Snapshot: `GET /https/stream/snapshot.jpg`

```
GET /https/stream/snapshot.jpg HTTP/1.1
Authorization: Basic <stream credentials>
Accept: image/*
```

- Returns a single JPEG image of roughly 60–110 KB. The `Content-Type` header is `image/jpg`;
  verify the JPEG start-of-image marker (`FF D8`) rather than trusting the header alone.
- Resolution is always 640x360. The camera ignores query parameters (such as size, quality, or
  channel); for full resolution, grab a frame from the live stream instead.
- Works while the live stream is open.
- Returns **HTTP 503** while the camera is turned off.
- A normal response takes about 0.5 s. On weak Wi-Fi, requests may take several seconds or fail;
  callers that need low latency should cache the last good image as a fallback.
- The server supports HTTP keep-alive. If the camera closes an idle kept-alive connection, the next
  request on that socket will fail with a connection reset; retry once on a new connection.

### Audio-only stream: `GET /https/stream/audio/wavpcm`

Not used by this plugin.

```
GET /https/stream/audio/wavpcm HTTP/1.1
Authorization: Basic <stream credentials>
```

Response headers:

```
HTTP/1.1 200 OK
Server: umedia-servie,pcm
Content-Type: audio/x-wav
Content-Length: 115200000
Connection: close
```

- Streams a live WAV file: a standard 44-byte RIFF/WAVE header declaring 16-bit signed
  little-endian PCM, mono, 8000 Hz (16,000 bytes/s), followed by live microphone samples.
- The declared `Content-Length` of 115,200,000 bytes corresponds to 2 hours of audio; expect the
  camera to end the response after 2 hours and reconnect.
- Works alongside an open live stream without disrupting it.
- Returns `401 Unauthorized` with a Basic auth challenge if credentials are missing or invalid.

### Talk: `POST /https/speaker/audio/g711block`

Plays audio through the camera's speaker using one long-lived HTTP request per talk session:

```
POST /https/speaker/audio/g711block?playerId=<player id> HTTP/1.1
Host: <camera>:18443
Authorization: Basic <control credentials>
X-APP-ID: <player id>
Content-Type: multipart/x-mixed-replace;boundary=audio-boundary--
Transfer-Encoding: chunked
Connection: keep-alive
Accept: */*
```

- `<player id>` is `tty.` followed by 32 random alphanumeric characters. Generate a fresh ID per
  session (it is not negotiated with the camera) and pass it in both the `playerId` query parameter
  and the `X-APP-ID` header.
- The request body uses chunked transfer encoding and stays open for the entire session. Each audio
  part looks like:

    ```
    --audio-boundary--\r\n
    Content-Length: 160\r\n
    Content-Type: audio/g711u\r\n
    \r\n
    <160 bytes of G.711 µ-law>\r\n
    ```

- Send G.711 µ-law, 8 kHz, mono audio in **20 ms blocks of 160 bytes** in real time. This matches
  the Kasa app; do not aggregate into larger blocks. Write each part (headers, payload, and
  trailing CRLF) in a single write so it is transmitted as one HTTP chunk.
- Send an empty heartbeat part when the session starts and every 3 s thereafter so the camera keeps
  the connection alive during silence:

    ```
    --audio-boundary--\r\n
    Content-Length: 0\r\n
    Content-Type: audio/heartbeat\r\n
    \r\n
    \r\n
    ```

- End the session by closing the request body. The camera may also end the session on its own (it
  sends a response and closes the connection); stop sending if that happens.
- Disable Nagle's algorithm (`TCP_NODELAY`) on the socket; otherwise small parts are buffered and
  playback becomes choppy.

### LINKIE2 control API: `POST /data/LINKIE2.json`

Handles everything outside of audio and video streams: status LED, spotlight, siren, camera on/off,
pan/tilt, motion state, and reboot.

#### Request

```
POST /data/LINKIE2.json HTTP/1.1
Host: <camera>:10443
Authorization: Basic <control credentials>
Content-Type: application/x-www-form-urlencoded; charset=utf-8
User-Agent: Kasa/1752 CFNetwork/3860.500.112 Darwin/25.4.0
Accept: */*
Accept-Encoding: identity
Connection: keep-alive

content=<url-encoded base64( xor_encrypt( json ) )>
```

- The `User-Agent` header must start with `Kasa/`. Requests with any other `User-Agent` are
  **silently dropped** with no response.
- Send `Authorization` on the first request; there is no `401` challenge.
- `Accept-Encoding: identity` prevents the camera from compressing the reply, which would break the
  decoding step below.
- The JSON uses the same module/method envelope as the smart home protocol, with modules under
  `smartlife.cam.ipcamera.`. The Kasa app includes a `context` object with a random UUID; the
  camera appears to ignore it, though the plugin sends it as well:

    ```json
    { "smartlife.cam.ipcamera.led": { "get_status": {} }, "context": { "source": "<uuid>" } }
    ```

Test vector (without `context`): `{"smartlife.cam.ipcamera.led":{"get_status":{}}}` encodes to:

```
content=0PKB7I3%2Fi%2BeO6I2jwKHM4ov7mPmU8YPizKDFoYO5wuCH4pbJus6v267d%2F8W%2Bw77D
```

#### Response

The response body is `base64( xor_encrypt( json ) )`: trim whitespace, base64-decode, XOR-decrypt,
and parse as JSON. The response mirrors the request structure, with an `err_code` inside each
method's result:

```json
{ "smartlife.cam.ipcamera.led": { "get_status": { "value": "on", "err_code": 0 } } }
```

An HTTP status of 400 or higher indicates a transport-level failure.

#### Connection handling

- Keep a single TLS connection alive per camera and reuse it. A request on a fresh TLS connection
  takes ~500 ms, compared to ~30 ms on a reused connection.
- **Serialize calls per camera.** Concurrent requests to the same camera occasionally drop a reply.
  The Kasa app also sends them one at a time.
- If a request fails with a connection reset because the camera closed an idle kept-alive socket,
  retry it once on a new connection.
- Typical timeout: 5 s.
- Multiple modules can be batched in a single request, e.g.:
  `{"smartlife.cam.ipcamera.led":{"get_status":{}},"smartlife.cam.ipcamera.switch":{"get_is_enable":{}}}`.
  An unsupported module returns `-10008` without affecting the other modules in the request. However,
  only one method per module is answered—if you include two methods under the same module, only the
  last one receives a reply.

#### Camera system info

`{"system":{"get_sysinfo":{}}}` (top-level `system`, not under `smartlife.cam.ipcamera.`) returns
the camera's identity and several status fields in one reply, nested under `system`:

```json
{"system":{"get_sysinfo":{"system":{
  "model":"KC410S(US)","alias":"Kitchen","type":"IOT.IPCAMERA","hw_ver":"1.0",
  "dev_name":"Kasa Cam, 24/7 Recording","resolution":"1080P","rssi":-30,
  "led_status":"off","camera_switch":"on","system_time":1794375629,
  "last_activity_timestamp":1778606993,"updating":false,"status":"configured", …
},"err_code":0}}}
```

`led_status` matches `led.get_status`, and `camera_switch` matches `switch.get_is_enable`.

#### LINKIE2 methods

All module names below are relative to `smartlife.cam.ipcamera.` (for example, `led` means
`smartlife.cam.ipcamera.led`).

On/off features share the same pattern: reading returns `{"value":"on"|"off","err_code":0}`, and
writing takes `{"value":"on"|"off"}` and returns `{"err_code":0}`. A camera that lacks a feature
returns an error code or omits the module from the response, so a successful read also serves as
feature detection.

| Feature       | Module     | Read                   | Write                  | Notes                                                                                                                                    |
| ------------- | ---------- | ---------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Status LED    | `led`      | `get_status`           | `set_status`           |                                                                                                                                          |
| Spotlight     | `dayNight` | `get_force_lamp_state` | `set_force_lamp_state` | Called "spotlight" in the app (KC420WS).                                                                                                 |
| Siren         | `siren`    | `get_state`            | `set_state`            | The camera turns the siren off automatically after its configured duration (default 30 s), so a read shortly afterward may report `off`. |
| Camera on/off | `switch`   | `get_is_enable`        | `set_is_enable`        | `off` enables Privacy Mode: video stops for all clients, stream requests return HTTP 503, and other API calls may return `-40919`.       |

Other methods:

| Purpose             | Module / method                  | Arguments                                                      | Result                                                                                                                                                                                                                                                                                                                        |
| ------------------- | -------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reboot              | `system` / `set_reboot`          | `{}`                                                           | `err_code`. The camera drops off the network after ~20 s and returns with all ports open after ~30 s. (`system.reboot` does not exist and returns `-10008`.)                                                                                                                                                                  |
| Pan/tilt capability | `ptz` / `get_capability`         | `{}`                                                           | `{"err_code":0,"max_x":N,"max_y":N}`. Fixed-lens models return `-10008`; use this to detect pan/tilt support.                                                                                                                                                                                                                 |
| Saved viewpoints    | `ptz` / `get_all_preset`         | `{}`                                                           | `{"err_code":0,"preset_attr":[…]}`. The entry schema is undocumented; the plugin reads `index` and `name` when present and falls back to the 1-based array position.                                                                                                                                                          |
| Move one step       | `ptz` / `set_move`               | `{"direction":"left"\|"right"\|"top"\|"bottom","speed":1..10}` | `err_code`. Directions are lowercase, using `top`/`bottom` (not `up`/`down`). `speed` controls step size, not velocity: each call moves one discrete step (1 ≈ 50 units, 10 ≈ 333 units on the tilt axis) and stops. Returns `-41203` for bad arguments or when already at an end stop. No home or zoom command is known (see below for untested absolute positioning methods). |
| Go to viewpoint     | `ptz` / `set_run_to_preset`      | `{"index":n}` (1-based)                                        | `err_code`                                                                                                                                                                                                                                                                                                                    |
| Motion state        | `vod` / `get_detect_event_state` | `{"timestamp":<Unix seconds>}`                                 | `{"err_code":0,"is_moving":true\|false,…}`                                                                                                                                                                                                                                                                                    |
| SD card status      | `sdCard` / `get_sd_card_state`   | `{}`                                                           | `{"err_code":0,"state":"ok"\|"formatting"\|"no sdcard","detect_state":…,"total":"55.96 GB","used":"55.96 GB","free":"944.00 KB","sd_capacity":"58.91 GB","reserve_capacity":"2.94 GB"}`. During formatting, `state` briefly reports `"formatting"` with stale usage counts until the card finishes (~15–20 s). |
| Format SD card      | `sdCard` / `set_format_sd_card`  | `{}`                                                           | `err_code`. Asynchronously erases and formats the inserted microSD card on the camera.                                                                                                                                                                                                                          |

Motion details:

- `is_moving` is `true` if a supported alarm fired within the last ~2 s: motion, person detection,
  baby cry, or a doorbell press. Sound alarms do not trigger it.
- There is no push or long-poll API; clients must poll. The plugin polls once per second and holds
  the motion state for 10 s after the last `true`, because `is_moving` flickers while someone
  stands still.
- `timestamp` is required and must be a Unix timestamp in seconds (after 2019-05-01). If it is
  missing or has the wrong type, the camera returns a misleading `-40700` ("The parameter
  [start_time] is required."). The timestamp only affects the SD-card recording flags in the reply
  (`is_video_ready`, `is_event_finish`).
- Occasionally the reply omits `err_code` or returns `-40709` ("Other error."), and the next poll
  succeeds. Treat both as transient errors.
- Doorbell presses (KD110) are surfaced only through `is_moving`; there is no separate ring event.

#### Additional modules registered in firmware

The dispatch table inside `ulinkied` lists every module and method a firmware build accepts, which
provides a useful reference for feature detection or extending a driver. Modules and methods not
used by this plugin:

| Module                       | Additional registered methods                                                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `motionDetect`               | `get_is_enable`/`set_is_enable`, `get_sensitivity`/`set_sensitivity`, `get_sensitivity_level`, `get_min_trigger_time`, `get_detect_area`/`set_detect_area`  |
| `intelligence`               | `get_intelligence_list`, `get_pd_enable`/`set_pd_enable`, `get_bcd_enable`, `get_psd_enable`, plus sensitivity and area setters (person, baby cry, pet)     |
| `dayNight`                   | `get_night_vision_mode`/`set_night_vision_mode`, `get_force_lamp_time`/`set_force_lamp_time`, `get_lamp_status` (seen on KC420WS)                           |
| `siren`                      | `set_state_with_duration`, `set_config`/`get_config` (KC420WS only)                                                                                         |
| `videoControl`               | `get_resolution`/`set_resolution`, `get_rotation_degree`/`set_rotation_degree`, `get_LDC_attr`/`set_LDC_attr`, `get_power_frequency`                        |
| `vod`                        | `get_record_zone_range`/`_brief`/`_list`, `get_detect_zone_*`, `set_start_playback`/`set_pause_playback`/`set_download_playback`, `get_playback_info`       |
| `dateTime`                   | `get_time`, `set_time`, `get_time_zone`, `set_time_zone`, `get_status`                                                                                      |
| `OSD`                        | `get_time_is_enable`/`set_time_is_enable`, `get_logo_is_enable`/`set_logo_is_enable`                                                                        |
| `dndSchedule`, `camSchedule` | `get_rules`, `add_rule`, `edit_rule`, `delete_rule`, `delete_all_rules`, `set_dnd_enable`                                                                   |
| `upgrade`                    | `get_auto_upgrade`, `set_auto_upgrade`, `get_download_status`, `set_download_firmware`                                                                      |
| `audio`                      | `set_mic_config`/`get_mic_config` (KC410S also adds speaker configuration and chime)                                                                        |
| `wireless`                   | `get_ap_list`, `set_uplink`/`get_uplink`, `get_uplink_rssi`                                                                                                 |
| `debug`                      | `get_dev_status_info`, `get_http_server_switch`/`set_http_server_switch`, plus factory-mode calls                                                           |

The `ptz` module is present on the KC410S and KC420WS (and absent on the KD110 doorbell). The
KC420WS adds tracking and patrol methods (`get_ptz_tracking_is_enable`,
`get_patrol_attr`/`set_patrol_attr`, `set_motor_rectify`, `set_motor_reset`,
`set_private_position`). Both pan/tilt builds also register `get_position` and `set_target`; these
have not yet been tested against hardware, so absolute positioning may be supported even though
this plugin only uses step moves and presets.

#### LINKIE2 error codes

| Code               | Meaning                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| `0`                | Success.                                                                                                       |
| `-10008`           | "Unsupported API call." Unknown module or unknown method (receiving this does not prove the module exists).    |
| `-40919`           | The camera is turned off.                                                                                      |
| `-40700`, `-40706` | Missing or invalid time parameter (see motion).                                                                |
| `-40709`           | "Other error." Returned sporadically by `vod.get_detect_event_state`; transient.                               |
| `-41203`           | Invalid PTZ argument, or the axis is already at its end stop.                                                  |
| `-60208`           | "user authentication information verification failed." Returned on 2.4.x when Basic auth is sent to a TPAP `:10443` endpoint. |

These error codes are identical across the KC410S, KC420WS, and KD110.

#### Do not use

`relay.get_preview_snapshot` triggers a snapshot upload to TP-Link's cloud. Use the local
[snapshot](#snapshot-get-httpsstreamsnapshotjpg) endpoint instead.

### Newer camera firmware (2.4.x): TPAP and TLS-PSK

Camera firmware `2.4.x` (analyzed in KD110 `2.4.0 Build 20260518` binaries and verified live on
EC70 HW 4.0 and EC71 HW 4.0 running `2.4.3`) replaces HTTP Basic auth on `:10443` with TPAP
(SPAKE2+ / `stok`) and switches `:18443` / `:19443` to TLS-PSK. UDP 9999 discovery no longer
answers on these builds.

#### Control plane (`:10443` TPAP over HTTPS)

- **Detection:** `POST https://<ip>:10443/` with `{"method":"login","params":{"sub_method":"discover"}}`
  returns `tpap: {"tls":1,"dac":0,"noc":1,"pake":[2],"user_hash_type":0,...}`. Older 2.3.x cameras
  answer the same request with HTTP `302`, so `discover` distinguishes the two cleanly. Note that
  `tpap.port` in the `discover` reply can be out of range (observed `299160`); `get_sysinfo` reports
  the real `tpap.port: 10443`.
- **Legacy routes rejected:** `POST /data/LINKIE2.json` with Basic auth and `POST /data/NOAUTH.json`
  both return HTTP `401` with `{"err_code":-60208,"err_msg":"user authentication information verification failed."}`.
  Each camera presents its own self-signed `CN=TPRI-DEVICE` certificate on `:10443`.
- **SPAKE2+ handshake:** Uses the same RFC 9383 NIST P-256 / AES-128-CCM exchange as
  [TPAP on Matter-era switches and plugs](#tpap-spake2--aes-128-ccm-on-newer-firmware), over HTTPS
  on `:10443`. On EC71 2.4.3, `pake_register` returns cipher suite `1`, `5000` iterations,
  `aes_128_ccm`, and either no `extra_crypt` or `extra_crypt: {"type":"password_shadow","params":{"passwd_id":1,"passwd_prefix":"$1$<salt>$"}}`.
  Use one connection per request (`Connection: close`) on `:10443` — cameras drop kept-alive
  connections between login steps and `/ds` calls.
- **Camera credential format:** Unlike switches/plugs, `username` in `pake_register` is
  `md5_hex("admin")` and the SPAKE2+ passcode is lowercase **`md5_hex(password)`** (with no
  username prefix) — or **`md5_crypt(md5_hex(password), salt)`** (crypt(3) `$1$`) when
  `pake_register` sends `extra_crypt` `password_shadow` with `passwd_id: 1` and a `$1$<salt>$`
  prefix. Repeated failed logins trigger IP lockout (`tpap IP locking.`).
- **Session requests (`/stok=<stok>/ds`):** Send standard LINKIE / `smartlife.cam.ipcamera.*` JSON
  inside the AES-128-CCM session (e.g. `{"system":{"get_sysinfo":{}}}`). Unlike switches/plugs, the
  **AES-128-CCM-decrypted response body is still LINKIE-encoded** (`base64(xor_encrypt(json))`) and
  must be base64-decoded and XOR-decrypted to obtain JSON. Control, PTZ, and motion RPCs
  (`ptz.*`, `vod.get_detect_event_state`, `motionDetect.*`, etc.) work over this session.
  - **Unencrypted error replies:** Error responses on `/stok=<stok>/ds` (for example, `-10008`
    `"Unsupported API call."` when probing an unsupported module such as `dayNight.get_force_lamp_state`
    on an EC70) can come back **unencrypted** directly as LINKIE-encoded text (starting with
    `0PKB`, i.e. `xor_ab(base64)` = `{"s...`) or plain JSON without the 4-byte sequence prefix or
    AES-128-CCM tag. Clients should attempt AEAD decryption first and fall back to LINKIE/JSON
    decoding on the raw body when AEAD fails.

#### Media ports (`:19443` and `:18443` TLS-PSK)

- Both `media-service` (`:19443`) and `speaker` (`:18443`) refuse ordinary TLS handshakes with
  `handshake_failure` unless PSK cipher suites are offered, in which case they select
  **`ECDHE-PSK-AES128-CBC-SHA256`** with no identity hint.
- The PSK is **randomly generated on the camera** and fetched over the authenticated `:10443` TPAP
  session via **`smartlife.cam.ipcamera.system.get_media_psk`** (verified live on EC70 HW 4.0 and
  EC71 HW 4.0 / firmware `2.4.3`, with no cloud or NOC enrollment required):
  - Returns `{"psk_id":"media_psk","psk_key":"<32-char random>","expired":<remaining_seconds>,"err_code":0}`.
  - The camera stores `media_psk` in UCI with a **7-day (`604,800` s) TTL**; when missing or
    expired, `get_media_psk` generates a fresh 32-character random `psk_key`, sets `psk_id` to the
    literal `"media_psk"`, and notifies `media-service` and `speaker` via `ubus send media_update_psk`
    to reload `mbedtls_ssl_conf_psk`.
  - Pass `psk_id` and the **raw UTF-8 bytes of `psk_key`** (not hex-decoded) as the TLS 1.2 PSK.
    A stale or wrong key fails the handshake with a `bad_record_mac` alert; refetching
    `get_media_psk` recovers.
  - Inside the TLS-PSK tunnel, `GET /https/stream/mixed` on `:19443` returns HTTP `200` (with the
    usual `Authorization: Basic` header using `base64(password)`) serving a chunked multipart H.264
    + G.711 µ-law stream. Parts on 2.4.3 also carry an `X-Timestamp` header.

## Matter-era switches and plugs (KLAP)

Newer Matter-capable switches and plugs—specifically KS205, KS225, and EP40M—run on a Realtek
Ameba-Z2 SoC and support Matter commissioning (for example, in Apple Home). Unlike earlier Kasa
smart home devices, the legacy port 9999 interface is not compiled into their firmware at all
(`get_sysinfo` does not exist anywhere in these images). The KS230V2 is a transition case: 1.0.11
registers no HTTP routes and answers only `get_sysinfo`, 1.1.3 registers the same `/app/handshake1`,
`/app/handshake2`, and `/app/request` routes and advertises `KLAP`, and 1.1.4 answers both UDP 9999
and UDP 20002 (`KLAP`, `lv: 2`).

### Discovery (port 20002)

These devices run TP-Link's TDP v2 discovery handler on UDP port 20002 alongside a local HTTP
server on TCP port 80.

Probe packet format (16-byte big-endian binary header + UTF-8 JSON payload):

| Offset | Size | Field        | Value                                                               |
| ------ | ---- | ------------ | ------------------------------------------------------------------- |
| 0      | 1    | Version      | `0x02`                                                              |
| 1      | 1    | Reserved     | `0x00`                                                              |
| 2–3    | 2    | Opcode       | `0x0001` (discovery probe)                                          |
| 4–5    | 2    | Payload size | `uint16 BE` length of the JSON payload                              |
| 6      | 1    | Flags        | `0x11`                                                              |
| 7      | 1    | Padding      | `0x00`                                                              |
| 8–11   | 4    | Serial       | Random `uint32`                                                     |
| 12–15  | 4    | Checksum     | IEEE 802.3 CRC32 over the full packet with `0x5A6B7C8D` in bytes 12–15 |

Send `{"params":{"rsa_key":"-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----\n"}}` as the
JSON payload (a 1024-bit RSA public key PEM is sufficient; it also wakes lazily initialized local
HTTP servers). Broadcast to `255.255.255.255` and each interface's subnet broadcast address, and
send paced unicast probes across the local `/24`.

The device replies on UDP 20002 with the same 16-byte TDP header followed by a UTF-8 JSON object
(`{"result":{…},"error_code":0}`) containing `device_id`, `owner` (uppercase hex `md5(username)`
when cloud-bound), `model_name`, `device_model`, `device_type`, `mac`, `is_support_iot_cloud`,
`protocol_version`, `factory_default`, and a `mgt_encrypt_schm` block advertising:

- `http_port: 80`
- `lv: 2`
- `encrypt_type: "KLAP"` (or `"TPAP"` on newer KS205/EP40M firmware builds, which do not use KLAP)
- `is_support_https: 0`

### HTTP routes

Routes extracted from the callback table in each firmware image header:

| Build                    | Routes                                                                    | Login scheme advertised                  |
| ------------------------ | ------------------------------------------------------------------------- | ---------------------------------------- |
| KS225 1.1.1              | `/`, `/app`, `/net`, `/app/handshake1`, `/app/handshake2`, `/app/request` | `KLAP`, `lv: 2`                          |
| KS205 1.1.1              | same as KS225 1.1.1                                                       | `KLAP`, `lv: 2`                          |
| KS225 1.1.3, KS205 1.1.3 | same as above, plus `/flashlog`                                           | `KLAP`, `lv: 2`                          |
| EP40M 1.1.0, EP40M 1.1.3 | `/`, `/app`, `/net`, `/app/handshake1`, `/app/handshake2`, `/app/request` | `KLAP`, `lv: 2`                          |
| KS225 1.0.0, KS205 1.0.0 | `/`, `/app`, `/net` only                                                  | `mgt_encrypt_schm` block, no `KLAP` name |
| KS230V2 1.0.11           | none                                                                      | none                                     |
| KS230V2 1.1.3           | `/app/handshake1`, `/app/handshake2`, `/app/request`                      | `KLAP`, `new_klap` present               |

`/flashlog` appears only in the 1.1.3 KS205/KS225 images. It is registered in the same handler
table as the KLAP routes and the strings around it (`download_log`, `application/octet-stream`,
`Content-Disposition`, `filename="log.txt"`) describe a file download, so it looks like a device-log
endpoint. Whether it needs an established session is unverified.

TP-Link does not publish firmware files; the images are delivered by the cloud OTA endpoint
`/common/v1/getSecureIntlFwList`, which requires a `deviceId` and `deviceToken` for a bound device.
The newest builds that can be retrieved from the vendor CDN are the 1.1.3 switch/plug images above.
The vendor's release pages list KS205 1.4.0 (Build 260907), EP40M 1.4.0 (Build 260825) and KS230
1.1.4 (Build 241223), but those objects are not publicly reachable. TP-Link's own advisory for
[CVE-2026-76784](https://www.tp-link.com/us/support/faq/5267/) names the KLAP-introducing builds
(KS225 1.1.1, KS205 1.1.1, EP40M 1.1.0) as the fix for the unprotected local protocol, which matches
the pre-KLAP 1.0.0 images in the archive.

### KLAP v2 handshake and requests

Verified live against KS205, KS225, EP40M, and KS230 hardware:

First compute the credential digest (`auth_hash`, 32 bytes):

```
auth_hash = SHA256( SHA1(utf8(username)) || SHA1(utf8(password)) )
```

*(KLAP v1, `lv: 1`, uses `MD5(MD5(username) || MD5(password))` and omits `remote_seed` from the
handshake hashes.)*

1. **`POST /app/handshake1`** — Exchanges seeds and lets the client verify credentials.
   - Request body: **16 raw random bytes** (`local_seed`), `Content-Type: application/octet-stream`.
     *(Sending a JSON body returns `HTTP 400` with an empty body; the `username_sha1str` /
     `password_sha1str` / `username_md5str` / `is_default` strings visible in firmware static
     analysis belong to the device's internal stored account record, not the HTTP body.)*
   - **Response:** `200 OK`, `Set-Cookie: TP_SESSIONID=<session>;TIMEOUT=<seconds>`, and **48 raw
     bytes**: `remote_seed` (bytes 0–15) followed by `server_hash` (bytes 16–47).
   - **Client check:** Verify `server_hash == SHA256(local_seed || remote_seed || auth_hash)`.
     Because the client checks locally, a single `handshake1` reveals whether the device is using
     the factory default `test@tp-link.net` / `test` or a cloud-bound Kasa account without sending
     passwords over the wire.

2. **`POST /app/handshake2`** — Completes mutual verification and activates the session.
   - Send `Cookie: TP_SESSIONID=<session>` and a **32-byte raw body**:
     `SHA256(remote_seed || local_seed || auth_hash)`.
   - **Success:** Returns `200 OK` (empty body) and activates the session on the device.

3. **Session key derivation** (computed locally by both client and device from
   `local_hash = local_seed || remote_seed || auth_hash`):
   - `key = SHA256("lsk" || local_hash)[0..16]` (16-byte AES-128-CBC key)
   - `iv_full = SHA256("iv" || local_hash)`:
     - `iv_prefix = iv_full[0..12]` (12 bytes)
     - `seq = int32_be(iv_full[28..32])` (signed 32-bit initial sequence number)
   - `sig = SHA256("ldk" || local_hash)[0..28]` (28-byte signature salt)

4. **`POST /app/request?seq=<seq>`** — Sends encrypted SMART JSON commands.
   - Increment `seq = int32(seq + 1)` before each request (strictly serialize calls per session).
   - `iv = iv_prefix || int32_be(seq)` (16 bytes).
   - `ciphertext = AES-128-CBC(key, iv, PKCS7(utf8(json)))`.
   - `signature = SHA256(sig || int32_be(seq) || ciphertext)` (32 bytes).
   - Send `signature || ciphertext` with `Cookie: TP_SESSIONID=<session>`.
   - **Response:** `resp_sig[0..32] || resp_ciphertext[32..]`. Verify
     `resp_sig == SHA256(sig || int32_be(seq) || resp_ciphertext)` and decrypt with `AES-128-CBC`
     using the same `key` and `iv`. HTTP `403` means the session expired; re-run `handshake1`/`2`.

#### What the firmware does

The live framing above is also visible in the Ameba-Z2 images, so it is not inferred from a client
implementation. Addresses are KS225 1.1.1; `scripts/firmware_trace.py` prints each handler with its
string operands resolved.

- `handshake1` (`FUN_9b0589c0`) accepts the request only when the body totals `0x10` bytes, and
  copies it into the session record as the client seed.
- The credential digest is built inside that handler from the stored account record:
  `FUN_9b04151c(buffer, 0x28, …)` over `SHA1(username) || SHA1(password)`.
- The reply is a 48-byte buffer - device seed (16 bytes) followed by the SHA-256 of the two seeds
  and the credential digest - plus the cookie built from the literal `TP_SESSIONID=%s;TIMEOUT=%d`.
- `handshake2` (`FUN_9b058d20`) requires a `Cookie` value of exactly 45 characters whose first 13
  are `TP_SESSIONID=`, and compares the 32-byte request body against that same SHA-256.
- The `lsk` and `ldk` literals used for the session keys sit in the `handshake2` handler.

#### SMART JSON commands (inside `/app/request`)

| Purpose                   | Request                                                                                                              | Result                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Read device state & info  | `{"method":"get_device_info"}`                                                                                       | `model`, `hw_ver`, `fw_ver`, `nickname` (base64 UTF-8), `device_on`, `brightness` (dimmers), `child_num` |
| Set on/off or brightness  | `{"method":"set_device_info","params":{"device_on":true,"brightness":80}}`                                           | `error_code` (`0` = success)                                         |
| Status LED read / write   | `{"method":"get_led_info"}` / `{"method":"set_led_info","params":{"led_rule":"always"\|"never"}}`                    | `led_status`, `led_rule`                                             |
| Multi-outlet child list   | `{"method":"get_child_device_list"}`                                                                                 | `child_device_list`: `{device_id, position, nickname (base64), device_on}` |
| Control one child outlet  | `{"method":"control_child","params":{"device_id":"<id>","requestData":{"method":"set_device_info","params":{"device_on":true}}}}` | `error_code`                                                         |

### Where the credential comes from

There is no endpoint that sets, changes, or resets the credential. The account record (`username`,
`password`, `username_sha1str`, `password_sha1str`, `username_md5str`, `password_md5str`,
`account_id`, `bind_code`) is written only by components on the internal protocol bus, all of them
fed from TP-Link's cloud:

- `login_device`, carried inside `securePassthrough` (`0x9b05a0a0`): the cloud sends the account
  username and password in plain text, AES-CBC-encrypted with the session key; the device stores them
  and their digests.
- `set_account_info` (`0x9b0573e4`): same, from the `iot_cloud` component.
- `unbindDevice` (`0x9b05f424`): a successful unbind zeroes the credential fields.
- Default seeding (`0x9b05ad18`, `0x9b05b2c0`, `0x9b05bf0c`): when the record is empty, the firmware
  installs `test@tp-link.net` / `test` and their SHA-1 digests. A device that has never been bound to
  an account therefore authenticates with those factory defaults—**confirmed on live KS205, KS225,
  and EP40M devices commissioned solely via Matter**, even though they report `factory_default: false`.

Resetting a device means clearing that record (`0x9b05bf0c` restores the defaults), and the only
triggers are the app, the cloud unbind endpoints, `sys_reset`, `set_factory_mode`, or the physical
reset button (`button:rst` in the device's static description). Nothing reachable from the LAN does it.

The practical consequence: a KLAP device commissioned only through Matter accepts the factory
default `test@tp-link.net` / `test`, while a device bound to TP-Link's cloud authenticates with
that Kasa account.

### TPAP (SPAKE2+ / AES-128-CCM) on newer firmware

Newer Matter-era firmware builds (observed on KS205 and EP40M `1.4.0`) disable `/app/handshake1`
(`HTTP 403`) and advertise `encrypt_type: "TPAP"` (`lv: 2`, `http_port: 80`) in the UDP 20002
discovery reply. They run TP-Link's TPAP (SPAKE2+) handshake over plain HTTP port 80 (`tls: 0`):

1. **`POST /`** with `{"method":"login","params":{"sub_method":"discover"}}` — returns `mac` and a
   `tpap` object (`tls`, `dac`, `noc`, `pake`, `port`):
   - `pake: [0]` (`default_userpw`) — seen on unbound / Matter-only units (`dac: 0, noc: 0`). The
     passcode is derived from the device's MAC address with no Kasa account required:
     `HKDF-SHA256("GqY5o136oa4i6VprTlMW2DpVXxmfW8" || mac[3..6] || mac[0..3], salt="tp-kdf-salt-default-passcode", info="tp-kdf-info-default-passcode", 32)` formatted as uppercase hex.
   - `pake: [2]` (`userpw`) — seen on cloud-bound units (`dac: 1, noc: 1`), using the Kasa account
     credentials (`username + "/" + password` or transformed per `extra_crypt`).
2. **`POST /`** with `{"method":"login","params":{"sub_method":"pake_register","username":md5("admin"),"user_random":"<b64 32B>","cipher_suites":[1],"encryption":["aes_128_ccm","chacha20_poly1305","aes_256_ccm"],"passcode_type":"default_userpw"|"userpw","stok":null}}` — returns `dev_salt`, `dev_random`, `dev_share` (65-byte NIST P-256 point), `iterations`, `cipher_suites`, `encryption`, and optional `extra_crypt`.
3. **SPAKE2+ (RFC 9383, NIST P-256):**
   - Derive `w, h` from `PBKDF2-SHA256(cred, dev_salt, iterations, 80)` (`w = int(dk[0..40]) mod n`,
     `h = int(dk[40..80]) mod n`).
   - Compute `L = x*G + w*M`, `Rp = R - w*N`, `Z = x*Rp`, `V = h*Rp`, transcript
     `T = SHA256(len64(SHA256("PAKE V1" || user_random || dev_random)) || len64("") || len64("") || len64(M) || len64(N) || len64(L) || len64(R) || len64(Z) || len64(V) || len64(encode_w(w)))`.
   - Derive `KcA || KcB = HKDF(T, zeros(32), "ConfirmationKeys", 64)` and
     `shared = HKDF(T, zeros(32), "SharedKey", 32)`.
4. **`POST /`** with `{"method":"login","params":{"sub_method":"pake_share","user_share":"<b64 L>","user_confirm":"<b64 HMAC(KcA, R)>"}}` — verifies `dev_confirm == HMAC(KcB, L)` and returns `stok` (or `sessionId`) and `start_seq`. *(Failed attempts increment a lockout counter — 15 attempts before lockout.)*
5. **`POST /stok=<stok>/ds`** (`application/octet-stream`) — derives `key` and 12-byte `base_nonce`
   from `shared` via `HKDF-SHA256` (`tp-kdf-salt-aes128-key` / `tp-kdf-info-aes128-key`,
   `tp-kdf-salt-aes128-iv` / `tp-kdf-info-aes128-iv`), then sends
   `u32be(seq) || AES-128-CCM(key, base_nonce[0..8] || u32be(seq), utf8(json), tag=16)` carrying the
   same SMART JSON commands above.

### Reading the firmware for TPAP

The newest images the vendor CDN still serves are the 1.1.3 builds, and those contain only the KLAP
server. The `Pake1` / `Pake2` / `Pake3` and `hasPBKDFParameters` strings in them belong to
connectedhomeip's SPAKE2+ Matter commissioning, not to TP-Link's TPAP login. TPAP is only present
in the 1.4.0 builds, whose object keys are not publicly reachable, so the TPAP description above
comes from live devices rather than from the firmware archive.

### Implementation notes

- **Independent of Matter state:** Nothing in the firmware disables the local HTTP server based on
  whether the device has been commissioned over Matter.
- **Credentials come from the cloud bind:** the hashes KLAP verifies are written during binding
  (`/common/v1/bindDevice`, `/common/v3/bind`, `/common/v3/verifyBindCode`). See
  [Where the credential comes from](#where-the-credential-comes-from).
- **Local control via Matter:** Devices advertise Matter commissioning over mDNS (`_matterc._udp`,
  port 5353). Once commissioned into a Matter fabric, a second commissioner in the same fabric can
  control the device locally without using TP-Link's protocol or credentials at all.

## Tested devices

| Device                        | Model              | What is used                                                                    |
| ----------------------------- | ------------------ | ------------------------------------------------------------------------------- |
| Pan/tilt camera               | KC410S(US)         | stream, snapshot, audio-only stream, talk, LED, camera on/off, pan/tilt, motion, SD card |
| Pan/tilt camera (2.4.x TPAP)  | EC70 (HW 4.0)      | TCP `:10443` TPAP discovery & controls, TLS-PSK stream (`:19443`), pan/tilt (fw 2.4.3)   |
| Outdoor camera with spotlight | KC420WS            | stream, snapshot, talk, LED, spotlight, siren, camera on/off, motion, SD card            |
| Video doorbell                | KD110              | stream, snapshot, motion (including doorbell press as motion), SD card                   |
| Other cameras                 | KC200, KC401, EC71 | stream and talk (EC71 pre-2.4 fw; 2.4.3 TPAP + TLS-PSK verified)                         |
| Energy-monitoring plug        | EP25(US)           | relay, energy monitoring, discovery                                             |
| 3-way dimmer switch           | KS230              | relay, brightness, dimmer detection by `dev_name` (also answers UDP 20002 KLAP) |
| Energy-monitoring plug        | KP115(US) hw 1.0   | relay, energy monitoring, discovery                                             |
| Matter smart switch           | KS205(US)          | UDP 20002 discovery, KLAP v2 (fw 1.1.1) and TPAP SPAKE2+ (fw 1.4.0)             |
| Matter dimmer switch          | KS225(US)          | UDP 20002 discovery, KLAP v2 (fw 1.1.1), relay, brightness, status LED          |
| Matter outdoor smart plug     | EP40M(US)          | UDP 20002 discovery, KLAP v2 (fw 1.1.0) and TPAP SPAKE2+ (fw 1.4.0), 2 outlets  |

## References

- [go2rtc `pkg/kasa`](https://github.com/AlexxIT/go2rtc/tree/master/pkg/kasa): camera stream format.
- Legacy TP-Link smart home and KLAP protocols, also implemented by
  [python-kasa](https://github.com/python-kasa/python-kasa).
- TPAP SPAKE2+ reference implementations:
  [epg-pers/tapo-rv30-ha](https://github.com/epg-pers/tapo-rv30-ha),
  [raymondlo84/tapo-tpap-client](https://github.com/raymondlo84/tapo-tpap-client), and
  [freeKC/tapo-v4-protocol](https://github.com/freeKC/tapo-v4-protocol).
- Firmware analysis: the camera and KLAP findings above were verified against vendor OTA images
  (KC410S, KC420WS, KD110, KS205, KS225, EP40M, KS230V2)—specifically `ulinkied`, `libtpsocket.so`,
  `libtpcom.so`, `media-service`, and `speaker` for camera endpoints and authentication, and the
  Ameba-Z2 images for the switch/plug route table and KLAP handshake.
- Source in this repository: `src/shared/cipher.ts`, `src/shared/discovery.ts`, `src/shared/klap.ts`,
  `src/shared/tpap.ts`, `src/iot/`, `src/camera/api.ts`, `src/camera/intercom.ts`,
  `src/camera/linkie.ts`, `src/camera/http.ts`.
