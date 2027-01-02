import sdk, {
    AdoptDevice,
    Camera,
    Device,
    DeviceCreator,
    DeviceCreatorSettings,
    DeviceDiscovery,
    DeviceProvider,
    DiscoveredDevice,
    FFmpegInput,
    Intercom,
    MediaObject,
    MotionSensor,
    OnOff,
    PanTiltZoom,
    PanTiltZoomCommand,
    PanTiltZoomMovement,
    Readme,
    RequestMediaStreamOptions,
    RequestPictureOptions,
    ResponseMediaStreamOptions,
    ResponsePictureOptions,
    ScryptedDeviceBase,
    ScryptedDeviceType,
    ScryptedInterface,
    ScryptedMimeTypes,
    ScryptedNativeId,
    Setting,
    Settings,
    SettingValue,
    VideoCamera,
} from '@scrypted/sdk';
import { StorageSettings } from '@scrypted/sdk/storage-settings';
import child_process, { ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import {
    fetchKasaSnapshot,
    KASA_DEFAULT_PORT,
    KASA_STREAM_CONNECT_TIMEOUT_MS,
    KasaClient,
    KasaSnapshotError,
} from './camera/api';
import { isTlsHandshakeFailure, isTlsPskError, KasaMediaPsk } from './camera/http';
import { KASA_TALK_PORT, KasaTalkSession } from './camera/intercom';
import {
    KASA_LINKIE_CAMERA_OFF,
    KasaLinkieClient,
    KasaLinkieError,
    KasaPtzDirection,
    KasaSdCardState,
} from './camera/linkie';
import { KasaStreamHandle, registerLiveCleanup, spawnKasaStream } from './camera/stream';
import { KasaBulb } from './iot/bulb';
import { KasaDimmer } from './iot/dimmer';
import { isKlapChildNativeId, KasaKlapDevice, KasaKlapDimmer, KasaKlapPlug, KasaKlapSwitch } from './iot/klap-device';
import { KasaPlug } from './iot/plug';
import { KASA_IOT_PORT } from './iot/protocol';
import { KasaSwitch } from './iot/switch';
import {
    discoverKasa,
    discoverTpapCameras,
    isStaleIpError,
    KasaDiscoveredDevice,
    TpapDiscoveredCamera,
    UnreachableCallback,
} from './shared/discovery';
import {
    discoverKlapDevices,
    formatKlapProbeLog,
    formatKlapScheme,
    formatKlapSeedSummary,
    KLAP_DEFAULT_HTTP_PORT,
    KLAP_DEFAULT_USERNAME,
    KlapCredentialCandidate,
    KlapDiscoveredDevice,
    KlapProbeReport,
    probeKlapDevices,
} from './shared/klap';
import { formatKasaMac, renderKv } from './shared/readme';
import { singleFlight } from './shared/single-flight';

// Stream-server-down handling (see KasaCamera.explainStreamServerDown).
// Ceiling for any hold inside getVideoStream. The objectdetector plugin ends a Video Analysis
// session (and logs "VideoAnalysis is hung") once its getVideoStream has been waiting over 30 s,
// and that clock includes the rebroadcast plugin's own 5 s restart delay plus our connect and
// switch check (~1 s), so stay well under 30 - 5 - 1.
const MAX_STREAM_HOLD_MS = 18_000;
// How long each failed stream attempt is held before it's reported, to slow the rebroadcast
// plugin's ~5 s retry loop while the stream server is known to be dead.
const STREAM_DOWN_RETRY_DELAY_MS = MAX_STREAM_HOLD_MS;
// How long the stream must stay down before an auto-reboot, and the minimum gap between two.
const STREAM_DOWN_REBOOT_AFTER_MS = 3 * 60_000;
const AUTO_REBOOT_COOLDOWN_MS = 30 * 60_000;
// Minimum gap between automatic reactive LAN discovery sweeps triggered when an adopted
// device becomes unreachable (e.g. after a router reboot / DHCP IP rotation).
const REACTIVE_REFRESH_COOLDOWN_MS = 5 * 60_000;

// While the camera is turned off (Privacy Mode), how long a stream attempt is held before it
// fails, and how often the switch is polled meanwhile. Turning Privacy Mode off through the
// switch device wakes the hold immediately.
const CAMERA_OFF_HOLD_MS = MAX_STREAM_HOLD_MS;
const CAMERA_OFF_POLL_MS = 5_000;
// While the camera is off, how often to check whether it was turned back on elsewhere (Kasa
// app). Stream attempts also notice, but HomeKit stops requesting streams from a camera it
// shows as off, so without this it could stay off in the Home app indefinitely.
const PRIVACY_POLL_MS = 60_000;

// Camera motion events (the "Motion events from camera" setting). The camera has no push, so
// its motion state is polled; one call takes ~30 ms on the kept-alive connection.
const MOTION_POLL_MS = 1_000;
// is_moving drops ~2 s after the camera's last alarm, so a person standing still flickers it.
// Hold motionDetected on this long after the last true, so HomeKit sees one event per visit.
const MOTION_HOLD_MS = 10_000;
// Failed polls back off from MOTION_POLL_MS up to this, so an unreachable camera isn't hammered.
const MOTION_POLL_MAX_BACKOFF_MS = 30_000;
// While the camera is off (Privacy Mode) it detects nothing; check back at this pace.
const MOTION_POLL_PRIVACY_MS = 5_000;

// Snapshots from the camera (the "Snapshots from camera" setting). The camera occasionally
// fails or stalls on a snapshot, so the last good one is kept and served instead: when the
// request fails, or when it hasn't answered after this long (a normal one takes ~0.5 s, and
// HomeKit gives up on a snapshot after a few seconds).
const SNAPSHOT_FALLBACK_AFTER_MS = 2_500;
// The kept snapshot is only served this long; an older picture would pass for the current view.
const SNAPSHOT_FALLBACK_MAX_AGE_MS = 10 * 60_000;
// Before the kept snapshot is served, how long to wait for the camera to say whether it is on.
const SNAPSHOT_OFF_CHECK_MS = 1_000;
// This many fallbacks in a row is an outage, logged as a warning, and its end as a recovery.
const SNAPSHOT_OUTAGE_STREAK = 3;
// Fallbacks that are not part of an outage are summarized in one line at most this often.
const SNAPSHOT_FALLBACK_REPORT_MS = 10 * 60_000;

// Resolves with the promise, or with `fallback` if it hasn't settled after `ms`.
async function withTimeout<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<F>(resolve => {
                timer = setTimeout(() => resolve(fallback), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

// The error for a camera turned off in Privacy Mode; getVideoStream holds on it.
class CameraOffError extends Error {
    constructor() {
        super('Kasa camera is turned off (privacy mode)');
        // Drop the stack: it's an expected state, not a fault, and it's logged on every retry.
        this.stack = this.message;
    }
}

// The stream error for a camera whose stream server has stopped while its control plane still
// answers (see KasaCamera.explainStreamServerDown).
class StreamServerDownError extends Error {
    constructor() {
        super('Kasa camera video stream is down (connection refused)');
        // Drop the stack: the state is logged once when it starts, and this on every retry.
        this.stack = this.message;
    }
}

// The stream error while "Disconnect video stream" is enabled so another client can use the
// camera's single live stream slot; getVideoStream holds on it.
class StreamDisconnectedError extends Error {
    constructor(message = 'Kasa camera video stream is disconnected in Settings') {
        super(message);
        // Drop the stack: it's an expected state, not a fault, and it's logged on every retry.
        this.stack = this.message;
    }
}

const KASA_MANUFACTURER = 'TP-Link Kasa';

function formatDuration(ms: number): string {
    const min = Math.floor(ms / 60_000);
    if (min < 1) return 'less than a minute';
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    if (h < 48) return `${h} h ${min % 60} min`;
    return `${Math.floor(h / 24)} days`;
}

// PrivacyMode is newer than the @scrypted/sdk this plugin builds against, so it's declared here
// and its descriptor ships in package.json (scrypted.interfaceDescriptors) for the server.
// The HomeKit plugin binds it to the camera's own on/off in the Home app.
const PRIVACY_MODE_INTERFACE = 'PrivacyMode';
interface PrivacyMode {
    privacyMode?: boolean;
    setPrivacyMode(privacyMode: boolean): Promise<void>;
}

function isConnectionRefused(e: Error): boolean {
    return (e as NodeJS.ErrnoException).code === 'ECONNREFUSED' || /\bECONNREFUSED\b/.test(e.message);
}

// G.711 µ-law packetization: 8000 samples/sec * 1 byte/sample = 160 bytes/20ms.
// 20 ms is the standard RTP packetization for PCMU and matches what the Kasa app appears
// to use for its uplink chunks during active talk.
const TALK_CHUNK_BYTES = 160;

// Models in this set are TP-Link Kasa cameras (sysinfo.type === 'IOT.IPCAMERA' is the primary
// filter; this is a defense-in-depth allowlist for ambiguous replies).
const KASA_CAMERA_TYPES = new Set(['IOT.IPCAMERA']);

// Promise wrapper with externally-callable resolve/reject. Used here as a kill switch for
// camera streaming: any teardown source resolves it once and every owned resource registers
// a cleanup against the same promise.
class Deferred<T> {
    resolve!: (value: T) => void;
    promise: Promise<T>;
    settled = false;

    constructor() {
        this.promise = new Promise<T>(resolve => {
            this.resolve = value => {
                this.settled = true;
                resolve(value);
            };
        });
    }
}

// All values stored under the `kasaClass` storage key live in this union. classifyKasa()
// returns the four legacy families; 'dimmer' is added by adoptIotDevice() when the device
// exposes brightness; the klap-* values identify Matter-era KLAP v2 devices; and the manual
// 'Add device' dialog can persist any of them.
type KasaLegacyIotClass = 'plug' | 'switch' | 'dimmer' | 'bulb';
type KasaKlapClass = 'klap-plug' | 'klap-switch' | 'klap-dimmer';
type KasaDeviceClass = 'camera' | KasaLegacyIotClass | KasaKlapClass;

function normalizeMac(mac: string | undefined): string {
    return mac ? mac.replace(/[:-]/g, '').toLowerCase() : '';
}

// Classify a discovered legacy UDP/9999 device by its sysinfo. Returns undefined for device
// families we don't model (e.g. multi-outlet plug strips, hubs).
function classifyKasa(d: KasaDiscoveredDevice): 'camera' | KasaLegacyIotClass | undefined {
    if (KASA_CAMERA_TYPES.has(d.type)) return 'camera';
    if (d.type === 'IOT.SMARTBULB') return 'bulb';
    if (d.type === 'IOT.SMARTPLUGSWITCH') {
        // The Kasa app distinguishes outlets from light switches by `dev_name` /
        // `description`. HS200/210/220 are wall-mounted switches; everything else is an
        // outlet. Multi-outlet strips have a `children` array and are skipped — they need
        // per-outlet handling we don't do yet.
        if (Array.isArray(d.sysinfo.children) && d.sysinfo.children.length) return undefined;
        const devName = d.sysinfo.dev_name || '';
        if (/switch|dimmer/i.test(devName)) return 'switch';
        return 'plug';
    }
    return undefined;
}

// Classify a Matter-era KLAP device from its get_device_info response (when available) and
// UDP/20002 discovery metadata.
function classifyKlap(report: KlapProbeReport): KasaKlapClass {
    const model = report.deviceInfo?.model || report.device.deviceModel || report.device.modelName || '';
    const deviceType = report.deviceInfo?.type || report.device.deviceType || '';
    if (typeof report.deviceInfo?.brightness === 'number' || /^KS(?:225|230)/i.test(model)) return 'klap-dimmer';
    if (/SWITCH/i.test(deviceType) || /^(?:KS205|HS2\d\d|KS2\d\d)/i.test(model)) return 'klap-switch';
    return 'klap-plug';
}

function klapDeviceShape(cls: KasaKlapClass): {
    kasaClass: KasaKlapClass;
    type: ScryptedDeviceType;
    interfaces: ScryptedInterface[];
} {
    const interfaces = [ScryptedInterface.OnOff, ScryptedInterface.Settings, ScryptedInterface.Readme];
    if (cls === 'klap-dimmer') {
        interfaces.push(ScryptedInterface.Brightness);
        return { kasaClass: 'klap-dimmer', type: ScryptedDeviceType.Light, interfaces };
    }
    if (cls === 'klap-switch') {
        return { kasaClass: 'klap-switch', type: ScryptedDeviceType.Switch, interfaces };
    }
    // Plugs include DeviceProvider so multi-outlet models like EP40M can publish child outlets.
    interfaces.push(ScryptedInterface.DeviceProvider);
    return { kasaClass: 'klap-plug', type: ScryptedDeviceType.Outlet, interfaces };
}

function isDimmer(d: KasaDiscoveredDevice): boolean {
    const sys = d.sysinfo;
    if (typeof sys.brightness === 'number') return true;
    if (/DIM/.test(sys.feature || '')) return true;
    // KS230 (3-way dimmer) doesn't report `brightness` in sysinfo at idle, and its
    // `feature` string doesn't include DIM either — but `dev_name` always says "Dimmer".
    return /dimmer/i.test(sys.dev_name || '');
}

interface BulbCapabilities {
    isColor: boolean;
    isVariableColorTemp: boolean;
}

function bulbCapabilities(d: KasaDiscoveredDevice): BulbCapabilities {
    return {
        isColor: d.sysinfo.is_color === 1,
        isVariableColorTemp: d.sysinfo.is_variable_color_temp === 1,
    };
}

// Interfaces every camera is published with. PanTiltZoom, PrivacyMode, Camera and MotionSensor
// are added later, per camera, when it has the feature or the user turns it on.
const CAMERA_INTERFACES = [
    ScryptedInterface.VideoCamera,
    ScryptedInterface.Settings,
    ScryptedInterface.Intercom,
    // Required so Scrypted routes child-device lookups (e.g. the spotlight) through
    // KasaCamera.getDevice rather than treating the camera as a leaf.
    ScryptedInterface.DeviceProvider,
    // OnOff drives the camera's status LED — HomeKit binds its CameraOperatingModeIndicator
    // characteristic to this.
    ScryptedInterface.OnOff,
    ScryptedInterface.Readme,
];

// How a plug, switch, dimmer or bulb is published, and the kasaClass marker stored for it.
// One place decides this for the discovery list, adoption and the manual "Add device" dialog,
// so what the list shows is what adoption creates. `device` is the discovery reply, when there
// is one; a manually added device gets only what its chosen class implies.
function iotDeviceShape(
    cls: KasaLegacyIotClass,
    device?: KasaDiscoveredDevice,
): { kasaClass: KasaLegacyIotClass; type: ScryptedDeviceType; interfaces: ScryptedInterface[] } {
    const interfaces = [ScryptedInterface.OnOff, ScryptedInterface.Settings, ScryptedInterface.Readme];
    if (cls === 'bulb') {
        interfaces.push(ScryptedInterface.Brightness);
        // Color support comes from sysinfo, so a manually added bulb starts with brightness
        // only; re-discovering it detects the rest.
        const caps = device && bulbCapabilities(device);
        if (caps?.isColor) interfaces.push(ScryptedInterface.ColorSettingHsv);
        if (caps?.isVariableColorTemp) interfaces.push(ScryptedInterface.ColorSettingTemperature);
        return { kasaClass: 'bulb', type: ScryptedDeviceType.Light, interfaces };
    }
    // A dimmer plug or switch (HS220, KS230, ...) is almost always wired to a light, so it is
    // exposed as a Light, like a bulb; the stored class is what tells the two apart.
    if (cls === 'dimmer' || (device && isDimmer(device))) {
        interfaces.push(ScryptedInterface.Brightness);
        return { kasaClass: 'dimmer', type: ScryptedDeviceType.Light, interfaces };
    }
    return {
        kasaClass: cls,
        type: cls === 'switch' ? ScryptedDeviceType.Switch : ScryptedDeviceType.Outlet,
        interfaces,
    };
}

const { deviceManager, mediaManager, systemManager } = sdk;

// Re-publishes an existing device with a changed interface list and/or info, keeping the rest.
// The list a caller builds must start from state.providedInterfaces, which is what this
// plugin registered; state.interfaces also holds mixin-provided ones (HomeKit, NVR, ...), and
// passing those back would claim them as ours.
async function republishDevice(
    nativeId: ScryptedNativeId,
    changes: { interfaces?: string[]; info?: Device['info'] },
): Promise<void> {
    const state = nativeId && deviceManager.getDeviceState(nativeId);
    if (!state) return;
    await deviceManager.onDeviceDiscovered({
        nativeId,
        name: state.name || nativeId,
        type: (state.type || ScryptedDeviceType.Unknown) as ScryptedDeviceType,
        interfaces: changes.interfaces ?? state.providedInterfaces ?? [],
        info: changes.info ?? state.info,
        // An empty string would clear the room; undefined leaves it alone.
        room: state.room || undefined,
    });
}

// Walk every known device's state to collect existing room names. Used to populate the room
// dropdown so the user picks an existing room instead of typing a new one. Cached for 2 s so
// rapid back-to-back calls (Scrypted's UI sometimes re-fetches on every render of the Add
// Device dialog) don't repeatedly walk the entire system state, which can be hundreds of KB.
let knownRoomsCache: { rooms: string[]; at: number } | undefined;
function getKnownRooms(): string[] {
    const now = Date.now();
    if (knownRoomsCache && now - knownRoomsCache.at < 2000) return knownRoomsCache.rooms;
    const rooms = new Set<string>();
    const states = systemManager.getSystemState();
    for (const id of Object.keys(states)) {
        const room = states[id]?.room?.value;
        if (typeof room === 'string' && room.trim()) rooms.add(room.trim());
    }
    const out = [...rooms].sort((a, b) => a.localeCompare(b));
    knownRoomsCache = { rooms: out, at: now };
    return out;
}

// The on/off child devices a camera can have. Each is published only when the camera answers
// the matching LINKIE2 probe, under the camera's nativeId plus the suffix.
interface CameraChildSpec {
    suffix: string;
    // Appended to the camera's name.
    label: string;
    type: ScryptedDeviceType;
    set(camera: KasaCamera, on: boolean): Promise<void>;
    // True when `set` writes the child's `on` itself, so the child must not.
    setsOwnState?: boolean;
}

const CAMERA_CHILDREN = {
    // The Kasa app calls this the "spotlight" (e.g. KC420WS). At the protocol level it is
    // dayNight.set_force_lamp_state: the firmware treats it as a generic forced-lamp state.
    spotlight: {
        suffix: '-spotlight',
        label: 'Spotlight',
        type: ScryptedDeviceType.Light,
        set: (camera, on) => camera.linkie().setForceLampState(on),
    },
    // The camera auto-stops the siren after the duration set in the Kasa app (default 30 s),
    // so the `on` shown in Scrypted may not reflect that auto-off until something polls again.
    siren: {
        suffix: '-siren',
        label: 'Siren',
        // HomeKit folds a camera's Light and Siren children into the camera accessory; any
        // other type is bridged as a standalone accessory.
        type: ScryptedDeviceType.Siren,
        set: (camera, on) => camera.linkie().setSirenState(on),
    },
    // The camera's own on/off, inverted so it reads naturally in HomeKit automations ("when I
    // arrive, turn on Kitchen Privacy Mode"): on = camera turned off. It mirrors the camera's
    // PrivacyMode, which does the work and keeps this child's state in step.
    privacy: {
        suffix: '-privacy',
        label: 'Privacy Mode',
        type: ScryptedDeviceType.Switch,
        set: (camera, on) => camera.setPrivacyMode(on),
        setsOwnState: true,
    },
} satisfies Record<string, CameraChildSpec>;
type CameraChildKind = keyof typeof CAMERA_CHILDREN;
const CAMERA_CHILD_KINDS = Object.keys(CAMERA_CHILDREN) as CameraChildKind[];

class KasaCameraChild extends ScryptedDeviceBase implements OnOff {
    constructor(
        private camera: KasaCamera,
        private spec: CameraChildSpec,
        nativeId: string,
    ) {
        super(nativeId);
    }

    turnOn(): Promise<void> {
        return this.set(true);
    }

    turnOff(): Promise<void> {
        return this.set(false);
    }

    private async set(on: boolean): Promise<void> {
        await this.spec.set(this.camera, on);
        if (!this.spec.setsOwnState) this.on = on;
    }
}

// Child devices (camera spotlight/siren/privacy, multi-outlet KLAP sockets) share their
// parent's identity/transport. Anything that walks getNativeIds() (refresh, migrations,
// inventory) must skip them or they get re-published / double-counted.
function isCameraChildNativeId(nativeId: string): boolean {
    return CAMERA_CHILD_KINDS.some(kind => nativeId.endsWith(CAMERA_CHILDREN[kind].suffix));
}

function isPluginChildNativeId(nativeId: string): boolean {
    return isCameraChildNativeId(nativeId) || isKlapChildNativeId(nativeId);
}

// Scrypted PTZ magnitudes are -1..1; Kasa's set_move takes a 1..10 step size. Same
// ceil(|v| * 10) mapping the Reolink plugin uses, so UI arrow taps behave alike across brands.
function kasaPtzSpeed(v: number): number {
    return Math.min(10, Math.max(1, Math.ceil(Math.abs(v) * 10)));
}

class KasaCamera
    extends ScryptedDeviceBase
    implements
        VideoCamera,
        Camera,
        MotionSensor,
        Settings,
        Intercom,
        DeviceProvider,
        OnOff,
        PanTiltZoom,
        PrivacyMode,
        Readme
{
    private intercomSession?: KasaTalkSession;
    private intercomFfmpeg?: ChildProcess;
    // Bumped on every start/stop so a startIntercom awaiting ffmpegInput/ffmpegPath cannot
    // open a session after a newer startIntercom or stopIntercom superseded it.
    private intercomGeneration = 0;
    // Child device objects, created on first use (see child()).
    private children = new Map<CameraChildKind, KasaCameraChild>();
    // Set while stream attempts are failing because the camera is turned off, so the
    // "turned off" / "back on" transitions are logged once instead of on every retry.
    private cameraOffLogged = false;
    // Bumped on every privacy change we make, so a camera-state probe that raced one can tell
    // its answer is stale.
    private privacyChanges = 0;
    private lastPrivacySet = false;
    private privacyPoll?: NodeJS.Timeout;
    // Set by release(); a refresh or stream retry still in flight must not re-arm the poll.
    private released = false;
    // Stream attempts parked in waitForCameraOn(), woken early when Privacy Mode is turned off.
    private cameraOffWaiters = new Set<() => void>();
    // Stream attempts parked in waitWhileStreamDisconnected(), woken early when "Disconnect
    // video stream" is turned back off or the camera is released.
    private streamDisconnectedWaiters = new Set<() => void>();
    // Set while :19443 refuses connections but the control plane still answers: the camera's
    // stream server has died. Holds the time we first saw it, for the one-shot log line, the
    // recovery message, and the auto-reboot grace period.
    private streamDownSince?: number;
    private lastAutoRebootAt = 0;
    private streamStatus?: { state: 'active' | 'down' | 'off' | 'disconnected'; since: number; detail?: string };
    // Kill switches for any in-flight video streams. Stored so we can tear them down when
    // the user changes network/auth settings — otherwise the existing TCP connection keeps
    // talking to the old IP and clients see "phantom" video from a stale endpoint.
    private activeStreamKills = new Set<Deferred<void>>();
    // Camera motion polling: the pending poll timer, the timer that clears motionDetected after
    // the hold, and the current backoff after failed polls.
    private motionPoll?: NodeJS.Timeout;
    private motionPolling = false;
    private motionHoldTimer?: NodeJS.Timeout;
    private motionPollBackoffMs = MOTION_POLL_MS;
    private motionPollFailing = false;
    // The last good snapshot, served when the camera fails the next one. Memory only.
    private lastSnapshot?: { jpeg: Buffer; at: number };
    // Fallback logging. A camera on a weak link answers some snapshots late and the next one
    // in time, so one line per fallback and per recovery would fill the console: fallbacks in
    // a row are counted to tell an outage from a slow answer, and the rest are summarized.
    private snapshotFallbackStreak = 0;
    private snapshotFallbacksUnreported = 0;
    private snapshotFallbackReportedAt = 0;
    // The requests a fallback was counted for; callers that shared one count once.
    private snapshotFallbackCounted = new WeakSet<Promise<Buffer>>();
    // Bumped by dropSnapshot(), so a request that was in flight across it neither puts a
    // picture back nor is shared with callers that came after.
    private snapshotGeneration = 0;
    // Whether the latest drop was for a camera that is off, so a request waiting across it
    // fails with that reason.
    private snapshotDroppedOff = false;
    private snapshotFlight?: { generation: number; promise: Promise<Buffer>; startedAt: number };
    // The connection settings the kept snapshot was taken with.
    private snapshotEndpoint?: string;
    // Latched once a reactive LAN sweep has run for this camera while unreachable, so an
    // intentionally unplugged camera does not trigger repeated sweeps on every cooldown.
    private unreachableReported = false;
    // Cached SD card state from refreshChildDevices() or after formatting.
    private sdCardState?: KasaSdCardState;
    private sdFormatPollTimer?: NodeJS.Timeout;

    constructor(
        nativeId: string,
        private readonly onUnreachable?: UnreachableCallback,
    ) {
        super(nativeId);
        // Probe-and-register child devices once settings are available. process.nextTick
        // defers past constructor so storageSettings is fully wired.
        process.nextTick(() => {
            if (this.storageSettings.values.disconnectStream) this.setStreamStatus('disconnected');
            // Resume watching for the camera coming back on even if the probe below can't reach
            // it; otherwise a persisted "off" would stay off in HomeKit indefinitely.
            if (this.privacyMode) this.setPrivacyPoll(true);
            // Motion can start now if MotionSensor is already published, as it is after a restart;
            // otherwise applyCameraFeatures below publishes it first.
            const provided = deviceManager.getDeviceState(this.nativeId)?.providedInterfaces;
            if (this.storageSettings.values.cameraMotion && provided?.includes(ScryptedInterface.MotionSensor))
                this.startMotionPoll();
            // After the refresh, which re-publishes providedInterfaces from its own snapshot and
            // would undo an interface change made while it ran.
            this.refreshChildDevices()
                .catch(e => this.console.warn('refreshChildDevices failed', e))
                .finally(() => this.applyCameraFeatures());
        });
    }

    clearUnreachable(): void {
        this.unreachableReported = false;
    }

    private reportIfStaleIp(e: unknown): void {
        if (this.released || this.unreachableReported || !this.onUnreachable) return;
        // Never treat a wedged stream server (where :10443 still answered) or Privacy Mode
        // as a rotated IP.
        if (e instanceof CameraOffError || e instanceof StreamServerDownError) return;
        if (!isStaleIpError(e, true)) return;
        const msg = e instanceof Error ? e.message : String(e);
        if (this.onUnreachable(`${this.name || this.nativeId}: ${msg}`)) {
            this.unreachableReported = true;
        }
    }

    private cachedLinkie?: { client: KasaLinkieClient; ip: string; username: string; password: string };
    linkie(): KasaLinkieClient {
        const { ip, username, password } = this.storageSettings.values;
        // Don't pass storageSettings.port — that's the stream port (19443). LINKIE2 lives
        // on its own fixed port (10443) which the client supplies as a default.
        const c = this.cachedLinkie;
        if (c && c.ip === ip && c.username === username && c.password === password) return c.client;
        // The old client's kept-alive socket points at the old endpoint or credentials.
        c?.client.destroy();
        const client = new KasaLinkieClient({ ip, username, password }, this.console);
        this.cachedLinkie = { client, ip, username, password };
        return client;
    }

    private childNativeId(kind: CameraChildKind): string {
        return `${this.nativeId}${CAMERA_CHILDREN[kind].suffix}`;
    }

    private child(kind: CameraChildKind): KasaCameraChild {
        let child = this.children.get(kind);
        if (!child) {
            child = new KasaCameraChild(this, CAMERA_CHILDREN[kind], this.childNativeId(kind));
            this.children.set(kind, child);
        }
        return child;
    }

    // Publishes a child the camera turned out to have, and returns its device object.
    private async publishChild(kind: CameraChildKind): Promise<KasaCameraChild> {
        await deviceManager.onDeviceDiscovered({
            nativeId: this.childNativeId(kind),
            name: `${this.name || 'Kasa Camera'} ${CAMERA_CHILDREN[kind].label}`,
            type: CAMERA_CHILDREN[kind].type,
            interfaces: [ScryptedInterface.OnOff],
            providerNativeId: this.nativeId,
            // Inherit the camera's room so children show up next to it in the UI.
            // Empty string would clear an existing room assignment, so pass undefined.
            room: this.room || undefined,
        });
        return this.child(kind);
    }

    // Shown as the read-only "Video stream" setting. It can't be the Online interface: the
    // rebroadcast mixin claims Online above us, the server only keeps the topmost implementer's
    // value, and that mixin never sets it false for a single-stream camera, so a camera whose
    // stream server died still read as online. Only the stream attempt knows, so it records this.
    private setStreamStatus(state: 'active' | 'down' | 'off' | 'disconnected', detail?: string): void {
        const prev = this.streamStatus;
        if (prev?.state === state && prev.detail === detail) return;
        this.streamStatus = { state, detail, since: prev?.state === state ? prev.since : Date.now() };
        // Refreshes the settings page if it is open. (The Readme card can't be used for this:
        // the UI fetches it once per page and doesn't listen for events.)
        this.onDeviceEvent(ScryptedInterface.Settings, undefined);
    }

    // The value is a single-line text field that the UI clips, so it carries only the state and
    // duration; the reason goes in the description, which wraps.
    private describeStreamStatus(): { value: string; description: string } {
        const s = this.streamStatus;
        if (!s) return { value: 'Not connected yet', description: 'No stream attempt since the plugin started.' };
        // Relative time: the server's clock is often UTC in a container, so a wall time would mislead.
        const ago = formatDuration(Date.now() - s.since);
        if (s.state === 'active')
            return { value: `Active for ${ago}`, description: 'The latest connection to the video stream succeeded.' };
        if (s.state === 'off')
            return { value: `Off for ${ago}`, description: 'The camera is turned off (Privacy Mode).' };
        if (s.state === 'disconnected')
            return {
                value: `Disconnected for ${ago}`,
                description:
                    'Video stream is disconnected in Settings so another app or system can connect to the camera.',
            };
        return {
            value: `Down for ${ago}`,
            description: s.detail || 'The latest connection to the video stream failed.',
        };
    }

    // The SDK only generates accessors for the properties it knows, so privacyMode goes through
    // the device state directly.
    get privacyMode(): boolean | undefined {
        this._lazyLoadDeviceState();
        return (this as any)._deviceState?.privacyMode;
    }

    set privacyMode(value: boolean | undefined) {
        this._lazyLoadDeviceState();
        (this as any)._deviceState.privacyMode = value;
    }

    // Records the camera's on/off on both the camera (PrivacyMode) and the Privacy Mode child,
    // only when it changed, so repeated stream retries don't fire events. `force` covers the
    // refresh that first publishes PrivacyMode: the plugin's copy of providedInterfaces may not
    // include it yet right after onDeviceDiscovered, so the published check would skip the write.
    private updatePrivacyState(off: boolean, force = false): void {
        // Cameras without the switch never get PrivacyMode, and the server rejects writes to an
        // interface the device doesn't implement ("PrivacyMode not implemented").
        const published = deviceManager
            .getDeviceState(this.nativeId)
            ?.providedInterfaces?.includes(PRIVACY_MODE_INTERFACE);
        if (force || (published && this.privacyMode !== off)) this.privacyMode = off;
        // The child object is created lazily; a stream error can arrive before the first refresh
        // reached the camera, and the child's persisted state should still follow.
        const privacy =
            this.children.get('privacy') ??
            (deviceManager.getNativeIds().includes(this.childNativeId('privacy')) ? this.child('privacy') : undefined);
        if (privacy && privacy.on !== off) privacy.on = off;
        if (off) this.dropSnapshot(true);
        this.setPrivacyPoll(off);
    }

    private setPrivacyPoll(off: boolean): void {
        if (off && !this.privacyPoll && !this.released) {
            this.privacyPoll = setInterval(
                () =>
                    this.pollCameraBackOn().catch(e => this.console.warn('privacy poll failed:', (e as Error).message)),
                PRIVACY_POLL_MS,
            );
        } else if (!off && this.privacyPoll) {
            clearInterval(this.privacyPoll);
            this.privacyPoll = undefined;
        }
    }

    private async pollCameraBackOn(): Promise<void> {
        const changes = this.privacyChanges;
        if ((await this.linkie().getCameraEnabled()) !== 'on' || changes !== this.privacyChanges) return;
        this.console.log('camera was turned back on');
        this.updatePrivacyState(false);
        this.wakeCameraOffWaiters();
    }

    async setPrivacyMode(privacyMode: boolean): Promise<void> {
        await this.linkie().setCameraEnabled(!privacyMode);
        this.privacyChanges++;
        this.lastPrivacySet = privacyMode;
        this.updatePrivacyState(privacyMode);
        // A stream attempt may be parked waiting for the camera to come back on; let it
        // connect now instead of at its next poll.
        if (!privacyMode) this.wakeCameraOffWaiters();
    }

    // The two opt-in camera features. Each is published as an interface only while its setting is
    // on: Camera makes the Snapshot plugin take pictures from the camera instead of decoding a
    // prebuffer frame, and MotionSensor is where Video Analysis and HomeKit read motion from.
    // Runs are queued: each reads the settings when it starts, so after a quick on/off the last
    // change wins instead of an earlier run finishing late with the old values.
    private cameraFeaturesQueue: Promise<void> = Promise.resolve();
    private applyCameraFeatures(): Promise<void> {
        const run = this.cameraFeaturesQueue.then(() => this.applyCameraFeaturesNow());
        this.cameraFeaturesQueue = run.catch(() => {});
        return run;
    }

    private async applyCameraFeaturesNow(): Promise<void> {
        const { cameraMotion, cameraSnapshots } = this.storageSettings.values;
        // Stop before unpublishing MotionSensor and start after publishing it: the server rejects
        // a motionDetected write for an interface the device doesn't implement.
        if (!cameraMotion) this.stopMotionPoll();

        const provided = deviceManager.getDeviceState(this.nativeId)?.providedInterfaces;
        if (!provided) return;
        const optional: string[] = [ScryptedInterface.Camera, ScryptedInterface.MotionSensor];
        const want = provided.filter(i => !optional.includes(i));
        if (cameraSnapshots) want.push(ScryptedInterface.Camera);
        if (cameraMotion) want.push(ScryptedInterface.MotionSensor);
        if (want.length !== provided.length || !want.every(i => provided.includes(i)))
            await republishDevice(this.nativeId, { interfaces: want });

        if (cameraMotion) this.startMotionPoll();
    }

    // Bumped on every start/stop, so a poll that was in flight across one doesn't act on a
    // stopped loop or start a second one.
    private motionPollGeneration = 0;

    private startMotionPoll(): void {
        if (this.motionPolling || this.released) return;
        this.motionPolling = true;
        this.motionPollGeneration++;
        this.motionPollBackoffMs = MOTION_POLL_MS;
        // A true left in the device state (from before a restart, or by a removed Video Analysis
        // mixin) would otherwise stick until the camera's next detection. Unconditional: a value
        // a mixin wrote isn't in this plugin's copy of the state, so a `!== false` check misses it.
        this.motionDetected = false;
        this.scheduleMotionPoll(0);
    }

    private stopMotionPoll(): void {
        if (!this.motionPolling) return;
        this.haltMotionPoll();
        this.clearMotion();
    }

    // Ends the loop without writing motionDetected.
    private haltMotionPoll(): void {
        this.motionPolling = false;
        this.motionPollGeneration++;
        clearTimeout(this.motionPoll);
        this.motionPoll = undefined;
    }

    private clearMotion(): void {
        clearTimeout(this.motionHoldTimer);
        this.motionHoldTimer = undefined;
        if (this.motionDetected) this.motionDetected = false;
    }

    private scheduleMotionPoll(delayMs: number): void {
        const generation = this.motionPollGeneration;
        this.motionPoll = setTimeout(() => {
            this.motionPoll = undefined;
            if (generation === this.motionPollGeneration) this.pollMotion(generation);
        }, delayMs);
    }

    private async pollMotion(generation: number): Promise<void> {
        const { ip, username, password } = this.storageSettings.values;
        // A camera that is off detects nothing, and a manually added one may lack credentials.
        if (this.privacyMode || !ip || !username || !password) {
            this.clearMotion();
            this.scheduleMotionPoll(MOTION_POLL_PRIVACY_MS);
            return;
        }
        let delay = MOTION_POLL_MS;
        try {
            const moving = await this.linkie().getMotionDetected();
            if (generation !== this.motionPollGeneration) return;
            if (this.motionPollFailing) {
                this.motionPollFailing = false;
                this.console.log('camera motion polling recovered');
            }
            this.motionPollBackoffMs = MOTION_POLL_MS;
            if (moving) this.onCameraMotion();
        } catch (e) {
            if (generation !== this.motionPollGeneration) return;
            if (e instanceof KasaLinkieError && e.errCode === KASA_LINKIE_CAMERA_OFF) {
                // Turned off outside the plugin; Privacy Mode catches up through its own poll.
                this.clearMotion();
                this.dropSnapshot(true);
                delay = MOTION_POLL_PRIVACY_MS;
            } else {
                // Logged once per outage: at one poll a second, every failure would flood the console.
                if (!this.motionPollFailing) {
                    this.motionPollFailing = true;
                    this.console.warn('camera motion poll failed, retrying with backoff:', (e as Error).message);
                }
                delay = this.motionPollBackoffMs;
                this.motionPollBackoffMs = Math.min(this.motionPollBackoffMs * 2, MOTION_POLL_MAX_BACKOFF_MS);
            }
        }
        this.scheduleMotionPoll(delay);
    }

    // The camera's start and end are logged: a Video Analysis mixin in Replace mode hides this
    // device's motionDetected behind its own, so the console is where the camera's shows.
    private onCameraMotion(): void {
        if (!this.motionDetected) {
            this.console.log('camera motion started');
            this.motionDetected = true;
        }
        clearTimeout(this.motionHoldTimer);
        this.motionHoldTimer = setTimeout(() => {
            this.motionHoldTimer = undefined;
            if (this.motionPolling && this.motionDetected) {
                this.console.log('camera motion ended');
                this.motionDetected = false;
            }
        }, MOTION_HOLD_MS);
    }

    // Discards the kept snapshot once it is no longer this camera's current view: the camera
    // was turned off (a camera that is off must not show a picture from before), or it now
    // points at another address or account.
    private dropSnapshot(cameraOff = false): void {
        this.snapshotGeneration++;
        this.lastSnapshot = undefined;
        this.snapshotDroppedOff = cameraOff;
    }

    // Asks the camera whether it is off, and records it if so. Shared, and it acts on the answer
    // itself, so one that arrives after a caller stopped waiting still drops the kept snapshot.
    private readonly checkCameraOff = singleFlight(async () => {
        const privacyChanges = this.privacyChanges;
        const linkie = this.linkie();
        // Quiet: with the camera off the network this fails on every fallback, and the snapshot
        // failure is already logged once.
        if ((await linkie.getCameraEnabled(true)) !== 'off') return false;
        // The camera was re-pointed or released meanwhile; the answer is about the old one.
        if (this.released || this.linkie() !== linkie) return false;
        // Privacy Mode was changed while the check was in flight; its 'off' may be stale.
        if (privacyChanges !== this.privacyChanges) return this.lastPrivacySet;
        this.updatePrivacyState(true);
        return true;
    });

    // Compared on use, like linkie(), rather than hooked into each place that changes the
    // settings: the address also changes through Refresh devices, which writes it directly.
    private dropSnapshotIfReconfigured(): void {
        const { ip, port, username, password } = this.storageSettings.values;
        const endpoint = JSON.stringify([ip, port, username, password]);
        if (endpoint === this.snapshotEndpoint) return;
        this.dropSnapshot();
        this.snapshotEndpoint = endpoint;
    }

    // Opens a media connection (:19443 stream/snapshot or :18443 talk) using standard TLS on
    // 2.3.x cameras and TLS-PSK on 2.4.x cameras. If the camera hasn't been identified as TPAP
    // yet and rejects standard TLS with Alert 40 (handshake_failure), fetches the media PSK over
    // TPAP (:10443) and retries. If a cached PSK is stale (bad_record_mac / unknown_psk_identity),
    // refreshes the PSK once and retries.
    private async withMediaPsk<T>(connect: (psk?: KasaMediaPsk) => Promise<T>): Promise<T> {
        const linkie = this.linkie();
        const connectWithPsk = async (): Promise<T> => {
            const psk = await linkie.getMediaPsk(false);
            try {
                return await connect(psk);
            } catch (e) {
                if (!isTlsPskError(e)) throw e;
                this.console.log('camera media TLS-PSK rejected; refreshing media PSK');
                linkie.invalidateMediaPsk();
                const fresh = await linkie.getMediaPsk(true);
                return connect(fresh);
            }
        };

        if (linkie.isTpap()) return connectWithPsk();

        try {
            return await connect(undefined);
        } catch (e) {
            if (!isTlsHandshakeFailure(e)) throw e;
            this.console.log('camera media port requires TLS-PSK (firmware 2.4.x); fetching media PSK via TPAP');
            return connectWithPsk();
        }
    }

    // One request at a time: concurrent callers (HomeKit asks for several sizes at once) share
    // it, and a request that outlived its caller's wait still refreshes the kept snapshot.
    // `share` is false for an event request, which must not get a picture that a request
    // started before the event is still delivering.
    private fetchSnapshot(share: boolean): Promise<Buffer> {
        const generation = this.snapshotGeneration;
        if (share && this.snapshotFlight?.generation === generation) return this.snapshotFlight.promise;
        const { ip, port, username, password } = this.storageSettings.values;
        const promise = this.withMediaPsk(psk => fetchKasaSnapshot({ ip, port, username, password, psk }))
            .then(
                jpeg => {
                    if (generation === this.snapshotGeneration) this.lastSnapshot = { jpeg, at: Date.now() };
                    return jpeg;
                },
                (e: Error) => {
                    // Turned off outside the plugin (Kasa app) since Privacy Mode last synced.
                    // Handled here so it counts even when no caller is still waiting.
                    if (!(e instanceof KasaSnapshotError) || e.statusCode !== 503) throw e;
                    if (generation === this.snapshotGeneration) this.dropSnapshot(true);
                    throw new CameraOffError();
                },
            )
            .finally(() => {
                if (this.snapshotFlight?.promise === promise) this.snapshotFlight = undefined;
            });
        this.snapshotFlight = { generation, promise, startedAt: Date.now() };
        return promise;
    }

    // HomeKit refreshes an open camera tile every few seconds, so fallbacks are not logged one
    // by one: an outage (several in a row) is logged once when it starts, and the occasional
    // slow answer is summarized at most once per SNAPSHOT_FALLBACK_REPORT_MS.
    private logSnapshotFallback(request: Promise<Buffer>, reason: string): void {
        if (this.snapshotFallbackCounted.has(request)) return;
        this.snapshotFallbackCounted.add(request);
        this.snapshotFallbackStreak++;
        this.snapshotFallbacksUnreported++;
        const now = Date.now();
        if (this.snapshotFallbackStreak === SNAPSHOT_OUTAGE_STREAK) {
            this.console.warn(
                `camera snapshots keep failing (${reason}); serving the last good one until they recover`,
            );
        } else if (now - this.snapshotFallbackReportedAt >= SNAPSHOT_FALLBACK_REPORT_MS) {
            const count = this.snapshotFallbacksUnreported;
            this.console.log(
                `camera snapshot was slow or failed (${reason}); served the last good one` +
                    (count > 1 ? ` (${count} times since the last report)` : ''),
            );
        } else {
            return;
        }
        this.snapshotFallbackReportedAt = now;
        this.snapshotFallbacksUnreported = 0;
    }

    // Camera interface, published only while "Snapshots from camera" is on.
    async takePicture(options?: RequestPictureOptions): Promise<MediaObject> {
        // The camera answers 503 when it's off; skip the round trip.
        if (this.privacyMode) {
            this.dropSnapshot(true);
            throw new CameraOffError();
        }
        this.dropSnapshotIfReconfigured();
        const generation = this.snapshotGeneration;
        const last = this.lastSnapshot;
        // An event request (a motion notification or thumbnail) must show what just happened, so
        // it never gets the kept snapshot.
        const event = options?.reason === 'event';
        const kept = !event && last && Date.now() - last.at < SNAPSHOT_FALLBACK_MAX_AGE_MS ? last : undefined;
        const fresh = this.fetchSnapshot(!event);
        // When the request started, which is earlier than now for a caller that joined one.
        const started = this.snapshotFlight?.promise === fresh ? this.snapshotFlight.startedAt : Date.now();

        let jpeg: Buffer | undefined;
        let reason = `no answer after ${SNAPSHOT_FALLBACK_AFTER_MS / 1000} s`;
        if (!kept) {
            jpeg = await fresh;
        } else {
            try {
                jpeg = await withTimeout(fresh, SNAPSHOT_FALLBACK_AFTER_MS, undefined);
            } catch (e) {
                if (e instanceof CameraOffError) throw e;
                reason = (e as Error).message;
            }
        }
        if (jpeg) {
            // Only a timely answer ends a streak: an event request waits as long as it takes, and
            // a late one would otherwise read as a recovery from a camera that is still slow.
            if (Date.now() - started < SNAPSHOT_FALLBACK_AFTER_MS) {
                if (this.snapshotFallbackStreak >= SNAPSHOT_OUTAGE_STREAK) {
                    this.console.log('camera snapshots recovered');
                    this.snapshotFallbacksUnreported = 0;
                }
                this.snapshotFallbackStreak = 0;
            }
            return mediaManager.createMediaObject(jpeg, 'image/jpeg');
        }

        // The kept snapshot may have been dropped during a wait: the camera was turned off,
        // re-pointed or released.
        const stillKept = () => {
            if (this.privacyMode) throw new CameraOffError();
            this.dropSnapshotIfReconfigured();
            if (generation === this.snapshotGeneration) return;
            throw this.snapshotDroppedOff ? new CameraOffError() : new Error(`Kasa camera snapshot failed: ${reason}`);
        };
        stillKept();
        // Ask the control plane too: the camera may have been turned off in the Kasa app, which
        // the plugin only learns from a stream attempt or a 503, and neither may have happened.
        // Bounded, so an unreachable camera doesn't add the full LINKIE timeout; no answer
        // leaves the state unknown and the kept snapshot is served.
        if (await withTimeout(this.checkCameraOff(), SNAPSHOT_OFF_CHECK_MS, false)) throw new CameraOffError();
        stillKept();
        this.logSnapshotFallback(fresh, reason);
        // The request may have finished during the check above, leaving a newer one than `kept`.
        return mediaManager.createMediaObject((this.lastSnapshot ?? kept!).jpeg, 'image/jpeg');
    }

    async getPictureOptions(): Promise<ResponsePictureOptions[]> {
        // The camera serves one fixed 640x360 JPEG; it takes no size or channel options.
        return [{ id: 'snapshot', name: 'Camera Snapshot', picture: { width: 640, height: 360 } }];
    }

    // Shared between concurrent triggers (constructor, putSetting, post-adoption). The probes
    // are sequential per call; two runs in parallel would double the request load on the
    // camera, and racing onDeviceDiscovered() could re-register children twice.
    readonly refreshChildDevices = singleFlight(() => this.refreshChildDevicesInternal());

    private async refreshChildDevicesInternal(): Promise<void> {
        const { ip, username, password } = this.storageSettings.values;
        if (!ip || !username || !password) return;

        const linkie = this.linkie();
        // Probe each capability sequentially. The Kasa iOS app issues LINKIE2 calls
        // serially; firing them in parallel against the same camera occasionally drops
        // responses (likely camera-side request serialization).
        const privacyChanges = this.privacyChanges;
        const ledState = await linkie.getLedStatus();
        const lampState = await linkie.getForceLampState();
        const sirenState = await linkie.getSirenState();
        const cameraEnabled = await linkie.getCameraEnabled();
        const ptzCapability = await linkie.getPtzCapability();
        const ptzPresets = ptzCapability ? await linkie.getPtzPresets() : [];
        const sdCardState = await linkie.getSdCardState();
        if (sdCardState !== undefined) {
            this.sdCardState = sdCardState;
            this.onDeviceEvent(ScryptedInterface.Settings, undefined);
        }

        if (ledState !== undefined) this.on = ledState === 'on';

        // PanTiltZoom and PrivacyMode are added on the camera itself (not a child), so only
        // re-publish when one is missing. Never removed on a failed probe: an unreachable camera
        // looks the same as an unsupported one, and the hardware can't lose its motor or its
        // on/off switch.
        const provided = deviceManager.getDeviceState(this.nativeId)?.providedInterfaces || [];
        const missing: string[] = [];
        if (ptzCapability && !provided.includes(ScryptedInterface.PanTiltZoom)) {
            this.console.log(`pan/tilt detected (max_x=${ptzCapability.maxX}, max_y=${ptzCapability.maxY})`);
            missing.push(ScryptedInterface.PanTiltZoom);
        }
        const privacyModeAdded = cameraEnabled !== undefined && !provided.includes(PRIVACY_MODE_INTERFACE);
        if (privacyModeAdded) missing.push(PRIVACY_MODE_INTERFACE);
        if (missing.length) await republishDevice(this.nativeId, { interfaces: [...provided, ...missing] });

        if (ptzCapability) {
            this.ptzCapabilities = {
                pan: true,
                tilt: true,
                zoom: false,
                presets: Object.fromEntries(ptzPresets.map(p => [String(p.index), p.name])),
            };
        }

        if (lampState !== undefined) (await this.publishChild('spotlight')).on = lampState === 'on';
        if (sirenState !== undefined) (await this.publishChild('siren')).on = sirenState === 'on';

        if (cameraEnabled !== undefined) {
            // This also creates the child object: getNativeIds() may not list it yet (the server
            // pushes that separately), and updatePrivacyState only syncs a child it can find.
            await this.publishChild('privacy');
            // A privacy change made during the probes is newer than cameraEnabled.
            const off = privacyChanges === this.privacyChanges ? cameraEnabled === 'off' : this.lastPrivacySet;
            this.updatePrivacyState(off, privacyModeAdded);
        }

        // Populate device metadata (model, hw_ver, firmware, MAC, serial) from system.get_sysinfo
        // when missing — covers manually-added cameras and 2.4.x TPAP cameras that don't answer
        // UDP 9999 discovery.
        const existingInfo = deviceManager.getDeviceState(this.nativeId)?.info || {};
        if (
            !this.released &&
            (!existingInfo.model ||
                !existingInfo.mac ||
                !existingInfo.firmware ||
                !existingInfo.version ||
                !existingInfo.serialNumber)
        ) {
            const sys = await linkie.getSysInfo();
            if (sys && !this.released) {
                const pick = (v: unknown, fallback?: string): string | undefined =>
                    typeof v === 'string' && v.trim() ? v.trim() : fallback;
                const newInfo = {
                    ...existingInfo,
                    manufacturer: KASA_MANUFACTURER,
                    model: pick(sys.model, existingInfo.model),
                    version: pick(sys.hw_ver, existingInfo.version),
                    firmware: pick(sys.sw_ver, existingInfo.firmware),
                    mac: pick(sys.mic_mac ?? sys.mac, existingInfo.mac),
                    serialNumber: pick(sys.dev_id ?? sys.deviceId, existingInfo.serialNumber),
                    ip: ip || existingInfo.ip,
                };
                if (
                    newInfo.model !== existingInfo.model ||
                    newInfo.version !== existingInfo.version ||
                    newInfo.firmware !== existingInfo.firmware ||
                    newInfo.mac !== existingInfo.mac ||
                    newInfo.serialNumber !== existingInfo.serialNumber
                ) {
                    await republishDevice(this.nativeId, { info: newInfo });
                }
            }
        }
    }

    async getDevice(nativeId: string): Promise<any> {
        const kind = CAMERA_CHILD_KINDS.find(k => nativeId === this.childNativeId(k));
        return kind && this.child(kind);
    }

    async releaseDevice(_id: string, nativeId: string): Promise<void> {
        // Drop the cached child so state updates stop writing to a removed device; a later
        // refresh re-creates it if the camera still has the feature.
        for (const kind of CAMERA_CHILD_KINDS) {
            if (nativeId === this.childNativeId(kind)) this.children.delete(kind);
        }
    }

    storageSettings = new StorageSettings(this, {
        ip: {
            title: 'IP Address',
            placeholder: '192.168.1.100',
        },
        port: {
            title: 'Port',
            type: 'number',
            defaultValue: KASA_DEFAULT_PORT,
        },
        username: {
            title: 'Username (Kasa Email)',
            placeholder: 'user@example.com',
            description: 'The TP-Link/Kasa account email associated with the camera.',
        },
        password: {
            title: 'Password (Kasa Account)',
            type: 'password',
            description: 'The TP-Link/Kasa account password.',
        },
        disconnectStream: {
            title: 'Disconnect video stream',
            type: 'boolean',
            defaultValue: false,
            description:
                'Close the live video stream and pause reconnects so another app or system can connect to the ' +
                'camera (Kasa cameras accept only one live stream at a time). Turn back off to resume video in Scrypted.',
        },
        autoReboot: {
            title: 'Auto-reboot when video stops',
            type: 'boolean',
            defaultValue: false,
            description:
                'Reboot the camera automatically when its video stream has refused connections for ' +
                `${STREAM_DOWN_REBOOT_AFTER_MS / 60_000} minutes while it still answers controls. ` +
                `At most once every ${AUTO_REBOOT_COOLDOWN_MS / 60_000} minutes.`,
        },
        cameraMotion: {
            title: 'Motion events from camera',
            type: 'boolean',
            defaultValue: false,
            description:
                "Use the camera's own motion detection as this device's motion sensor, read over the local " +
                'network once a second. No video is decoded on the server. Sensitivity and zones come from ' +
                'the Kasa app. Person detection and a doorbell ring also count as motion. If Video Analysis ' +
                'runs on this camera, its Built-In Motion Sensor option decides which one wins (Replace, the ' +
                "default, ignores the camera's).",
        },
        cameraSnapshots: {
            title: 'Snapshots from camera',
            type: 'boolean',
            defaultValue: false,
            description:
                'Take snapshots from the camera (a 640x360 JPEG in about half a second) instead of decoding ' +
                'a frame from the video stream. For full-resolution snapshots, leave this off or set the ' +
                'Snapshot plugin option Snapshots from Prebuffer to Enabled.',
        },
    });

    private formatSdCardStatus(sd: KasaSdCardState): string {
        if (sd.state === 'no sdcard') return 'No SD card';
        if (sd.state === 'formatting') return 'Formatting…';
        const usage = sd.used && sd.total ? `${sd.used} / ${sd.total}` : sd.capacity || '';
        const free = sd.free ? ` (${sd.free} free)` : '';
        return usage ? `${sd.state} — ${usage}${free}` : sd.state;
    }

    private pollSdCardAfterFormat(remainingAttempts = 20): void {
        clearTimeout(this.sdFormatPollTimer);
        this.sdFormatPollTimer = undefined;
        if (this.released || remainingAttempts <= 0) return;
        this.sdFormatPollTimer = setTimeout(async () => {
            this.sdFormatPollTimer = undefined;
            if (this.released) return;
            const refreshed = await this.linkie().getSdCardState();
            if (this.released) return;
            if (refreshed !== undefined) {
                this.sdCardState = refreshed;
                this.onDeviceEvent(ScryptedInterface.Settings, undefined);
                if (refreshed.state !== 'formatting') return;
            }
            this.pollSdCardAfterFormat(remainingAttempts - 1);
        }, 3_000);
    }

    async getSettings(): Promise<Setting[]> {
        const settings: Setting[] = [
            {
                key: 'streamStatus',
                title: 'Video stream',
                type: 'string',
                readonly: true,
                ...this.describeStreamStatus(),
            },
            ...(await this.storageSettings.getSettings()),
        ];
        if (this.sdCardState) {
            settings.push({
                key: 'sdCardStatus',
                group: 'SD Card',
                title: 'SD card',
                type: 'string',
                readonly: true,
                value: this.formatSdCardStatus(this.sdCardState),
            });
            if (this.sdCardState.state !== 'no sdcard') {
                settings.push({
                    key: 'formatSdCard',
                    group: 'SD Card',
                    title: 'Format SD card',
                    description:
                        "Erase all local recordings and format the camera's microSD card. This cannot be undone.",
                    type: 'button',
                });
            }
        }
        settings.push({
            key: 'reboot',
            title: 'Reboot camera',
            description:
                'Restart the camera. Fixes a camera whose video stream stopped (connection refused ' +
                'on the stream port) while it still answers controls. It is offline for about 30 s.',
            type: 'button',
        });
        return settings;
    }

    // Per-camera Readme tab. Surfaces what the user can't easily see otherwise: the
    // firmware/serial the adopted device reports and which HTTPS ports the plugin is
    // talking to (stream / talk / control). Live state (LED on/off, spotlight on/off,
    // motion, ...) is not duplicated here — the device page already shows it live.
    async getReadmeMarkdown(): Promise<string> {
        const info = this.info || {};
        const { ip, port } = this.storageSettings.values;
        const ipLine = ip || info.ip || '?';
        const streamPort = port || KASA_DEFAULT_PORT;
        const isTpap = !!this.cachedLinkie?.client.isTpap();
        return [
            `# ${this.name || 'Kasa Camera'}`,
            '',
            '## Device',
            '',
            '```',
            renderKv([
                ['Model', info.model || '?'],
                ['Hardware', info.version || '?'],
                ['Firmware', info.firmware || '?'],
                ['Serial', info.serialNumber || '?'],
                ['MAC', formatKasaMac(info.mac)],
                ['IP', ipLine],
                ['Stream port', String(streamPort)],
                ['Protocol', isTpap ? 'TPAP + TLS-PSK (2.4.x)' : 'LINKIE2 + HTTPS'],
                ...(this.sdCardState
                    ? ([['SD card', this.formatSdCardStatus(this.sdCardState)]] as [string, string][])
                    : []),
            ]),
            '```',
            '',
            '## Endpoints',
            '',
            'The plugin talks to the camera over HTTPS on three ports. The talk and control',
            'ports are fixed in the camera firmware; the stream port can be edited in the',
            "camera's Settings tab if needed:",
            '',
            '```',
            renderKv([
                ['Stream', `https://${ipLine}:${streamPort}/https/stream/mixed${isTpap ? ' (TLS-PSK)' : ''}`],
                ['Snapshot', `https://${ipLine}:${streamPort}/https/stream/snapshot.jpg${isTpap ? ' (TLS-PSK)' : ''}`],
                [
                    'Talk',
                    `https://${ipLine}:${KASA_TALK_PORT}/https/speaker/audio/g711block${isTpap ? ' (TLS-PSK)' : ''}`,
                ],
                ['Control', isTpap ? `https://${ipLine}:10443/ (TPAP)` : `https://${ipLine}:10443/data/LINKIE2.json`],
            ]),
            '```',
        ].join('\n');
    }

    async putSetting(key: string, value: SettingValue): Promise<void> {
        if (key === 'formatSdCard') {
            this.console.log('formatting camera SD card');
            await this.linkie().formatSdCard();
            const refreshed = await this.linkie().getSdCardState();
            if (refreshed !== undefined) this.sdCardState = refreshed;
            this.onDeviceEvent(ScryptedInterface.Settings, undefined);
            if (!refreshed || refreshed.state === 'formatting') this.pollSdCardAfterFormat();
            return;
        }
        if (key === 'reboot') {
            this.console.log('rebooting camera');
            // Reset auto-reboot tracking so a manual reboot doesn't immediately trigger a
            // second auto-reboot while the camera is still coming back up.
            this.streamDownSince = undefined;
            this.lastAutoRebootAt = Date.now();
            await this.linkie().reboot();
            // The camera is about to drop every socket anyway; closing ours now lets clients
            // start their reconnect loop immediately instead of waiting for a read timeout.
            this.closeStreams();
            return;
        }
        await this.storageSettings.putSetting(key, value);
        if (key === 'disconnectStream') {
            if (this.storageSettings.values.disconnectStream) {
                this.console.log('video stream disconnected; another client may connect to the camera');
                this.setStreamStatus('disconnected');
                this.closeVideoStreams();
                this.wakeCameraOffWaiters();
            } else {
                this.console.log('video stream re-enabled; resuming');
                if (this.streamStatus?.state === 'disconnected') {
                    this.streamStatus = undefined;
                    this.onDeviceEvent(ScryptedInterface.Settings, undefined);
                }
                this.wakeStreamDisconnectedWaiters();
            }
            return;
        }
        if (key === 'cameraMotion' || key === 'cameraSnapshots') {
            await this.applyCameraFeatures();
            return;
        }
        if (key === 'ip' || key === 'port' || key === 'username' || key === 'password') {
            if (key === 'ip') this.unreachableReported = false;
            // Tear down active streams + intercom — they're holding TCP sockets to the old
            // endpoint, which keeps delivering frames from the wrong camera until something
            // else closes them. Clients will reconnect against the new settings.
            this.closeStreams();
            // Re-probe child devices when network or auth settings change. Manually-added
            // cameras get their credentials filled in here (rather than at adoption), so this
            // is the moment the spotlight first becomes detectable.
            this.refreshChildDevices().catch(e => this.console.warn('refreshChildDevices failed', e));
        }
    }

    // OnOff drives the camera's status LED. HomeKit binds its CameraOperatingModeIndicator
    // characteristic to this when "Link Status Indicator" is enabled in the HomeKit per-camera
    // settings, so the user can toggle the LED from HomeKit. In Scrypted's UI this surfaces
    // as a plain on/off control on the camera page.
    async turnOn(): Promise<void> {
        await this.linkie().setLedStatus(true);
        this.on = true;
    }

    async turnOff(): Promise<void> {
        await this.linkie().setLedStatus(false);
        this.on = false;
    }

    // Kasa only exposes discrete direction steps and saved viewpoints — there's no absolute
    // positioning, home command, or zoom. set_move's smallest step is ~50 units, so Absolute
    // can't be emulated precisely either; reject those instead of approximating.
    async ptzCommand(command: PanTiltZoomCommand): Promise<void> {
        const linkie = this.linkie();
        if (command.movement === PanTiltZoomMovement.Preset || command.preset !== undefined) {
            const index = Number(command.preset);
            if (!Number.isInteger(index)) throw new Error(`invalid Kasa PTZ preset: ${command.preset}`);
            await linkie.ptzRunToPreset(index);
            return;
        }
        if (command.movement === PanTiltZoomMovement.Absolute || command.movement === PanTiltZoomMovement.Home) {
            throw new Error(`Kasa cameras do not support ${command.movement} PTZ movement`);
        }

        // Relative (default) and Continuous both map to one step per axis. Sequential, like
        // the other LINKIE2 calls: parallel requests to one camera occasionally drop responses.
        if (command.pan) {
            const dir: KasaPtzDirection = command.pan > 0 ? 'right' : 'left';
            await linkie.ptzMove(dir, kasaPtzSpeed(command.pan));
        }
        if (command.tilt) {
            const dir: KasaPtzDirection = command.tilt > 0 ? 'top' : 'bottom';
            await linkie.ptzMove(dir, kasaPtzSpeed(command.tilt));
        }
    }

    async getVideoStreamOptions(): Promise<ResponseMediaStreamOptions[]> {
        return [
            {
                container: 'rtsp',
                id: 'mixed',
                name: 'Mixed',
                video: {
                    codec: 'h264',
                },
                audio: {
                    codec: 'pcm_mulaw',
                },
                tool: 'scrypted',
                userConfigurable: false,
            },
        ];
    }

    // A camera turned off (Kasa app or the Privacy Mode switch) answers the stream with HTTP
    // 503. The rebroadcast plugin retries every ~5 s and logs each failure with its stack, so
    // confirm the cause once and hand back a short, stack-less error instead.
    private async explainStreamError(e: Error): Promise<Error> {
        if (isConnectionRefused(e)) return this.explainStreamServerDown(e);
        if (!/HTTP 503\b/.test(e.message)) return e;
        const changes = this.privacyChanges;
        if ((await this.linkie().getCameraEnabled()) !== 'off') return e;
        // Turned back on while the probe was in flight; its 'off' is stale.
        if (changes !== this.privacyChanges && !this.lastPrivacySet) return e;
        if (!this.cameraOffLogged) {
            this.cameraOffLogged = true;
            this.console.log('camera is turned off (privacy mode); video is unavailable until it is turned back on');
        }
        this.updatePrivacyState(true);
        return new CameraOffError();
    }

    // :19443 refusing connections while :10443 still answers means the camera's stream server
    // died (see Reboot camera). The rebroadcast plugin retries every ~5 s and logs every failure
    // with a multi-line stack, so: log the state once, hand back a short stack-less error, hold
    // each failure for STREAM_DOWN_RETRY_DELAY_MS so the retries slow down, and optionally reboot
    // the camera once the outage has lasted long enough.
    private async explainStreamServerDown(e: Error): Promise<Error> {
        // No answer from the control plane either: the camera is off the network, not a dead
        // stream server. Leave that error alone.
        if ((await this.linkie().getCameraEnabled()) === undefined) return e;

        const { port, autoReboot } = this.storageSettings.values;
        const now = Date.now();
        if (this.streamDownSince === undefined) {
            this.streamDownSince = now;
            this.console.warn(
                `video stream server is down (connection refused on :${port || KASA_DEFAULT_PORT}) while the camera ` +
                    'still answers controls. ' +
                    (autoReboot
                        ? `It will be rebooted if this lasts ${STREAM_DOWN_REBOOT_AFTER_MS / 60_000} minutes.`
                        : 'Press Reboot camera in Settings, or turn on Auto-reboot when video stops.'),
            );
        }

        if (this.released || this.storageSettings.values.disconnectStream) return e;
        if (
            autoReboot &&
            now - this.streamDownSince >= STREAM_DOWN_REBOOT_AFTER_MS &&
            now - this.lastAutoRebootAt >= AUTO_REBOOT_COOLDOWN_MS
        ) {
            this.lastAutoRebootAt = now;
            this.console.warn(
                `video stream has been down for ${Math.round((now - this.streamDownSince) / 1000)} s; rebooting the camera`,
            );
            this.linkie()
                .reboot()
                .catch(err => this.console.warn('auto-reboot failed:', (err as Error).message));
        }

        await new Promise(r => setTimeout(r, STREAM_DOWN_RETRY_DELAY_MS));
        return new StreamServerDownError();
    }

    wakeCameraOffWaiters(): void {
        for (const wake of [...this.cameraOffWaiters]) wake();
    }

    wakeStreamDisconnectedWaiters(): void {
        for (const wake of [...this.streamDisconnectedWaiters]) wake();
    }

    // Holds a stream attempt while "Disconnect video stream" is enabled, up to deadline
    // (MAX_STREAM_HOLD_MS), slowing the rebroadcast plugin's ~5 s retry loop without touching
    // the camera's stream port. Turning the toggle back off wakes the hold immediately.
    private async waitWhileStreamDisconnected(deadline: number): Promise<boolean> {
        while (!this.released && this.storageSettings.values.disconnectStream && Date.now() < deadline) {
            await new Promise<void>(resolve => {
                const wake = () => {
                    clearTimeout(timer);
                    this.streamDisconnectedWaiters.delete(wake);
                    resolve();
                };
                const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
                this.streamDisconnectedWaiters.add(wake);
            });
        }
        return !this.released && !this.storageSettings.values.disconnectStream;
    }

    // Holds a stream attempt while the camera is turned off, for up to CAMERA_OFF_HOLD_MS,
    // polling the switch. Returns true as soon as the camera is back on (so the caller can
    // connect right away), false if it's still off when the hold runs out. The hold is what
    // slows the rebroadcast plugin's ~5 s retry loop during a long Privacy Mode stretch.
    private async waitForCameraOn(deadline: number): Promise<boolean> {
        while (!this.released && !this.storageSettings.values.disconnectStream && Date.now() < deadline) {
            await new Promise<void>(resolve => {
                const wake = () => {
                    clearTimeout(timer);
                    this.cameraOffWaiters.delete(wake);
                    resolve();
                };
                const timer = setTimeout(wake, Math.min(CAMERA_OFF_POLL_MS, Math.max(0, deadline - Date.now())));
                this.cameraOffWaiters.add(wake);
            });
            // Stop before calling linkie() if the device was released or disconnected while parked;
            // calling linkie() after release() would allocate a new kept-alive agent that is never closed.
            if (this.released || this.storageSettings.values.disconnectStream) return false;
            // The switch check can take up to the LINKIE timeout; never let it run past the
            // deadline, or the hold creeps over the Video Analysis watchdog.
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            const state = await withTimeout(this.linkie().getCameraEnabled(), remaining, undefined);
            if (state === 'on') return true;
        }
        return false;
    }

    async getVideoStream(_options?: RequestMediaStreamOptions): Promise<MediaObject> {
        // Any hold below counts from here, so the connect and switch checks are inside the budget.
        const holdDeadline = Date.now() + CAMERA_OFF_HOLD_MS;
        const privacyChanges = this.privacyChanges;

        if (this.storageSettings.values.disconnectStream) {
            this.setStreamStatus('disconnected');
            if (!(await this.waitWhileStreamDisconnected(holdDeadline))) throw new StreamDisconnectedError();
            // If we woke near the end of the hold budget, a connect that stalls in TLS while the
            // other client is still disconnecting (up to KASA_STREAM_CONNECT_TIMEOUT_MS) could push
            // this getVideoStream past Video Analysis's 30 s watchdog. Yield cleanly so rebroadcast
            // retries with a fresh budget.
            if (holdDeadline - Date.now() < KASA_STREAM_CONNECT_TIMEOUT_MS) {
                throw new StreamDisconnectedError('Kasa camera video stream is reconnecting');
            }
        }
        if (this.released) throw new Error('Kasa camera released');

        const { ip, port, username, password } = this.storageSettings.values;
        if (!ip || !username || !password)
            throw new Error('Kasa camera is not configured. Set IP, username, and password.');

        let kasa: KasaClient | undefined;
        // A camera turned off (Privacy Mode) parks the attempt in waitForCameraOn() rather than
        // failing at once; if it comes back on during the hold, connect again straight away.
        for (let attempt = 0; !kasa; attempt++) {
            if (this.storageSettings.values.disconnectStream) {
                this.setStreamStatus('disconnected');
                throw new StreamDisconnectedError();
            }
            try {
                kasa = await this.withMediaPsk(psk =>
                    KasaClient.connect({
                        ip,
                        port,
                        username,
                        password,
                        psk,
                    }),
                );
            } catch (e) {
                if (this.storageSettings.values.disconnectStream) {
                    this.setStreamStatus('disconnected');
                    throw new StreamDisconnectedError();
                }
                const err = await this.explainStreamError(e as Error);
                if (this.storageSettings.values.disconnectStream) {
                    this.setStreamStatus('disconnected');
                    throw new StreamDisconnectedError();
                }
                if (err instanceof CameraOffError) this.setStreamStatus('off');
                else if (err instanceof StreamServerDownError)
                    this.setStreamStatus(
                        'down',
                        'The camera refuses video connections but still answers controls; its stream server has stopped. Press Reboot camera below.',
                    );
                else {
                    this.setStreamStatus('down', err.message);
                    this.reportIfStaleIp(err);
                }
                if (!(err instanceof CameraOffError) || attempt >= 1 || !(await this.waitForCameraOn(holdDeadline))) {
                    if (this.storageSettings.values.disconnectStream) {
                        this.setStreamStatus('disconnected');
                        throw new StreamDisconnectedError();
                    }
                    throw err;
                }
            }
        }
        if (this.storageSettings.values.disconnectStream || this.released) {
            kasa.destroy();
            if (this.released) throw new Error('Kasa camera released');
            this.setStreamStatus('disconnected');
            throw new StreamDisconnectedError();
        }
        const prevStatus = this.streamStatus;
        this.setStreamStatus('active');
        this.unreachableReported = false;
        if (this.streamDownSince !== undefined) {
            this.console.log(`video stream is back after ${Math.round((Date.now() - this.streamDownSince) / 1000)} s`);
            this.streamDownSince = undefined;
        }
        // Re-probe camera state (including SD card status) after a real outage such as a reboot
        // or power cycle to pull/swap an SD card, ignoring brief sub-15 s network blips.
        if (prevStatus?.state === 'down' && Date.now() - prevStatus.since >= 15_000) {
            this.refreshChildDevices().catch(e =>
                this.console.warn('camera refresh after outage failed:', (e as Error).message),
            );
        }
        if (this.cameraOffLogged) {
            this.cameraOffLogged = false;
            this.console.log('camera is back on, video resumed');
        }
        // A connected stream means the camera is on, even if it was turned back on in the Kasa
        // app before any stream attempt saw it off; unless privacy was turned on mid-connect.
        if (privacyChanges === this.privacyChanges) this.updatePrivacyState(false);

        // Single shared kill switch: any teardown source (kasa close, RTSP client
        // disconnect, pump error) resolves it, and every owned resource registers a
        // cleanup against it. spawnKasaStream owns the actual resource teardown; we just
        // surface the kill switch to settings-change handlers via activeStreamKills.
        const kill = new Deferred<void>();
        this.activeStreamKills.add(kill);
        kill.promise.finally(() => {
            this.activeStreamKills.delete(kill);
            // Destroy kasa here too so closeStreams() during preScanSpsPps aborts immediately
            // instead of waiting for the scan to finish or time out before stream.kill() is wired.
            kasa.destroy();
        });
        kasa.body.on('close', () => kill.resolve());
        kasa.body.on('error', () => kill.resolve());

        // Read cached SPS/PPS from per-device storage. Lets spawnKasaStream skip the
        // ~1-2s preScanSpsPps wait on cold starts (HomeKit's perceived latency dominates
        // here). Cache survives plugin restarts. Stale-cache risk is bounded — in-band
        // SPS/PPS in the live bitstream supersede whatever we put in the SDP.
        const storage = deviceManager.getDeviceStorage(this.nativeId);
        const cachedSpsB64 = storage?.getItem('cachedSps') || undefined;
        const cachedPpsB64 = storage?.getItem('cachedPps') || undefined;
        const cachedSps = cachedSpsB64 ? Buffer.from(cachedSpsB64, 'base64') : undefined;
        const cachedPps = cachedPpsB64 ? Buffer.from(cachedPpsB64, 'base64') : undefined;

        let stream: KasaStreamHandle;
        try {
            stream = await spawnKasaStream({
                kasa,
                console: this.console,
                cachedSps,
                cachedPps,
                onFreshSpsPps: (sps, pps) => {
                    storage?.setItem('cachedSps', sps.toString('base64'));
                    storage?.setItem('cachedPps', pps.toString('base64'));
                },
            });
        } catch (e) {
            kill.resolve();
            kasa.destroy();
            if (this.storageSettings.values.disconnectStream) {
                this.setStreamStatus('disconnected');
                throw new StreamDisconnectedError();
            }
            throw e;
        }
        if (kill.settled || this.released || this.storageSettings.values.disconnectStream) {
            stream.kill();
            if (this.storageSettings.values.disconnectStream) {
                this.setStreamStatus('disconnected');
                throw new StreamDisconnectedError();
            }
            throw new Error('Kasa camera stream closed during startup');
        }
        kill.promise.finally(() => stream.kill());
        stream.exited.then(() => kill.resolve());

        const ffmpegInput: FFmpegInput = {
            url: stream.url,
            mediaStreamOptions: (await this.getVideoStreamOptions())[0],
            inputArguments: ['-rtsp_transport', 'tcp', '-i', stream.url],
        };

        return mediaManager.createFFmpegMediaObject(ffmpegInput);
    }

    async startIntercom(media: MediaObject): Promise<void> {
        // Some Scrypted clients call startIntercom again without an intervening stopIntercom
        // (e.g. switching audio sources). Tear down any prior session first so we don't leak
        // an in-flight ffmpeg process or a half-open POST to the camera.
        await this.stopIntercom();
        const generation = ++this.intercomGeneration;
        if (this.released) return;

        // `port` from storage is the receive-stream port (19443); the talk endpoint is on a
        // separate fixed port (KASA_TALK_PORT = 18443), so we don't read it here.
        const { ip, username, password } = this.storageSettings.values;
        if (!ip || !username || !password) throw new Error('Kasa camera is not configured.');

        // Resolve both inputs before opening the camera talk POST so a failed lookup or an
        // intervening stopIntercom/startIntercom never leaves a half-open session behind.
        const ffmpegInput = await mediaManager.convertMediaObjectToJSON<FFmpegInput>(
            media,
            ScryptedMimeTypes.FFmpegInput,
        );
        const ffmpegPath = await mediaManager.getFFmpegPath();
        if (generation !== this.intercomGeneration || this.released) return;

        const session = await this.withMediaPsk(async psk => {
            const candidate = new KasaTalkSession({
                ip,
                port: KASA_TALK_PORT,
                username,
                password,
                psk,
                console: this.console,
            });
            try {
                await candidate.start();
                return candidate;
            } catch (e) {
                candidate.close();
                throw e;
            }
        });
        if (generation !== this.intercomGeneration || this.released) {
            session.close();
            return;
        }
        this.intercomSession = session;

        // ffmpeg transcodes whatever audio Scrypted hands us (Opus/AAC/PCM/...) into raw
        // 8 kHz mono G.711 µ-law on stdout, which we chunk into 20 ms blocks and write
        // into the talk session as multipart parts.
        // -loglevel error + -nostats: without these, ffmpeg emits a `size= time= bitrate=`
        // progress line every ~0.5 s during the talkback session. On long talks that's a
        // steady stream of stderr → string allocations + log I/O for no diagnostic value.
        //
        // Low-latency knobs (without these, talkback lagged ~10 s — the symptom was hearing
        // your own voice through the camera speaker only after releasing Push-to-Talk):
        //   -fflags +nobuffer  : skip libavformat's input prebuffer (typically 1-2 s on SDP/SRTP).
        //   -fflags +flush_packets, -flush_packets 1
        //                      : flush the AVIO output buffer after every encoded packet
        //                        instead of when the 32 KB buffer fills (~4 s of 8 kHz mulaw).
        //                        The two forms cover both global flags and the output-muxer
        //                        explicit option; cheap belt-and-suspenders.
        //   -flags low_delay   : codec-level low-delay decode/encode flag.
        //   -probesize 32, -analyzeduration 0
        //                      : skip the auto-detect probe phase, which would otherwise
        //                        wait for ~5 s of audio to estimate stream parameters
        //                        before producing the first output sample.
        //   -rtsp_transport tcp, -reorder_queue_size 0   (RTSP-only, conditional)
        //                      : force TCP-interleaved RTP and zero the demuxer's
        //                        out-of-order reordering window. Only emitted when the
        //                        input URL is RTSP; for non-RTSP inputs ffmpeg would just
        //                        warn "Option not found" but the conditional keeps the arg
        //                        list honest about which demuxer each option targets.
        //   -max_delay 0       : zero libavformat's max-delay setting. General — applies
        //                        to several demuxers, including RTSP/RTP — so safe to pass
        //                        unconditionally.
        //   -af aresample=async=0:min_hard_comp=0
        //                      : disable async resampling. ffmpeg auto-inserts aresample
        //                        when input/output sample rates differ (Opus 24 kHz →
        //                        mulaw 8 kHz); async=0 keeps it operating on tiny frames
        //                        without the multi-second resync window async=1 introduces.
        const inputArgs = ffmpegInput.inputArguments || [];
        const isRtspInput = inputArgs.some(a => typeof a === 'string' && a.startsWith('rtsp://'));
        // prettier-ignore
        const args = [
            '-hide_banner',
            '-loglevel', 'error',
            '-nostats',
            '-fflags', '+nobuffer+flush_packets',
            '-flags', 'low_delay',
            '-probesize', '32',
            '-analyzeduration', '0',
            '-max_delay', '0',
            ...(isRtspInput ? ['-rtsp_transport', 'tcp', '-reorder_queue_size', '0'] : []),
            '-thread_queue_size', '1',
            '-use_wallclock_as_timestamps', '1',
            ...inputArgs,
            '-vn', '-sn', '-dn',
            '-af', 'aresample=async=0:min_hard_comp=0',
            '-f', 'mulaw',
            '-ar', '8000',
            '-ac', '1',
            '-flush_packets', '1',
            'pipe:1',
        ];
        let cp: ChildProcess;
        try {
            cp = child_process.spawn(ffmpegPath, args);
        } catch (e) {
            session.close();
            if (this.intercomSession === session) this.intercomSession = undefined;
            throw e;
        }
        this.intercomFfmpeg = cp;

        // Process-level cleanup: if our worker terminates while the intercom is active,
        // ffmpeg + the kasa POST socket would survive. Register a kill so worker exit
        // takes them down. Unregistered when the session closes normally.
        const unregisterCleanup = registerLiveCleanup(() => {
            try {
                cp.kill('SIGKILL');
            } catch {}
            session.close();
        });

        // Queue of incoming chunks plus byte total — avoids repeatedly Buffer.concat'ing the
        // accumulator on every stdout chunk (O(n²) over a long talk session). We only allocate
        // a fresh buffer when we have ≥ TALK_CHUNK_BYTES across the queue and need to emit.
        const queue: Buffer[] = [];
        let queuedBytes = 0;
        const takeChunk = (): Buffer => {
            if (queue.length === 1 && queue[0].length === TALK_CHUNK_BYTES) {
                queuedBytes -= TALK_CHUNK_BYTES;
                return queue.shift()!;
            }
            const out = Buffer.allocUnsafe(TALK_CHUNK_BYTES);
            let written = 0;
            while (written < TALK_CHUNK_BYTES) {
                const head = queue[0];
                const need = TALK_CHUNK_BYTES - written;
                if (head.length <= need) {
                    head.copy(out, written);
                    written += head.length;
                    queue.shift();
                } else {
                    head.copy(out, written, 0, need);
                    queue[0] = head.subarray(need);
                    written = TALK_CHUNK_BYTES;
                }
            }
            queuedBytes -= TALK_CHUNK_BYTES;
            return out;
        };
        cp.stdout!.on('data', (chunk: Buffer) => {
            queue.push(chunk);
            queuedBytes += chunk.length;
            while (queuedBytes >= TALK_CHUNK_BYTES) {
                const ok = session.writeAudio(takeChunk());
                // Backpressure: if the camera's HTTPS upload can't keep up, pause ffmpeg's
                // stdout until the body drains. Without this the PassThrough buffer would
                // grow without bound on a flaky network.
                if (!ok) {
                    cp.stdout!.pause();
                    session.onDrain(() => cp.stdout!.resume());
                    break;
                }
            }
        });
        cp.stderr!.on('data', d => this.console.log('intercom ffmpeg:', d.toString().trim()));
        // Handle spawn failures (e.g. ENOENT) so they tear down the session instead of raising
        // an unhandled 'error' event on the worker thread.
        cp.on('error', e => {
            this.console.warn('intercom ffmpeg error:', e.message);
            session.close();
        });
        cp.on('exit', () => {
            this.console.log('intercom ffmpeg exited');
            session.close();
        });

        // The camera can drop the talk uplink on its own (network blip, request error,
        // or the camera ending the response). Without observing that, ffmpeg would keep
        // running and consuming CPU long after the session is dead.
        session.onClose(() => {
            unregisterCleanup();
            if (this.intercomSession === session) {
                this.intercomSession = undefined;
                this.intercomFfmpeg = undefined;
            }
            try {
                cp.kill();
            } catch {}
        });
    }

    async stopIntercom(): Promise<void> {
        this.intercomGeneration++;
        const session = this.intercomSession;
        const cp = this.intercomFfmpeg;
        this.intercomSession = undefined;
        this.intercomFfmpeg = undefined;
        session?.close();
        try {
            cp?.kill();
        } catch {}
    }

    // Called by KasaPlugin.releaseDevice when this camera is removed (or the plugin is
    // uninstalled). Tears down everything that holds a kasa-side connection or a child
    // process — without this, Scrypted's worker-thread runtime can leave ffmpeg processes
    // and kasa HTTPS sockets running after the plugin is gone, since child_process is
    // owned by the host Node process, not the worker.
    release(): void {
        this.closeStreams();
        this.released = true;
        this.wakeCameraOffWaiters();
        this.wakeStreamDisconnectedWaiters();
        if (this.privacyPoll) clearInterval(this.privacyPoll);
        this.privacyPoll = undefined;
        // Not stopMotionPoll(): the device is going away, so don't publish a final
        // motionDetected write.
        this.haltMotionPoll();
        clearTimeout(this.motionHoldTimer);
        clearTimeout(this.sdFormatPollTimer);
        this.sdFormatPollTimer = undefined;
        this.cachedLinkie?.client.destroy();
        this.cachedLinkie = undefined;
        this.dropSnapshot();
    }

    // Closes every live video stream without touching intercom. Each kill triggers cleanupAll
    // inside spawnKasaStream, which destroys the kasa connection and closes the local RTSP server.
    closeVideoStreams(): void {
        for (const kill of [...this.activeStreamKills]) kill.resolve();
    }

    // Closes every live stream and the intercom.
    closeStreams(): void {
        this.closeVideoStreams();
        // stopIntercom is async only because its signature is — the work it does is
        // synchronous, so fire-and-forget is fine.
        this.stopIntercom().catch(() => {});
    }
}

interface KasaDiscoveryEntry {
    device: KasaDiscoveredDevice;
    // The cached entry expires so a stale IP/MAC mapping doesn't linger across DHCP changes.
    timeout: NodeJS.Timeout;
}

interface KlapDiscoveryEntry {
    report: KlapProbeReport;
    timeout: NodeJS.Timeout;
}

interface TpapCameraDiscoveryEntry {
    camera: TpapDiscoveredCamera;
    timeout: NodeJS.Timeout;
}

// Kasa reports the hardware revision as sysinfo.hw_ver ("1.0", "2.0", ...). It is published
// as DeviceInformation.version, which HomeKit surfaces as Hardware Revision.
function sysinfoHwVer(device: KasaDiscoveredDevice): string | undefined {
    const v = device.sysinfo?.hw_ver;
    return typeof v === 'string' && v.trim() ? v : undefined;
}

interface InventoryEntry {
    name: string;
    model: string;
    hardware: string;
    firmware: string;
    ip: string;
    mac: string;
}

const INVENTORY_GROUPS = ['Cameras', 'Bulbs / Dimmers', 'Plugs', 'Switches'] as const;
type InventoryGroup = (typeof INVENTORY_GROUPS)[number];

class KasaPlugin
    extends ScryptedDeviceBase
    implements DeviceProvider, DeviceCreator, DeviceDiscovery, Readme, Settings
{
    devices = new Map<
        string,
        KasaCamera | KasaPlug | KasaSwitch | KasaDimmer | KasaBulb | KasaKlapPlug | KasaKlapSwitch | KasaKlapDimmer
    >();
    // Scrypted may invoke getDevice(nativeId) synchronously during onDeviceDiscovered(), before
    // the caller can write `kasaClass` to per-device storage. Track in-flight registrations here
    // so instantiateDevice() always picks the right class on first creation.
    private pendingKasaClass = new Map<string, KasaDeviceClass>();
    discoveredDevices = new Map<string, KasaDiscoveryEntry>();
    discoveredKlapDevices = new Map<string, KlapDiscoveryEntry>();
    discoveredTpapCameras = new Map<string, TpapCameraDiscoveryEntry>();
    // Latest UDP/20002 discovery + KLAP probe results, surfaced on the plugin Readme tab.
    private lastKlapReports: KlapProbeReport[] = [];
    // In-flight scan so concurrent scan=true calls share one network round-trip instead of
    // each kicking off its own broadcast + TCP sweep.
    private scanInFlight?: Promise<void>;
    // Suppress redundant re-scans for this long after one completes. Scrypted's discovery
    // UI fires scan=true on every type-filter click; a fresh scan + onDeviceEvent on every
    // click resets the user-applied filter. Returning cached results skips both.
    private static SCAN_COOLDOWN_MS = 5000;
    private lastScanAt = 0;
    private lastReactiveRefreshAt = 0;
    private refreshRunning = false;

    constructor(nativeId?: string) {
        super(nativeId);
        this.systemDevice = {
            deviceCreator: 'Device',
            // Singular noun — Scrypted's UI auto-pluralizes the label, so 'Kasa Devices'
            // would render as "Kasa Devicess".
            deviceDiscovery: 'Kasa Device',
        };
        // Devices adopted before Readme was added need their interface lists topped up so
        // the Readme tab actually shows on the device page. Defer to next tick so the SDK
        // is fully wired before we walk the device manager.
        process.nextTick(() => this.migrateAddReadme().catch(e => this.console.warn('migrateAddReadme failed', e)));
        process.nextTick(() =>
            this.backfillHardwareVersion().catch(e => this.console.warn('backfillHardwareVersion failed', e)),
        );
    }

    // Devices adopted before the hardware version was recorded only get it from a refresh.
    // Run that sweep once per install instead of on every start: devices that never answer
    // discovery (offline, other subnet) would otherwise trigger a sweep on each restart.
    private async backfillHardwareVersion(): Promise<void> {
        if (this.storage.getItem('hardwareVersionBackfilled')) return;
        const needs = deviceManager.getNativeIds().some(nativeId => {
            if (!nativeId || isPluginChildNativeId(nativeId)) return false;
            const state = deviceManager.getDeviceState(nativeId);
            return !!state && !state.info?.version;
        });
        if (needs) await this.refreshAllDevices();
        this.storage.setItem('hardwareVersionBackfilled', 'true');
    }

    // Plugin Settings tab — single button that re-runs UDP discovery and refreshes the
    // model / firmware / IP / MAC reported on every adopted device. Useful after a
    // firmware update, a device rename in the Kasa app, or a DHCP-rotated IP.
    async getSettings(): Promise<Setting[]> {
        return [
            {
                key: 'refresh',
                title: 'Refresh devices',
                description:
                    'Re-run UDP discovery and update model, hardware version, firmware, IP, and MAC for every adopted ' +
                    'Kasa device. Devices not currently reachable on the LAN are skipped.',
                type: 'button',
            },
        ];
    }

    async putSetting(key: string, _value: SettingValue): Promise<void> {
        if (key === 'refresh') await this.refreshAllDevices();
    }

    // Reactive IP refresh triggered when an adopted device hits an unreachable / wrong-host
    // error (typical after a router reboot or DHCP lease rotation). Throttled by a plugin-wide
    // cooldown and shared via refreshAllDevices()'s singleFlight so a simultaneous outage across
    // many devices runs a single UDP sweep. Returns true when a sweep started or is already in
    // flight (so the caller latches until recovery), or false if suppressed by cooldown.
    private requestDeviceRefresh(reason: string): boolean {
        if (this.refreshRunning) return true;
        const now = Date.now();
        if (now - this.lastReactiveRefreshAt < REACTIVE_REFRESH_COOLDOWN_MS) return false;
        this.lastReactiveRefreshAt = now;
        this.console.log(`auto-refresh: ${reason}; running discovery sweep`);
        this.refreshAllDevices().catch(e => this.console.warn('auto-refresh failed', e));
        return true;
    }

    // Re-run UDP discovery and update each adopted device's `info` (model, hardware version,
    // firmware, IP, MAC) from the fresh sysinfo response. Devices that don't respond to the sweep
    // (powered off, on a different subnet) are left alone — we don't want to clobber
    // good cached data with a one-shot network blip. Shared, so two clicks of the Refresh
    // button don't start two overlapping sweeps.
    private refreshAllDevices = singleFlight(async () => {
        this.refreshRunning = true;
        this.lastReactiveRefreshAt = Date.now();
        try {
            await this.refreshAllDevicesInternal();
        } finally {
            this.refreshRunning = false;
        }
    });

    private async refreshAllDevicesInternal(): Promise<void> {
        this.console.log('refresh: running discovery sweep (UDP 9999 + UDP 20002 + TCP 10443 TPAP)');
        const [responses, klapResponses, tpapCameraResponses] = await Promise.all([
            discoverKasa(2500, this.console).catch(e => {
                this.console.error('refresh: UDP 9999 discovery failed', e);
                return [] as KasaDiscoveredDevice[];
            }),
            discoverKlapDevices(2500, this.console).catch(e => {
                this.console.error('refresh: UDP 20002 discovery failed', e);
                return [] as KlapDiscoveredDevice[];
            }),
            discoverTpapCameras(undefined, this.console).catch(e => {
                this.console.error('refresh: TCP 10443 TPAP camera discovery failed', e);
                return [] as TpapDiscoveredCamera[];
            }),
        ]);

        interface RefreshCandidate {
            deviceId: string;
            address: string;
            model?: string;
            mac?: string;
            firmware?: string;
            version?: string;
            smartTransport?: 'KLAP' | 'TPAP';
            klapVersion?: 'v1' | 'v2';
            httpPort?: number;
            isTpapCamera?: boolean;
        }

        // Auto-discovered devices use deviceId as their nativeId, while manually-created ones
        // get a random nativeId — index by both deviceId and normalized MAC. Legacy UDP/9999
        // replies take precedence over UDP/20002 and TCP/10443 when a device answers both (9999
        // carries sw_ver and hw_ver directly), while preserving any UDP/20002 smart transport metadata.
        const byDeviceId = new Map<string, RefreshCandidate>();
        const byMac = new Map<string, RefreshCandidate>();
        const register = (c: RefreshCandidate, overwrite: boolean) => {
            const k = normalizeMac(c.mac);
            const merge = (prev: RefreshCandidate | undefined): RefreshCandidate =>
                prev
                    ? {
                          ...prev,
                          ...c,
                          smartTransport: c.smartTransport ?? prev.smartTransport,
                          klapVersion: c.klapVersion ?? prev.klapVersion,
                          httpPort: c.httpPort ?? prev.httpPort,
                      }
                    : c;
            const prev = byDeviceId.get(c.deviceId) ?? (k ? byMac.get(k) : undefined);
            const merged = merge(prev);
            if (overwrite || !byDeviceId.has(c.deviceId)) byDeviceId.set(c.deviceId, merged);
            if (k && (overwrite || !byMac.has(k))) byMac.set(k, merged);
        };
        for (const r of klapResponses) {
            register(
                {
                    deviceId: r.deviceId,
                    address: r.address,
                    model: r.deviceModel || r.modelName,
                    mac: r.mac,
                    smartTransport: r.isTpap ? 'TPAP' : r.isKlap ? 'KLAP' : undefined,
                    klapVersion: r.isKlap ? (r.encryptScheme?.lv === 1 ? 'v1' : 'v2') : undefined,
                    httpPort: r.encryptScheme?.httpPort,
                },
                false,
            );
        }
        for (const cam of tpapCameraResponses) {
            const macKey = normalizeMac(cam.mac);
            if (!macKey) continue;
            register(
                {
                    deviceId: `tpap-cam-${macKey}`,
                    address: cam.address,
                    mac: cam.mac,
                    isTpapCamera: true,
                },
                false,
            );
        }
        for (const r of responses) {
            register(
                {
                    deviceId: r.deviceId,
                    address: r.address,
                    model: r.model,
                    mac: r.mac,
                    firmware: r.firmware,
                    version: sysinfoHwVer(r),
                },
                true,
            );
        }

        // Prefer the freshly-observed string when it's non-empty, otherwise keep the
        // existing value. Discovery responses occasionally surface empty fields (and
        // sw_ver may be missing entirely), and we don't want a refresh to clobber
        // good cached data with an undefined.
        const preferStr = (fresh: string | undefined, existing: string | undefined): string | undefined =>
            fresh && fresh.trim() ? fresh : existing;

        let updated = 0;
        const missing: string[] = [];
        for (const nativeId of deviceManager.getNativeIds()) {
            if (!nativeId) continue;
            // Child devices (camera spotlight/siren/privacy, KLAP multi-outlet sockets) share
            // their parent's identity and are maintained by their parent.
            if (isPluginChildNativeId(nativeId)) continue;
            const state = deviceManager.getDeviceState(nativeId);
            if (!state) continue;

            // Try deviceId match first (auto-discovered), then MAC match (covers
            // manually-created devices and any deviceId mismatches).
            let fresh = byDeviceId.get(nativeId);
            if (!fresh) {
                const macKey = normalizeMac(state.info?.mac);
                if (macKey) fresh = byMac.get(macKey);
            }
            if (!fresh) {
                const dev = this.devices.get(nativeId);
                if (dev instanceof KasaKlapDevice && dev.isAuthBlocked()) {
                    dev.resetClient();
                    dev.refreshState().catch(() => {});
                } else if (dev instanceof KasaCamera) {
                    // 2.4.x cameras do not answer UDP 9999; refresh their metadata over :10443.
                    dev.refreshChildDevices().catch(() => {});
                }
                missing.push(state.name || nativeId);
                continue;
            }

            const existing = state.info || {};
            const newInfo = {
                ...existing,
                manufacturer: KASA_MANUFACTURER,
                model: preferStr(fresh.model, existing.model),
                mac: preferStr(fresh.mac, existing.mac),
                // IP always takes the freshly-observed value — capturing a DHCP-rotated
                // address is the whole point of the refresh.
                ip: fresh.address,
                firmware: preferStr(fresh.firmware, existing.firmware),
                version: preferStr(fresh.version, existing.version),
            };

            // Metadata only; the interface list stays as it is.
            await republishDevice(nativeId, { info: newInfo });

            // Keep per-device storage in sync — that's what the device classes actually
            // use to connect. Update the in-memory storageSettings too if the device is
            // already instantiated, otherwise it would keep using the stale IP/protocol until
            // restarted.
            const storage = deviceManager.getDeviceStorage(nativeId);
            const prevIp = storage?.getItem('ip');
            storage?.setItem('ip', fresh.address);

            const kasaClass = storage?.getItem('kasaClass') || '';
            const isSmartDevice = kasaClass.startsWith('klap-');
            const prevTransport = storage?.getItem('transport') || 'KLAP';
            const transportChanged = isSmartDevice && !!fresh.smartTransport && fresh.smartTransport !== prevTransport;
            if (transportChanged && fresh.smartTransport) {
                storage?.setItem('transport', fresh.smartTransport);
                if (fresh.smartTransport === 'KLAP' && fresh.klapVersion) {
                    storage?.setItem('klapVersion', fresh.klapVersion);
                }
                this.console.log(
                    `refresh: ${state.name || nativeId} protocol changed ${prevTransport} -> ${fresh.smartTransport}`,
                );
            }
            const prevPort = storage?.getItem('port');
            const updatePort = isSmartDevice && !!fresh.httpPort && (transportChanged || !prevPort);
            if (updatePort && fresh.httpPort) {
                storage?.setItem('port', String(fresh.httpPort));
            }

            const dev = this.devices.get(nativeId);
            if (dev?.storageSettings) {
                dev.storageSettings.values.ip = fresh.address;
                if (prevIp && prevIp !== fresh.address) dev.clearUnreachable();
                if (dev instanceof KasaCamera) {
                    if (prevIp && prevIp !== fresh.address) dev.closeStreams();
                    if (fresh.isTpapCamera) dev.refreshChildDevices().catch(() => {});
                }
                if (dev instanceof KasaKlapDevice) {
                    if (transportChanged && fresh.smartTransport) {
                        dev.storageSettings.values.transport = fresh.smartTransport;
                    }
                    if (updatePort && fresh.httpPort) dev.storageSettings.values.port = fresh.httpPort;
                    if (transportChanged || (prevIp && prevIp !== fresh.address) || dev.isAuthBlocked()) {
                        dev.resetClient();
                    }
                    dev.refreshState().catch(() => {});
                }
            }

            updated++;
        }

        const summary = `refresh: ${updated} updated, ${missing.length} not found on LAN`;
        this.console.log(missing.length ? `${summary} (${missing.join(', ')})` : summary);
    }

    // One-time interface migration for devices adopted before this plugin exposed Readme.
    // Walks every nativeId and re-publishes the device with Readme appended to its
    // providedInterfaces. No-ops once every device already advertises Readme, so it's safe
    // to leave running on every plugin start.
    private async migrateAddReadme(): Promise<void> {
        for (const nativeId of deviceManager.getNativeIds()) {
            if (!nativeId) continue;
            // Child devices only expose OnOff — no Readme to add.
            if (isPluginChildNativeId(nativeId)) continue;
            const state = deviceManager.getDeviceState(nativeId);
            if (!state) continue;
            const provided = state.providedInterfaces || [];
            if (provided.includes(ScryptedInterface.Readme)) continue;
            await republishDevice(nativeId, { interfaces: [...provided, ScryptedInterface.Readme] });
        }
    }

    // Walks every adopted device and groups by Scrypted device type for the Readme
    // inventory. Child devices (spotlight / siren under each camera) are filtered out —
    // they share the parent camera's firmware so listing them separately is just noise.
    //
    // IP comes from per-device storage (the value the plugin actually uses to connect)
    // rather than `state.info.ip` (only set at adoption, doesn't reflect a manual edit
    // in per-device Settings or a DHCP-rotated update). Falls back to info.ip if the
    // storage value is missing — defends against legacy adoption paths that didn't
    // initialize the storage.
    private inventory(): Record<InventoryGroup, InventoryEntry[]> {
        const groups: Record<InventoryGroup, InventoryEntry[]> = {
            Cameras: [],
            'Bulbs / Dimmers': [],
            Plugs: [],
            Switches: [],
        };

        for (const nativeId of deviceManager.getNativeIds()) {
            if (!nativeId) continue;
            if (isPluginChildNativeId(nativeId)) continue;

            const state = deviceManager.getDeviceState(nativeId);
            if (!state) continue;

            const type = state.type as ScryptedDeviceType | undefined;
            const info = (state.info || {}) as {
                model?: string;
                version?: string;
                firmware?: string;
                ip?: string;
                mac?: string;
            };
            const storedIp = deviceManager.getDeviceStorage(nativeId)?.getItem('ip');
            const entry: InventoryEntry = {
                name: state.name || '<unknown>',
                model: info.model || '?',
                hardware: info.version || '?',
                firmware: info.firmware || '?',
                ip: storedIp || info.ip || '?',
                mac: info.mac || '?',
            };

            if (type === ScryptedDeviceType.Camera) groups['Cameras'].push(entry);
            else if (type === ScryptedDeviceType.Light) groups['Bulbs / Dimmers'].push(entry);
            else if (type === ScryptedDeviceType.Outlet) groups['Plugs'].push(entry);
            else if (type === ScryptedDeviceType.Switch) groups['Switches'].push(entry);
        }

        // Sort by name within each group for stable display order across renders.
        for (const entries of Object.values(groups)) entries.sort((a, b) => a.name.localeCompare(b.name));
        return groups;
    }

    // Plugin Readme tab — inventory data formatted as pre-aligned text inside fenced
    // code blocks. We avoid GFM-style pipe tables because Scrypted's markdown renderer
    // is plain CommonMark — it doesn't recognize them and collapses the pipe rows into
    // a single paragraph. A fenced code block renders as monospace preformatted text in
    // any CommonMark renderer and preserves alignment.
    async getReadmeMarkdown(): Promise<string> {
        const groups = this.inventory();
        const lines: string[] = ['# Kasa Plugin', '', 'Adopted devices, grouped by type.', ''];

        const headers = ['Name', 'Model', 'HW', 'IP', 'MAC', 'Firmware'];
        let total = 0;
        for (const groupName of INVENTORY_GROUPS) {
            const entries = groups[groupName];
            if (!entries.length) continue;
            total += entries.length;

            const rows: string[][] = [
                headers,
                ...entries.map(e => [e.name, e.model, e.hardware, e.ip, formatKasaMac(e.mac), e.firmware]),
            ];
            // Compute per-column widths so columns line up cleanly inside the code block.
            const widths = headers.map((_, col) => Math.max(...rows.map(r => r[col].length)));

            lines.push(`## ${groupName} (${entries.length})`, '', '```');
            for (const row of rows) {
                // Two-space gutter between columns is enough to keep them visually distinct
                // without making the block too wide for narrow detail panels.
                lines.push(row.map((cell, col) => cell.padEnd(widths[col])).join('  '));
            }
            lines.push('```', '');
        }

        if (total === 0) lines.push('_No devices adopted yet._');

        if (this.lastKlapReports.length) {
            if (total === 0) lines.push('');
            const klapHeaders = ['Model', 'Name', 'IP', 'MAC', 'Scheme', 'Auth', 'Firmware'];
            const klapRows: string[][] = [
                klapHeaders,
                ...this.lastKlapReports.map(r => {
                    const d = r.device;
                    const authStr = r.alreadyAdopted
                        ? 'adopted'
                        : r.listedUnderLegacy
                          ? 'listed under UDP 9999'
                          : r.transport === 'unknown'
                            ? 'unsupported'
                            : r.seedProbe
                              ? formatKlapSeedSummary(r.seedProbe)
                              : r.infoError
                                ? `err: ${r.infoError}`
                                : 'credentials required';
                    return [
                        d.deviceModel || d.modelName || d.deviceType || '?',
                        r.deviceInfo?.nickname || '-',
                        d.address,
                        formatKasaMac(d.mac),
                        formatKlapScheme(d),
                        authStr,
                        r.deviceInfo?.fwVer || '-',
                    ];
                }),
            ];
            const klapWidths = klapHeaders.map((_, col) => Math.max(...klapRows.map(r => r[col].length)));
            lines.push(
                `## Discovered UDP 20002 devices (${this.lastKlapReports.length})`,
                '',
                'KLAP and TPAP devices found on UDP 20002 during the last discovery scan.',
                '',
                '```',
            );
            for (const row of klapRows) {
                lines.push(row.map((cell, col) => cell.padEnd(klapWidths[col])).join('  '));
            }
            lines.push('```', '');
        }

        return lines.join('\n');
    }

    async getCreateDeviceSettings(): Promise<Setting[]> {
        return [
            {
                key: 'kasaClass',
                title: 'Type',
                choices: ['Camera', 'Plug', 'Switch', 'Dimmer', 'Bulb', 'KLAP Plug', 'KLAP Switch', 'KLAP Dimmer'],
                value: 'Camera',
            },
            {
                key: 'name',
                title: 'Name',
                placeholder: 'Front Door, Living Room, etc.',
            },
            {
                key: 'room',
                title: 'Room',
                placeholder: 'Optional, e.g. Living Room',
                choices: getKnownRooms(),
                combobox: true,
            },
        ];
    }

    async createDevice(settings: DeviceCreatorSettings, nativeId?: ScryptedNativeId): Promise<string> {
        nativeId ||= randomBytes(4).toString('hex');
        const room = settings.room?.toString() || undefined;
        const choice = settings.kasaClass?.toString() || 'Camera';
        // Map the user-friendly choice → internal kasaClass marker. Defaults to camera.
        const kasaClass: KasaDeviceClass =
            (
                {
                    Camera: 'camera',
                    Plug: 'plug',
                    Switch: 'switch',
                    Dimmer: 'dimmer',
                    Bulb: 'bulb',
                    'KLAP Plug': 'klap-plug',
                    'KLAP Switch': 'klap-switch',
                    'KLAP Dimmer': 'klap-dimmer',
                } as Record<string, KasaDeviceClass>
            )[choice] || 'camera';
        const name = settings.name?.toString() || (choice === 'Camera' ? 'Kasa Camera' : `Kasa ${choice}`);

        if (kasaClass === 'camera') {
            await this.registerCamera(nativeId, name, room);
            return nativeId;
        }
        if (kasaClass === 'klap-plug' || kasaClass === 'klap-switch' || kasaClass === 'klap-dimmer') {
            await this.registerKlapDevice(nativeId, name, room, kasaClass);
            return nativeId;
        }
        await this.registerIotDevice(nativeId, name, room, kasaClass);
        return nativeId;
    }

    private async registerWithClass(nativeId: string, kasaClass: KasaDeviceClass, device: Device): Promise<void> {
        this.pendingKasaClass.set(nativeId, kasaClass);
        try {
            await deviceManager.onDeviceDiscovered(device);
            deviceManager.getDeviceStorage(nativeId).setItem('kasaClass', kasaClass);
        } finally {
            this.pendingKasaClass.delete(nativeId);
        }
    }

    // Register a non-camera Kasa device (plug, switch, dimmer, bulb) with the appropriate
    // Scrypted device type + interfaces. IP/port are left empty; the user fills them in
    // through the per-device settings after creation.
    private async registerIotDevice(
        nativeId: string,
        name: string,
        room: string | undefined,
        kasaClass: KasaLegacyIotClass,
    ): Promise<void> {
        const shape = iotDeviceShape(kasaClass);
        await this.registerWithClass(nativeId, shape.kasaClass, {
            nativeId,
            name,
            type: shape.type,
            interfaces: shape.interfaces,
            info: { manufacturer: KASA_MANUFACTURER },
            room: room || undefined,
        });
    }

    private async registerKlapDevice(
        nativeId: string,
        name: string,
        room: string | undefined,
        kasaClass: KasaKlapClass,
    ): Promise<void> {
        const shape = klapDeviceShape(kasaClass);
        await this.registerWithClass(nativeId, shape.kasaClass, {
            nativeId,
            name,
            type: shape.type,
            interfaces: shape.interfaces,
            info: { manufacturer: KASA_MANUFACTURER },
            room: room || undefined,
        });
    }

    private async registerCamera(
        nativeId: string,
        name: string,
        room?: string,
        info?: {
            model?: string;
            mac?: string;
            ip?: string;
            serialNumber?: string;
            firmware?: string;
            version?: string;
        },
    ): Promise<void> {
        await this.registerWithClass(nativeId, 'camera', {
            nativeId,
            name,
            type: ScryptedDeviceType.Camera,
            interfaces: [...CAMERA_INTERFACES],
            info: {
                manufacturer: KASA_MANUFACTURER,
                model: info?.model || undefined,
                mac: info?.mac || undefined,
                ip: info?.ip || undefined,
                serialNumber: info?.serialNumber || undefined,
                firmware: info?.firmware || undefined,
                version: info?.version || undefined,
            },
            // Empty string would clear the room on re-discovery; pass undefined to leave alone.
            room: room || undefined,
        });
    }

    async discoverDevices(scan?: boolean): Promise<DiscoveredDevice[]> {
        // Discovery never runs unless explicitly requested (scan === true). When it does, an
        // in-flight scan is shared across overlapping callers so a single click never produces
        // more than one network round-trip; calls without scan=true just return the cache.
        if (scan) {
            if (this.scanInFlight) {
                await this.scanInFlight;
            } else if (Date.now() - this.lastScanAt < KasaPlugin.SCAN_COOLDOWN_MS) {
                // Recent scan already completed — return cached list without re-scanning
                // or re-firing onDeviceEvent (which would reset UI filters).
            } else {
                this.scanInFlight = this.runScan().finally(() => {
                    this.scanInFlight = undefined;
                    this.lastScanAt = Date.now();
                });
                await this.scanInFlight;
            }
        }

        const defaults = this.getDefaultCredentials();
        const rooms = getKnownRooms();
        const out: DiscoveredDevice[] = [];
        const listedLegacyIds = new Set<string>();
        const listedLegacyMacs = new Set<string>();
        const listedLegacyIps = new Set<string>();
        for (const { device } of this.discoveredDevices.values()) {
            const cls = classifyKasa(device);
            if (!cls) continue;
            listedLegacyIds.add(device.deviceId);
            listedLegacyIps.add(device.address);
            const macKey = normalizeMac(device.mac);
            if (macKey) listedLegacyMacs.add(macKey);
            out.push(this.buildDiscoveredDevice(device, cls, rooms, defaults));
        }
        // Evict any cached KLAP/TPAP entries that now also appear in the legacy UDP/9999 cache
        // (e.g. a KS230 that answered only UDP/20002 in an earlier scan) so Discover never lists
        // duplicates and adoptDevice() routes to the legacy entry cleanly.
        for (const [deviceId, entry] of [...this.discoveredKlapDevices.entries()]) {
            const macKey = normalizeMac(entry.report.device.mac);
            if (listedLegacyIds.has(deviceId) || (macKey && listedLegacyMacs.has(macKey))) {
                clearTimeout(entry.timeout);
                this.discoveredKlapDevices.delete(deviceId);
                continue;
            }
            out.push(this.buildDiscoveredKlapDevice(entry.report, rooms, defaults));
        }
        for (const [nativeId, entry] of [...this.discoveredTpapCameras.entries()]) {
            const macKey = normalizeMac(entry.camera.mac);
            if (listedLegacyIps.has(entry.camera.address) || (macKey && listedLegacyMacs.has(macKey))) {
                clearTimeout(entry.timeout);
                this.discoveredTpapCameras.delete(nativeId);
                continue;
            }
            out.push(this.buildDiscoveredTpapCamera(nativeId, entry.camera, rooms, defaults));
        }
        return out;
    }

    private buildDiscoveredTpapCamera(
        nativeId: string,
        camera: TpapDiscoveredCamera,
        rooms: string[],
        defaults: { username: string; password: string },
    ): DiscoveredDevice {
        const fallbackName = `Kasa Camera (${camera.address})`;
        return {
            nativeId,
            name: fallbackName,
            description: `Kasa Camera @ ${camera.address} (TPAP / firmware 2.4.x)`,
            type: ScryptedDeviceType.Camera,
            interfaces: [...CAMERA_INTERFACES],
            info: {
                manufacturer: KASA_MANUFACTURER,
                mac: camera.mac || undefined,
                ip: camera.address,
            },
            settings: [
                { key: 'name', title: 'Name', value: fallbackName },
                {
                    key: 'room',
                    title: 'Room',
                    placeholder: 'Optional, e.g. Living Room',
                    choices: rooms,
                    combobox: true,
                },
                {
                    key: 'username',
                    title: 'Username (Kasa Email)',
                    placeholder: 'user@example.com',
                    value: defaults.username,
                },
                { key: 'password', title: 'Password (Kasa Account)', type: 'password', value: defaults.password },
            ],
        };
    }

    private buildDiscoveredDevice(
        device: KasaDiscoveredDevice,
        cls: 'camera' | KasaLegacyIotClass,
        rooms: string[],
        defaults: { username: string; password: string },
    ): DiscoveredDevice {
        const info = {
            manufacturer: KASA_MANUFACTURER,
            model: device.model,
            mac: device.mac,
            ip: device.address,
        };
        const fallbackName = device.alias || device.model || 'Kasa Device';

        // Common settings on every adoption form. Cameras add username/password below.
        const baseSettings: Setting[] = [
            { key: 'name', title: 'Name', value: fallbackName },
            { key: 'room', title: 'Room', placeholder: 'Optional, e.g. Living Room', choices: rooms, combobox: true },
        ];

        if (cls === 'camera') {
            return {
                nativeId: device.deviceId,
                name: fallbackName,
                description: `${device.model || 'Kasa Camera'} @ ${device.address}`,
                type: ScryptedDeviceType.Camera,
                interfaces: [...CAMERA_INTERFACES],
                info,
                // Cameras need the cloud account credentials too — auth on the stream/talk
                // endpoints. Plugs/bulbs are local-only with no auth.
                settings: [
                    ...baseSettings,
                    {
                        key: 'username',
                        title: 'Username (Kasa Email)',
                        placeholder: 'user@example.com',
                        value: defaults.username,
                    },
                    { key: 'password', title: 'Password (Kasa Account)', type: 'password', value: defaults.password },
                ],
            };
        }

        // Plug, switch, dimmer, bulb — all share the same simpler adoption form.
        const { type, interfaces } = iotDeviceShape(cls, device);
        return {
            nativeId: device.deviceId,
            name: fallbackName,
            description: `${device.model || 'Kasa Device'} @ ${device.address}`,
            type,
            interfaces,
            info,
            settings: baseSettings,
        };
    }

    private buildDiscoveredKlapDevice(
        report: KlapProbeReport,
        rooms: string[],
        defaults: { username: string; password: string },
    ): DiscoveredDevice {
        const d = report.device;
        const cls = classifyKlap(report);
        const { type, interfaces } = klapDeviceShape(cls);
        const isTpap = report.transport === 'tpap';
        const model = d.deviceModel || d.modelName || report.deviceInfo?.model || 'Kasa Smart Device';
        const fallbackName = report.deviceInfo?.nickname || model;
        const matched = report.seedProbe?.matchedAuth;

        const tags: string[] = [isTpap ? 'TPAP' : 'KLAP'];
        if (report.children?.length) tags.push(`${report.children.length} outlets`);
        if (matched?.isFactoryDefault) tags.push(isTpap ? 'default MAC auth' : 'default creds');
        else if (matched) tags.push(matched.label);
        else tags.push('credentials required');

        const tpapMacDefault = isTpap && !!matched?.isFactoryDefault;
        const username = tpapMacDefault
            ? ''
            : matched
              ? matched.username
              : isTpap
                ? defaults.username
                : defaults.username || KLAP_DEFAULT_USERNAME;
        const password = tpapMacDefault ? '' : matched ? matched.password : defaults.password;

        return {
            nativeId: d.deviceId,
            name: fallbackName,
            description: `${model} @ ${d.address} (${tags.join(', ')})`,
            type,
            interfaces,
            info: {
                manufacturer: KASA_MANUFACTURER,
                model,
                mac: d.mac,
                ip: d.address,
                firmware: report.deviceInfo?.fwVer,
                version: report.deviceInfo?.hwVer,
            },
            settings: [
                { key: 'name', title: 'Name', value: fallbackName },
                {
                    key: 'room',
                    title: 'Room',
                    placeholder: 'Optional, e.g. Living Room',
                    choices: rooms,
                    combobox: true,
                },
                {
                    key: 'username',
                    title: 'Username (Kasa Email)',
                    placeholder: tpapMacDefault ? 'Not required (MAC-derived default auth)' : KLAP_DEFAULT_USERNAME,
                    value: username,
                },
                {
                    key: 'password',
                    title: 'Password',
                    type: 'password',
                    placeholder: tpapMacDefault ? 'Not required (MAC-derived default auth)' : undefined,
                    value: password,
                },
            ],
        };
    }

    // Single-pass discovery: run legacy UDP/9999, Matter-era UDP/20002 (KLAP/TPAP), and
    // 2.4.x camera TCP/10443 TPAP sweeps in parallel (~2.5 s total), then probe KLAP responders.
    private async runScan(): Promise<void> {
        try {
            const existingNativeIds = new Set(deviceManager.getNativeIds());
            const existingMacs = new Set<string>();
            // Only fall back to IP matching for adopted devices that don't have a MAC recorded
            // yet (e.g. a freshly manually-added device before its first poll), so DHCP IP reuse
            // can never hide a new device behind an older adopted device whose MAC is known.
            const existingIpsWithoutMac = new Set<string>();
            const existingCameraIps = new Set<string>();
            for (const nativeId of existingNativeIds) {
                if (!nativeId || isPluginChildNativeId(nativeId)) continue;
                const state = deviceManager.getDeviceState(nativeId);
                const storage = deviceManager.getDeviceStorage(nativeId);
                const kasaClass = storage?.getItem('kasaClass') || '';
                const ip = (storage?.getItem('ip') || state?.info?.ip || '').trim();
                if (kasaClass === 'camera' || state?.type === ScryptedDeviceType.Camera) {
                    if (ip) existingCameraIps.add(ip);
                }
                const macKey = normalizeMac(state?.info?.mac);
                if (macKey) {
                    existingMacs.add(macKey);
                } else if (kasaClass.startsWith('klap-')) {
                    if (ip) existingIpsWithoutMac.add(ip);
                }
            }

            const [udpResults, klapResults, tpapCameraResults] = await Promise.all([
                discoverKasa(2500, this.console).catch(e => {
                    this.console.error('kasa udp discovery failed', e);
                    return [] as KasaDiscoveredDevice[];
                }),
                discoverKlapDevices(2500, this.console).catch(e => {
                    this.console.error('kasa klap discovery failed', e);
                    return [] as KlapDiscoveredDevice[];
                }),
                discoverTpapCameras(existingCameraIps, this.console).catch(e => {
                    this.console.error('kasa tpap camera discovery failed', e);
                    return [] as TpapDiscoveredCamera[];
                }),
            ]);

            const skipped: string[] = [];
            const classCounts: Record<string, number> = {};
            let alreadyAdopted = 0;

            const legacyMacs = new Set<string>();
            const legacyIps = new Set<string>();
            for (const d of udpResults) {
                legacyIps.add(d.address);
                const macKey = normalizeMac(d.mac);
                if (macKey) legacyMacs.add(macKey);
                if (existingNativeIds.has(d.deviceId) || (macKey && existingMacs.has(macKey))) {
                    alreadyAdopted++;
                    continue;
                }
                const cls = classifyKasa(d);
                if (!cls) {
                    skipped.push(`${d.alias || d.model || d.deviceId} (${d.type})`);
                    continue;
                }
                classCounts[cls] = (classCounts[cls] || 0) + 1;
                this.upsertDiscovered(d.deviceId, d);
            }

            let tpapCamNew = 0;
            for (const cam of tpapCameraResults) {
                if (legacyIps.has(cam.address) || existingCameraIps.has(cam.address)) continue;
                const macKey = normalizeMac(cam.mac);
                const nativeId = macKey ? `tpap-cam-${macKey}` : `tpap-cam-${cam.address.replace(/\./g, '-')}`;
                if (existingNativeIds.has(nativeId) || (macKey && existingMacs.has(macKey))) {
                    alreadyAdopted++;
                    continue;
                }
                tpapCamNew++;
                this.upsertDiscoveredTpapCamera(nativeId, cam);
            }

            const summaryParts = Object.entries(classCounts).map(([k, v]) => `${v} new ${k}(s)`);
            if (tpapCamNew) summaryParts.push(`${tpapCamNew} new 2.4.x TPAP camera(s)`);
            if (alreadyAdopted) summaryParts.push(`${alreadyAdopted} already adopted`);
            const summary = summaryParts.join(', ') || '0 supported devices';
            this.console.log(
                `kasa discovery: ${udpResults.length} responder(s), ${summary}` +
                    (skipped.length ? `, unsupported: ${skipped.join(', ')}` : ''),
            );

            await this.probeDiscoveredKlap(
                klapResults,
                existingNativeIds,
                existingMacs,
                existingIpsWithoutMac,
                legacyMacs,
            );
            void this.onDeviceEvent(ScryptedInterface.DeviceDiscovery, undefined);
        } catch (e) {
            this.console.error('kasa discovery failed', e);
        }
    }

    private async probeDiscoveredKlap(
        klapResults: KlapDiscoveredDevice[],
        existingNativeIds: Set<ScryptedNativeId>,
        existingMacs: Set<string>,
        existingIpsWithoutMac: Set<string>,
        legacyMacs: Set<string>,
    ): Promise<void> {
        if (!klapResults.length) {
            this.lastKlapReports = [];
            this.console.log('kasa klap discovery: 0 responder(s) on UDP 20002');
            return;
        }

        const extraCandidates: KlapCredentialCandidate[] = [];
        const defaults = this.getDefaultCredentials();
        if (defaults.username && defaults.password) {
            extraCandidates.push({
                label: 'saved Kasa account',
                username: defaults.username,
                password: defaults.password,
            });
            const lowerUser = defaults.username.toLowerCase();
            if (lowerUser !== defaults.username) {
                extraCandidates.push({
                    label: 'saved Kasa account (lowercase)',
                    username: lowerUser,
                    password: defaults.password,
                });
            }
        }

        // Filter out already-adopted, unsupported, and dual-protocol legacy responders BEFORE
        // probing so clicking Discover never re-authenticates adopted devices (which could
        // displace their active session or consume TPAP's 15-attempt lockout counter).
        const toProbe: KlapDiscoveredDevice[] = [];
        const skippedReports: KlapProbeReport[] = [];
        let alreadyAdopted = 0;
        let unsupported = 0;
        for (const d of klapResults) {
            if (!d.isKlap && !d.isTpap) {
                unsupported++;
                skippedReports.push({ device: d, transport: 'unknown' });
                continue;
            }
            const macKey = normalizeMac(d.mac);
            if (
                existingNativeIds.has(d.deviceId) ||
                (macKey && existingMacs.has(macKey)) ||
                existingIpsWithoutMac.has(d.address)
            ) {
                alreadyAdopted++;
                skippedReports.push({
                    device: d,
                    transport: d.isTpap ? 'tpap' : 'klap',
                    alreadyAdopted: true,
                });
                continue;
            }
            // If a dual-protocol device also answered legacy UDP/9999 in this scan, keep only
            // the legacy entry in Discover Devices while still noting it in the UDP 20002 table.
            if (macKey && legacyMacs.has(macKey)) {
                skippedReports.push({
                    device: d,
                    transport: d.isTpap ? 'tpap' : 'klap',
                    listedUnderLegacy: true,
                });
                continue;
            }
            toProbe.push(d);
        }

        const probedReports = await probeKlapDevices(toProbe, extraCandidates);
        const reports = [...probedReports, ...skippedReports];
        reports.sort((a, b) => a.device.address.localeCompare(b.device.address, undefined, { numeric: true }));
        this.lastKlapReports = reports;

        let klapNew = 0;
        let tpapNew = 0;
        for (const report of probedReports) {
            const d = report.device;
            this.upsertDiscoveredKlap(d.deviceId, report);
            if (d.isTpap) tpapNew++;
            else klapNew++;
        }

        const defaultAcceptedCount = probedReports.filter(r => r.seedProbe?.defaultCredsAccepted).length;
        this.console.log(
            `kasa udp/20002 discovery: ${klapResults.length} responder(s), ` +
                `${klapNew} new KLAP, ${tpapNew} new TPAP, ${alreadyAdopted} already adopted` +
                (unsupported ? `, ${unsupported} unsupported` : '') +
                `, ${defaultAcceptedCount} using default auth`,
        );
        for (const report of reports) {
            this.console.log(formatKlapProbeLog(report));
        }
    }

    // In typical home setups, every Kasa camera shares the same TP-Link account, so reuse
    // the credentials from any already-configured device as defaults. Skip factory default
    // KLAP credentials (test@tp-link.net) so adopting an unbound KLAP switch never prefills
    // a newly discovered camera with factory test creds.
    private getDefaultCredentials(): { username: string; password: string } {
        for (const nativeId of deviceManager.getNativeIds()) {
            if (!nativeId || isPluginChildNativeId(nativeId)) continue;
            const storage = deviceManager.getDeviceStorage(nativeId);
            const username = storage?.getItem('username');
            const password = storage?.getItem('password');
            if (username && password && username.toLowerCase() !== KLAP_DEFAULT_USERNAME) {
                return { username, password };
            }
        }
        return { username: '', password: '' };
    }

    private upsertDiscovered(deviceId: string, device: KasaDiscoveredDevice) {
        const existing = this.discoveredDevices.get(deviceId);
        if (existing) clearTimeout(existing.timeout);
        // Use unref() so the cache-expiry timer doesn't keep the plugin process awake; the
        // entries are best-effort and can be flushed whenever the process idles down.
        const timeout = setTimeout(() => this.discoveredDevices.delete(deviceId), 5 * 60 * 1000);
        timeout.unref?.();
        this.discoveredDevices.set(deviceId, { device, timeout });
    }

    private upsertDiscoveredKlap(deviceId: string, report: KlapProbeReport) {
        const existing = this.discoveredKlapDevices.get(deviceId);
        if (existing) clearTimeout(existing.timeout);
        const timeout = setTimeout(() => this.discoveredKlapDevices.delete(deviceId), 5 * 60 * 1000);
        timeout.unref?.();
        this.discoveredKlapDevices.set(deviceId, { report, timeout });
    }

    private upsertDiscoveredTpapCamera(nativeId: string, camera: TpapDiscoveredCamera) {
        const existing = this.discoveredTpapCameras.get(nativeId);
        if (existing) clearTimeout(existing.timeout);
        const timeout = setTimeout(() => this.discoveredTpapCameras.delete(nativeId), 5 * 60 * 1000);
        timeout.unref?.();
        this.discoveredTpapCameras.set(nativeId, { camera, timeout });
    }

    async adoptDevice(adopt: AdoptDevice): Promise<string> {
        // ScryptedNativeId is `string | undefined`; the AdoptDevice flow always passes
        // a real id (it came from a DiscoveredDevice we ourselves emitted), but TS6
        // tightened the inference and won't narrow it for us.
        const nativeId = adopt.nativeId;
        if (!nativeId) throw new Error('adoptDevice called without a nativeId');

        const klapEntry = this.discoveredKlapDevices.get(nativeId);
        if (klapEntry) {
            const id = await this.adoptKlapDevice(adopt, nativeId, klapEntry.report);
            clearTimeout(klapEntry.timeout);
            this.discoveredKlapDevices.delete(nativeId);
            void this.onDeviceEvent(ScryptedInterface.DeviceDiscovery, undefined);
            return id;
        }

        const tpapCamEntry = this.discoveredTpapCameras.get(nativeId);
        if (tpapCamEntry) {
            const id = await this.adoptTpapCamera(adopt, nativeId, tpapCamEntry.camera);
            clearTimeout(tpapCamEntry.timeout);
            this.discoveredTpapCameras.delete(nativeId);
            void this.onDeviceEvent(ScryptedInterface.DeviceDiscovery, undefined);
            return id;
        }

        const entry = this.discoveredDevices.get(nativeId);
        if (!entry) throw new Error('kasa device not found in discovered set; rescan and try again');

        const { device } = entry;
        const cls = classifyKasa(device);
        if (!cls) throw new Error(`kasa device type ${device.type} is not supported for adoption`);

        const name = adopt.settings.name?.toString() || device.alias || device.model || 'Kasa Device';
        const room = adopt.settings.room?.toString() || undefined;

        let id: string;
        if (cls === 'camera') id = await this.adoptCamera(adopt, nativeId, device, name, room);
        else id = await this.adoptIotDevice(adopt, nativeId, device, cls, name, room);

        clearTimeout(entry.timeout);
        this.discoveredDevices.delete(nativeId);
        void this.onDeviceEvent(ScryptedInterface.DeviceDiscovery, undefined);
        return id;
    }

    private async adoptKlapDevice(adopt: AdoptDevice, nativeId: string, report: KlapProbeReport): Promise<string> {
        const d = report.device;
        const cls = classifyKlap(report);
        const shape = klapDeviceShape(cls);
        const model = d.deviceModel || d.modelName || report.deviceInfo?.model || undefined;
        const name = adopt.settings.name?.toString() || report.deviceInfo?.nickname || model || 'Kasa KLAP Device';
        const room = adopt.settings.room?.toString() || undefined;

        await this.registerWithClass(nativeId, shape.kasaClass, {
            nativeId,
            name,
            type: shape.type,
            interfaces: shape.interfaces,
            room,
            info: {
                manufacturer: KASA_MANUFACTURER,
                model,
                mac: d.mac || undefined,
                ip: d.address,
                serialNumber: d.deviceId,
                firmware: report.deviceInfo?.fwVer || undefined,
                version: report.deviceInfo?.hwVer || undefined,
            },
        });

        const dev = (await this.getDevice(nativeId)) as KasaKlapPlug | KasaKlapSwitch | KasaKlapDimmer;
        const isTpap = report.transport === 'tpap';
        dev.storageSettings.values.ip = d.address;
        dev.storageSettings.values.port = d.encryptScheme?.httpPort || KLAP_DEFAULT_HTTP_PORT;
        dev.storageSettings.values.transport = isTpap ? 'TPAP' : 'KLAP';
        const matched = report.seedProbe?.matchedAuth;
        if (!isTpap) {
            const klapVersion =
                matched?.version === 'v1' || matched?.version === 'v2'
                    ? matched.version
                    : d.encryptScheme?.lv === 1
                      ? 'v1'
                      : 'v2';
            dev.storage.setItem('klapVersion', klapVersion);
            if (
                matched &&
                !matched.username &&
                !matched.password &&
                !adopt.settings.username &&
                !adopt.settings.password
            ) {
                dev.storage.setItem('klapEmptyAuth', '1');
            } else {
                dev.storage.removeItem('klapEmptyAuth');
            }
        } else {
            dev.storage.removeItem('klapEmptyAuth');
        }
        const username =
            adopt.settings.username?.toString() ?? matched?.username ?? (isTpap ? '' : KLAP_DEFAULT_USERNAME);
        const password = adopt.settings.password?.toString() ?? matched?.password ?? '';
        dev.storageSettings.values.username = username;
        dev.storageSettings.values.password = password;

        await dev.refreshState().catch(e => this.console.warn('post-adopt smart refreshState failed', e));
        return dev.id;
    }

    private async adoptCamera(
        adopt: AdoptDevice,
        nativeId: string,
        device: KasaDiscoveredDevice,
        name: string,
        room?: string,
    ): Promise<string> {
        // deviceId is the Kasa-issued 40-char hex per-unit identifier — treat it as the
        // serial number, which is what HomeKit and the UI expect under that label.
        await this.registerCamera(nativeId, name, room, {
            model: device.model,
            mac: device.mac,
            ip: device.address,
            serialNumber: device.deviceId,
            firmware: device.firmware,
            version: sysinfoHwVer(device),
        });
        const camera = (await this.getDevice(nativeId)) as KasaCamera;

        camera.storageSettings.values.ip = device.address;
        camera.storageSettings.values.port = KASA_DEFAULT_PORT;
        if (adopt.settings.username) camera.storageSettings.values.username = adopt.settings.username.toString();
        if (adopt.settings.password) camera.storageSettings.values.password = adopt.settings.password.toString();

        // Now that credentials are set, probe for child devices (spotlight, siren, etc.).
        camera.refreshChildDevices().catch(e => this.console.warn('post-adopt refreshChildDevices failed', e));

        return camera.id;
    }

    private async adoptTpapCamera(adopt: AdoptDevice, nativeId: string, cam: TpapDiscoveredCamera): Promise<string> {
        const name = adopt.settings.name?.toString() || `Kasa Camera (${cam.address})`;
        const room = adopt.settings.room?.toString() || undefined;
        await this.registerCamera(nativeId, name, room, {
            mac: cam.mac || undefined,
            ip: cam.address,
        });
        const camera = (await this.getDevice(nativeId)) as KasaCamera;
        camera.storageSettings.values.ip = cam.address;
        camera.storageSettings.values.port = KASA_DEFAULT_PORT;
        if (adopt.settings.username) camera.storageSettings.values.username = adopt.settings.username.toString();
        if (adopt.settings.password) camera.storageSettings.values.password = adopt.settings.password.toString();

        // Probe child devices and backfill model/firmware/MAC/serial via system.get_sysinfo over TPAP.
        camera.refreshChildDevices().catch(e => this.console.warn('post-adopt refreshChildDevices failed', e));

        return camera.id;
    }

    private async adoptIotDevice(
        adopt: AdoptDevice,
        nativeId: string,
        device: KasaDiscoveredDevice,
        cls: KasaLegacyIotClass,
        name: string,
        room?: string,
    ): Promise<string> {
        const shape = iotDeviceShape(cls, device);
        await this.registerWithClass(nativeId, shape.kasaClass, {
            nativeId,
            name,
            type: shape.type,
            interfaces: shape.interfaces,
            room: room || undefined,
            info: {
                manufacturer: KASA_MANUFACTURER,
                model: device.model,
                mac: device.mac,
                ip: device.address,
                serialNumber: device.deviceId,
                firmware: device.firmware,
                version: sysinfoHwVer(device),
            },
        });

        const dev = await this.getDevice(nativeId);
        dev.storageSettings.values.ip = device.address;
        dev.storageSettings.values.port = KASA_IOT_PORT;
        if (dev instanceof KasaBulb) {
            const caps = bulbCapabilities(device);
            dev.storageSettings.values.isColor = caps.isColor;
            dev.storageSettings.values.isVariableColorTemp = caps.isVariableColorTemp;
        }
        await dev.refreshState?.().catch(() => {});

        return dev.id;
    }

    // Routes a nativeId to the right device class. Adoption persists a `kasaClass` storage
    // marker (camera/plug/switch/bulb) which is the source of truth here — the Scrypted
    // device type alone is ambiguous (e.g. both true bulbs and dimmer plugs are `Light`).
    async getDevice(nativeId: ScryptedNativeId): Promise<any> {
        // The DeviceProvider contract types nativeId as nullable; the plugin device itself
        // (no nativeId) routes here too and we have nothing to instantiate for it.
        if (!nativeId) return undefined;
        let dev = this.devices.get(nativeId);
        if (!dev) {
            dev = this.instantiateDevice(nativeId);
            if (!dev) return undefined;
            this.devices.set(nativeId, dev);
        }
        return dev;
    }

    private instantiateDevice(
        nativeId: string,
    ):
        | KasaCamera
        | KasaPlug
        | KasaSwitch
        | KasaDimmer
        | KasaBulb
        | KasaKlapPlug
        | KasaKlapSwitch
        | KasaKlapDimmer
        | undefined {
        const onUnreachable: UnreachableCallback = reason => this.requestDeviceRefresh(reason);
        const storage = deviceManager.getDeviceStorage(nativeId);
        const kasaClass = this.pendingKasaClass.get(nativeId) ?? storage?.getItem('kasaClass');
        switch (kasaClass) {
            case 'camera':
                return new KasaCamera(nativeId, onUnreachable);
            case 'bulb':
                return new KasaBulb(nativeId, onUnreachable);
            case 'dimmer':
                return new KasaDimmer(nativeId, onUnreachable);
            case 'switch':
                return new KasaSwitch(nativeId, onUnreachable);
            case 'plug':
                return new KasaPlug(nativeId, onUnreachable);
            case 'klap-plug':
                return new KasaKlapPlug(nativeId, onUnreachable);
            case 'klap-switch':
                return new KasaKlapSwitch(nativeId, onUnreachable);
            case 'klap-dimmer':
                return new KasaKlapDimmer(nativeId, onUnreachable);
        }
        // Legacy fallback for devices adopted before kasaClass added 'dimmer'. Older
        // adoptions stored a `dimmer=true` flag on the device's KasaPlug/KasaSwitch
        // storage when the underlying device was a dimmer; promote those to KasaDimmer.
        if (storage?.getItem('dimmer') === 'true') return new KasaDimmer(nativeId, onUnreachable);
        const state = deviceManager.getDeviceState(nativeId);
        switch (state?.type) {
            case ScryptedDeviceType.Camera:
                return new KasaCamera(nativeId, onUnreachable);
            case ScryptedDeviceType.Switch:
                return new KasaSwitch(nativeId, onUnreachable);
            case ScryptedDeviceType.Light:
                return new KasaDimmer(nativeId, onUnreachable);
            case ScryptedDeviceType.Outlet:
                return new KasaPlug(nativeId, onUnreachable);
        }
        return undefined;
    }

    async releaseDevice(_id: string, nativeId: string): Promise<void> {
        // Every device class holds timers or connections that release() has to clear.
        this.devices.get(nativeId)?.release();
        this.devices.delete(nativeId);
    }
}

export default KasaPlugin;
