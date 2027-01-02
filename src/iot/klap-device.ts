import sdk, {
    Brightness,
    DeviceProvider,
    OnOff,
    Readme,
    ScryptedDeviceBase,
    ScryptedDeviceType,
    ScryptedInterface,
    Setting,
    Settings,
    SettingValue,
} from '@scrypted/sdk';
import { StorageSettings } from '@scrypted/sdk/storage-settings';
import { isStaleIpError, UnreachableCallback } from '../shared/discovery';
import {
    KLAP_DEFAULT_HTTP_PORT,
    KLAP_DEFAULT_PASSWORD,
    KLAP_DEFAULT_USERNAME,
    KlapAuthError,
    KlapChildDeviceInfo,
    KlapClient,
    KlapCredentialCandidate,
    KlapDeviceInfo,
    probeKlapHandshake1,
    SmartDeviceClient,
} from '../shared/klap';
import { formatKasaMac, renderKv } from '../shared/readme';
import { singleFlight } from '../shared/single-flight';
import { TpapClient } from '../shared/tpap';

const { deviceManager } = sdk;

const STATE_POLL_INTERVAL_MS = 30000;
const FAILOVER_COOLDOWN_MS = 5 * 60_000;
const TPAP_AUTH_BACKOFF_INITIAL_MS = 10 * 60_000;
const TPAP_AUTH_BACKOFF_MAX_MS = 6 * 60 * 60_000;
const OUTLET_CHILD_SUFFIX_RE = /-outlet-\d+$/;

// Child outlets of a multi-outlet KLAP plug (e.g. EP40M) share the parent's KLAP session
// and network settings. Plugin-level walks of getNativeIds() must skip them so they aren't
// double-counted or re-published independently.
export function isKlapChildNativeId(nativeId: string): boolean {
    return OUTLET_CHILD_SUFFIX_RE.test(nativeId);
}

// Shared base for Matter-era Kasa devices that speak the SMART JSON protocol over HTTP/80
// using either KLAP v2 (AES-128-CBC) or TPAP (SPAKE2+ / AES-128-CCM): KS205 switches, KS225
// dimmers, EP40M outdoor plugs.
export abstract class KasaKlapDevice extends ScryptedDeviceBase implements OnOff, Settings, Readme {
    storageSettings = new StorageSettings(this, {
        ip: {
            title: 'IP Address',
            placeholder: '192.168.1.100',
        },
        port: {
            title: 'Port',
            type: 'number',
            defaultValue: KLAP_DEFAULT_HTTP_PORT,
        },
        transport: {
            title: 'Protocol',
            choices: ['KLAP', 'TPAP'],
            defaultValue: 'KLAP',
            description: 'KLAP v2 (older firmware) or TPAP SPAKE2+ (newer firmware such as 1.4.0+).',
        },
        username: {
            title: 'Username (Kasa Email)',
            placeholder: KLAP_DEFAULT_USERNAME,
            description:
                `Leave blank for factory-unbound devices (uses "${KLAP_DEFAULT_USERNAME}" on KLAP or MAC-derived auth ` +
                'on TPAP), or enter your Kasa account email if bound to TP-Link cloud.',
        },
        password: {
            title: 'Password',
            type: 'password',
            description:
                `Leave blank for factory-unbound devices (uses "${KLAP_DEFAULT_PASSWORD}" on KLAP or MAC-derived auth ` +
                'on TPAP), or enter your Kasa account password if bound to TP-Link cloud.',
        },
    });

    private pollTimer?: NodeJS.Timeout;
    private pollStartTimer?: NodeJS.Timeout;
    private refreshInFlight?: Promise<void>;
    private cachedClient?: { client: SmartDeviceClient; key: string };
    private ledEnabled?: boolean;
    private ledSupported?: boolean;
    private lastFailoverAt = 0;
    private tpapAuthFailures = 0;
    private tpapAuthBlockedUntil = 0;
    private unreachableReported = false;
    protected released = false;

    constructor(
        nativeId: string,
        private readonly onUnreachable?: UnreachableCallback,
    ) {
        super(nativeId);
        process.nextTick(() => {
            if (this.released) return;
            this.refreshState().catch(e => this.console.warn('smart refresh state failed', e));
        });
        const jitter = Math.floor(Math.random() * STATE_POLL_INTERVAL_MS);
        this.pollStartTimer = setTimeout(() => {
            this.pollStartTimer = undefined;
            if (this.released) return;
            this.pollTimer = setInterval(() => this.refreshState().catch(() => {}), STATE_POLL_INTERVAL_MS);
        }, jitter);
    }

    isAuthBlocked(): boolean {
        return this.tpapAuthBlockedUntil > Date.now();
    }

    clearUnreachable(): void {
        this.unreachableReported = false;
    }

    resetClient(): void {
        this.cachedClient?.client.destroy();
        this.cachedClient = undefined;
        this.ledSupported = undefined;
        this.tpapAuthFailures = 0;
        this.tpapAuthBlockedUntil = 0;
        this.unreachableReported = false;
    }

    private reportIfStaleIp(e: unknown, wrongHostHttp = false): void {
        if (this.released || this.unreachableReported || !this.onUnreachable) return;
        if (!wrongHostHttp && !isStaleIpError(e)) return;
        const msg = e instanceof Error ? e.message : String(e);
        if (this.onUnreachable(`${this.name || this.nativeId}: ${msg}`)) {
            this.unreachableReported = true;
        }
    }

    protected client(): SmartDeviceClient {
        if (this.released) throw new Error('Device has been released');
        const ip = this.storageSettings.values.ip;
        const port = this.storageSettings.values.port || KLAP_DEFAULT_HTTP_PORT;
        const transport = this.storageSettings.values.transport === 'TPAP' ? 'TPAP' : 'KLAP';
        const rawUser = this.storageSettings.values.username || '';
        const rawPass = this.storageSettings.values.password || '';
        const explicitEmptyAuth = this.storage.getItem('klapEmptyAuth') === '1';
        let username: string;
        let password: string;
        if (transport === 'TPAP') {
            // Never pass KLAP's factory sentinel (test@tp-link.net) to TPAP; unbound TPAP
            // devices use blank credentials (MAC-derived default_userpw) and cloud-bound
            // TPAP devices enforce a 15-attempt lockout on wrong passwords.
            if (rawUser.toLowerCase() === KLAP_DEFAULT_USERNAME) {
                username = '';
                password = '';
            } else {
                username = rawUser;
                password = rawPass;
            }
        } else if (!rawUser && !rawPass && !explicitEmptyAuth) {
            username = KLAP_DEFAULT_USERNAME;
            password = KLAP_DEFAULT_PASSWORD;
        } else {
            username = rawUser;
            password = rawPass;
        }
        const klapVersion = this.storage.getItem('klapVersion') === 'v1' ? 'v1' : 'v2';
        const key = JSON.stringify([ip, port, transport, klapVersion, username, password]);
        if (this.cachedClient && this.cachedClient.key === key) return this.cachedClient.client;
        this.cachedClient?.client.destroy();
        const client: SmartDeviceClient =
            transport === 'TPAP'
                ? new TpapClient({ host: ip, port, username, password })
                : new KlapClient({ host: ip, port, username, password, version: klapVersion });
        this.cachedClient = { client, key };
        return client;
    }

    private markTpapAuthBlocked(e: KlapAuthError, failedClient: SmartDeviceClient): void {
        // Ignore stale failures from a client already replaced by putSetting() / resetClient(),
        // and avoid double-counting concurrent waiters that received the same latched error.
        if (this.cachedClient?.client !== failedClient || this.isAuthBlocked()) return;
        this.tpapAuthFailures++;
        const backoffMs = Math.min(
            TPAP_AUTH_BACKOFF_INITIAL_MS * 2 ** (this.tpapAuthFailures - 1),
            TPAP_AUTH_BACKOFF_MAX_MS,
        );
        this.tpapAuthBlockedUntil = Date.now() + backoffMs;
        // Drop the cached TpapClient (which latched authFailed for any in-flight queue waiters)
        // so that once the backoff expires, the next attempt constructs a fresh client.
        this.cachedClient.client.destroy();
        this.cachedClient = undefined;
        const mins = Math.round(backoffMs / 60_000);
        this.console.warn(
            `TPAP authentication failed; backing off for ${mins}m to avoid device lockout (update settings or click Refresh devices to retry now):`,
            e.message,
        );
    }

    // Runs an operation against the active KLAP/TPAP client. If the device rejects the active
    // protocol in a way that indicates a firmware update or Third-Party Compatibility toggle
    // (e.g. KLAP /app/handshake1 returning HTTP 403 after upgrading to TPAP 1.4.0+), probes
    // the alternate protocol, persists the switch, and retries the operation transparently.
    protected async withClient<T>(fn: (client: SmartDeviceClient) => Promise<T>): Promise<T> {
        const transportBefore = this.storageSettings.values.transport === 'TPAP' ? 'TPAP' : 'KLAP';
        if (transportBefore === 'TPAP' && this.isAuthBlocked()) {
            const waitMin = Math.max(1, Math.ceil((this.tpapAuthBlockedUntil - Date.now()) / 60_000));
            throw new KlapAuthError(
                `TPAP authentication backed off for ~${waitMin}m after credential failure; update settings or click Refresh devices to retry`,
            );
        }
        const client = this.client();
        try {
            const res = await fn(client);
            this.tpapAuthFailures = 0;
            this.tpapAuthBlockedUntil = 0;
            this.unreachableReported = false;
            return res;
        } catch (e) {
            if (transportBefore === 'TPAP' && e instanceof KlapAuthError) {
                this.markTpapAuthBlocked(e, client);
                throw e;
            }
            if (!this.shouldTryFailover(transportBefore, e)) {
                this.reportIfStaleIp(e);
                throw e;
            }
            const switched = await this.probeAlternateTransport();
            if (!switched || this.released) {
                // Neither KLAP nor TPAP answered at this IP — e.g. DHCP rotated the device
                // and another HTTP server now responds with 400/403/404 at the old address.
                const wrongHostHttp =
                    e instanceof KlapAuthError &&
                    (e.statusCode === 400 || e.statusCode === 403 || e.statusCode === 404);
                this.reportIfStaleIp(e, wrongHostHttp);
                throw e;
            }
            const retryClient = this.client();
            try {
                const res = await fn(retryClient);
                this.tpapAuthFailures = 0;
                this.tpapAuthBlockedUntil = 0;
                this.unreachableReported = false;
                return res;
            } catch (retryErr) {
                if (this.storageSettings.values.transport === 'TPAP' && retryErr instanceof KlapAuthError) {
                    this.markTpapAuthBlocked(retryErr, retryClient);
                }
                throw retryErr;
            }
        }
    }

    private shouldTryFailover(transport: 'KLAP' | 'TPAP', e: unknown): boolean {
        if (this.released || !this.storageSettings.values.ip) return false;
        if (transport === 'KLAP') {
            // Firmware that migrated from KLAP to TPAP rejects /app/handshake1 with HTTP 403
            // (or 404/400). A wrong password on a real KLAP device returns HTTP 200 and fails
            // local hash verification (statusCode is undefined).
            return e instanceof KlapAuthError && (e.statusCode === 403 || e.statusCode === 404 || e.statusCode === 400);
        }
        // On TPAP, never fail over on a SPAKE2+ password rejection (avoids hammering the
        // 15-attempt lockout); only probe KLAP if the TPAP endpoint itself failed.
        return !(e instanceof KlapAuthError);
    }

    private readonly probeAlternateTransport = singleFlight(async (): Promise<boolean> => {
        if (this.released) return false;
        const ip = this.storageSettings.values.ip;
        if (!ip) return false;
        const now = Date.now();
        if (now - this.lastFailoverAt < FAILOVER_COOLDOWN_MS) return false;
        this.lastFailoverAt = now;

        const port = this.storageSettings.values.port || KLAP_DEFAULT_HTTP_PORT;
        const current = this.storageSettings.values.transport === 'TPAP' ? 'TPAP' : 'KLAP';

        if (current === 'KLAP') {
            // Read-only TPAP discover probe (does not touch the PAKE lockout counter).
            const probe = new TpapClient({ host: ip, port, timeoutMs: 3000 });
            try {
                const disc = await probe.discoverInfo();
                if (this.released || !disc.pake.length) return false;
                this.storageSettings.values.transport = 'TPAP';
                this.storage.removeItem('klapEmptyAuth');
                if (disc.port && disc.port !== port) this.storageSettings.values.port = disc.port;
                // Unbound devices migrating from KLAP (test@tp-link.net/test) to TPAP pake:[0]
                // switch to MAC-derived auth and no longer need the old default creds stored.
                if (
                    disc.pake.includes(0) &&
                    (this.storageSettings.values.username || '').toLowerCase() === KLAP_DEFAULT_USERNAME
                ) {
                    this.storageSettings.values.username = '';
                    this.storageSettings.values.password = '';
                }
                this.resetClient();
                this.console.log(`detected protocol change KLAP -> TPAP (pake=[${disc.pake.join(',')}]); switched`);
                await this.onDeviceEvent(ScryptedInterface.Settings, undefined);
                return true;
            } catch {
                return false;
            } finally {
                probe.destroy();
            }
        }

        // Current is TPAP — check whether the device now answers KLAP /app/handshake1 AND
        // verifies against our configured or factory-default credentials before switching.
        const extra: KlapCredentialCandidate[] = [];
        const user = this.storageSettings.values.username || '';
        const pass = this.storageSettings.values.password || '';
        if (user && pass) extra.push({ label: 'configured', username: user, password: pass });
        const res = await probeKlapHandshake1(ip, port, extra, 3000).catch(() => undefined);
        if (this.released || !res?.ok || !res.hasSessionCookie || !res.matchedAuth) return false;

        this.storageSettings.values.transport = 'KLAP';
        this.storage.setItem('klapVersion', res.matchedAuth.version === 'v1' ? 'v1' : 'v2');
        if (!res.matchedAuth.username && !res.matchedAuth.password) {
            this.storage.setItem('klapEmptyAuth', '1');
        } else {
            this.storage.removeItem('klapEmptyAuth');
        }
        // Persist the credentials that handshake1 actually verified (e.g. factory defaults even
        // if stale account fields were stored on an unbound TPAP device).
        if (res.matchedAuth.username !== user || res.matchedAuth.password !== pass) {
            this.storageSettings.values.username = res.matchedAuth.username;
            this.storageSettings.values.password = res.matchedAuth.password;
        }
        this.resetClient();
        this.console.log('detected protocol change TPAP -> KLAP; switched');
        await this.onDeviceEvent(ScryptedInterface.Settings, undefined);
        return true;
    });

    async getSettings(): Promise<Setting[]> {
        const base = await this.storageSettings.getSettings();
        if (this.ledEnabled !== undefined) {
            base.push({
                key: 'statusLed',
                title: 'Status LED',
                description: "The device's own indicator light. Off keeps it dark regardless of the relay state.",
                type: 'boolean',
                value: this.ledEnabled,
            });
        }
        return base;
    }

    async putSetting(key: string, value: SettingValue): Promise<void> {
        if (key === 'statusLed') {
            const enabled = value === true || value === 'true';
            await this.withClient(c => c.setLedEnabled(enabled));
            this.ledEnabled = enabled;
            await this.onDeviceEvent(ScryptedInterface.Settings, undefined);
            return;
        }
        await this.storageSettings.putSetting(key, value);
        // Drop any cached session immediately if connection, protocol, or credential settings changed.
        if (key === 'ip' || key === 'port' || key === 'transport' || key === 'username' || key === 'password') {
            if (key === 'username' || key === 'password' || key === 'transport') {
                this.storage.removeItem('klapEmptyAuth');
            }
            this.lastFailoverAt = 0;
            this.resetClient();
            this.refreshState().catch(() => {});
        }
    }

    async getReadmeMarkdown(): Promise<string> {
        const info = this.info || {};
        const port = this.storageSettings.values.port || KLAP_DEFAULT_HTTP_PORT;
        const isTpap = this.storageSettings.values.transport === 'TPAP';
        const protoLine = isTpap
            ? `Local HTTP/${port} — TP-Link TPAP (SPAKE2+ / AES-128-CCM) carrying SMART JSON commands directly on the LAN.`
            : `Local HTTP/${port} — TP-Link KLAP v2 (AES-128-CBC) carrying SMART JSON commands directly on the LAN.`;
        const lines: string[] = [
            `# ${this.name || 'Kasa Smart Device'}`,
            '',
            '## Device',
            '',
            '```',
            renderKv([
                ['Model', info.model || '?'],
                ['Hardware', info.version || '?'],
                ['Firmware', info.firmware || '?'],
                ['MAC', formatKasaMac(info.mac)],
                ['IP', this.storageSettings.values.ip || info.ip || '?'],
                ['Port', String(port)],
                ['Protocol', isTpap ? 'TPAP' : 'KLAP'],
            ]),
            '```',
            '',
            '## Protocol',
            '',
            protoLine,
        ];
        return lines.join('\n');
    }

    async turnOn(): Promise<void> {
        await this.withClient(c => c.setDeviceInfo({ device_on: true }));
        this.update('on', true);
    }

    async turnOff(): Promise<void> {
        await this.withClient(c => c.setDeviceInfo({ device_on: false }));
        this.update('on', false);
    }

    async refreshState(): Promise<void> {
        if (this.refreshInFlight) return this.refreshInFlight;
        this.refreshInFlight = this.readState().finally(() => {
            this.refreshInFlight = undefined;
        });
        return this.refreshInFlight;
    }

    private async readState(): Promise<void> {
        if (this.released || !this.storageSettings.values.ip) return;
        if (this.storageSettings.values.transport === 'TPAP' && this.isAuthBlocked()) return;
        const info = await this.withClient(c => c.getDeviceInfo());
        if (this.released) return;
        const client = this.client();
        if (typeof info.deviceOn === 'boolean') this.update('on', info.deviceOn);
        await this.syncDeviceMetadata(info);
        if (this.released) return;
        await this.onDeviceInfo(info, client);
        if (this.released) return;

        // Probe get_led_info once (and keep polling it only if the device supports it).
        // getLedInfo() already converts unsupported-method KlapProtocolError into undefined;
        // transient transport errors throw and leave ledSupported unknown so the next poll retries.
        if (this.ledSupported !== false) {
            try {
                const led = await client.getLedInfo();
                if (this.released) return;
                if (led && (typeof led.ledRule === 'string' || typeof led.ledStatus === 'boolean')) {
                    this.ledSupported = true;
                    // Prefer led_rule (the policy written by setLedEnabled) over led_status,
                    // which reflects instantaneous illumination and can be false while led_rule
                    // is 'always' on models like KS225.
                    this.ledEnabled = typeof led.ledRule === 'string' ? led.ledRule !== 'never' : !!led.ledStatus;
                } else if (this.ledSupported === undefined) {
                    this.ledSupported = false;
                }
            } catch {
                // Transient transport error; keep ledSupported unchanged so a later poll retries.
            }
        }
    }

    // Keep Scrypted's displayed metadata in sync (backfilling MAC/model/serial/IP on manually
    // added devices and updating firmware/hardware after OTA updates) without reclaiming
    // mixin-provided interfaces or touching the device's room.
    private async syncDeviceMetadata(info: KlapDeviceInfo): Promise<void> {
        if (this.released || !this.nativeId) return;
        const state = deviceManager.getDeviceState(this.nativeId);
        if (!state) return;
        const existing = state.info || {};
        const nextFw = info.fwVer && info.fwVer.trim() ? info.fwVer : existing.firmware;
        const nextHw = info.hwVer && info.hwVer.trim() ? info.hwVer : existing.version;
        // Backfill MAC, model, and serial only when blank (manually added devices start without
        // them); overwriting existing values would flip-flop between discovery's full model name
        // (e.g. KS205(US)) / colon MAC and get_device_info's shorter model / dash MAC.
        const nextMac = existing.mac?.trim() ? existing.mac : info.mac && info.mac.trim() ? info.mac : existing.mac;
        const nextModel = existing.model?.trim()
            ? existing.model
            : info.model && info.model.trim()
              ? info.model
              : existing.model;
        const nextSerial = existing.serialNumber?.trim()
            ? existing.serialNumber
            : info.deviceId && info.deviceId.trim()
              ? info.deviceId
              : existing.serialNumber;
        const nextIp = this.storageSettings.values.ip || existing.ip;
        if (
            nextFw === existing.firmware &&
            nextHw === existing.version &&
            nextMac === existing.mac &&
            nextModel === existing.model &&
            nextSerial === existing.serialNumber &&
            nextIp === existing.ip
        ) {
            return;
        }
        await deviceManager.onDeviceDiscovered({
            nativeId: this.nativeId,
            name: state.name || this.nativeId,
            type: (state.type || ScryptedDeviceType.Unknown) as ScryptedDeviceType,
            interfaces: state.providedInterfaces ?? [],
            info: {
                ...existing,
                firmware: nextFw,
                version: nextHw,
                mac: nextMac,
                model: nextModel,
                serialNumber: nextSerial,
                ip: nextIp,
            },
            room: state.room || undefined,
        });
    }

    protected async onDeviceInfo(_info: KlapDeviceInfo, _client: SmartDeviceClient): Promise<void> {}

    protected update<K extends 'on' | 'brightness'>(key: K, value: ScryptedDeviceBase[K]): void {
        if (this[key] !== value) (this as ScryptedDeviceBase)[key] = value;
    }

    release(): void {
        this.released = true;
        clearInterval(this.pollTimer);
        clearTimeout(this.pollStartTimer);
        this.pollTimer = undefined;
        this.pollStartTimer = undefined;
        this.cachedClient?.client.destroy();
        this.cachedClient = undefined;
    }
}

class KasaKlapOutletChild extends ScryptedDeviceBase implements OnOff {
    constructor(
        private readonly parent: KasaKlapPlug,
        readonly childDeviceId: string,
        nativeId: string,
    ) {
        super(nativeId);
    }

    async turnOn(): Promise<void> {
        await this.parent.setChildOn(this, true);
    }

    async turnOff(): Promise<void> {
        await this.parent.setChildOn(this, false);
    }

    syncOn(on: boolean): void {
        if (this.on !== on) this.on = on;
    }
}

// KLAP smart plug / multi-outlet plug (e.g. EP40M 2-outlet outdoor plug). When the device
// reports child outlets via `get_child_device_list`, each outlet is published as a child
// Outlet device sharing the parent's serialized KLAP session, and the parent OnOff toggles all
// outlets together.
export class KasaKlapPlug extends KasaKlapDevice implements DeviceProvider {
    private childOutlets = new Map<string, KasaKlapOutletChild>();
    private childIdsByNativeId = new Map<string, string>();
    private hasChildren?: boolean;

    private childNativeId(position: number): string {
        return `${this.nativeId}-outlet-${position + 1}`;
    }

    async setChildOn(child: KasaKlapOutletChild, on: boolean): Promise<void> {
        await this.withClient(c => c.setChildDeviceInfo(child.childDeviceId, { device_on: on }));
        child.syncOn(on);
        this.syncParentOnFromChildren();
    }

    private syncParentOnFromChildren(): void {
        if (!this.childOutlets.size) return;
        const anyOn = [...this.childOutlets.values()].some(c => !!c.on);
        this.update('on', anyOn);
    }

    async turnOn(): Promise<void> {
        if (this.childOutlets.size) {
            for (const child of this.childOutlets.values()) {
                await this.withClient(c => c.setChildDeviceInfo(child.childDeviceId, { device_on: true }));
                child.syncOn(true);
            }
            this.update('on', true);
            return;
        }
        await super.turnOn();
    }

    async turnOff(): Promise<void> {
        if (this.childOutlets.size) {
            for (const child of this.childOutlets.values()) {
                await this.withClient(c => c.setChildDeviceInfo(child.childDeviceId, { device_on: false }));
                child.syncOn(false);
            }
            this.update('on', false);
            return;
        }
        await super.turnOff();
    }

    protected async onDeviceInfo(info: KlapDeviceInfo, client: SmartDeviceClient): Promise<void> {
        if (this.released) return;
        const shouldCheckChildren =
            this.hasChildren === true || (this.hasChildren === undefined && (info.childNum ?? 1) > 0);
        if (!shouldCheckChildren) return;

        // getChildDeviceList() already translates unsupported-method KlapProtocolError into [];
        // transient transport errors throw so we return without caching hasChildren = false.
        let children: KlapChildDeviceInfo[];
        try {
            children = await client.getChildDeviceList();
        } catch {
            return;
        }
        if (this.released) return;
        if (!children.length) {
            if (this.hasChildren === undefined) this.hasChildren = false;
            return;
        }
        this.hasChildren = true;

        const parentName = this.name || 'Kasa Plug';
        for (const c of children) {
            if (this.released) return;
            const nativeId = this.childNativeId(c.position);
            this.childIdsByNativeId.set(nativeId, c.deviceId);
            let child = this.childOutlets.get(nativeId);
            if (!child) {
                const label = c.nickname || `Outlet ${c.position + 1}`;
                await deviceManager.onDeviceDiscovered({
                    nativeId,
                    name: `${parentName} ${label}`,
                    type: ScryptedDeviceType.Outlet,
                    interfaces: [ScryptedInterface.OnOff],
                    providerNativeId: this.nativeId,
                    room: this.room || undefined,
                });
                if (this.released) return;
                deviceManager.getDeviceStorage(nativeId)?.setItem('klapChildDeviceId', c.deviceId);
                // onDeviceDiscovered() may invoke getDevice() synchronously and populate
                // childOutlets — reuse that instance instead of replacing it.
                child = this.childOutlets.get(nativeId);
                if (!child) {
                    child = new KasaKlapOutletChild(this, c.deviceId, nativeId);
                    this.childOutlets.set(nativeId, child);
                }
            }
            child.syncOn(c.deviceOn);
        }
        this.syncParentOnFromChildren();
    }

    async getDevice(nativeId: string): Promise<any> {
        const existing = this.childOutlets.get(nativeId);
        if (existing) return existing;
        const childDeviceId =
            this.childIdsByNativeId.get(nativeId) ||
            deviceManager.getDeviceStorage(nativeId)?.getItem('klapChildDeviceId');
        if (!childDeviceId) return undefined;
        const child = new KasaKlapOutletChild(this, childDeviceId, nativeId);
        this.childOutlets.set(nativeId, child);
        return child;
    }

    async releaseDevice(_id: string, nativeId: string): Promise<void> {
        this.childOutlets.delete(nativeId);
    }
}

// KLAP single-pole wall switch (e.g. KS205).
export class KasaKlapSwitch extends KasaKlapDevice {}

// KLAP dimmer switch (e.g. KS225). Exposed as Light (matching KasaDimmer and the Kasa app).
export class KasaKlapDimmer extends KasaKlapSwitch implements Brightness {
    async setBrightness(brightness: number): Promise<void> {
        const level = Math.round(Math.min(100, Math.max(0, brightness)));
        if (level <= 0) {
            await this.turnOff();
            return;
        }
        await this.withClient(c => c.setDeviceInfo({ device_on: true, brightness: level }));
        this.update('on', true);
        this.update('brightness', level);
    }

    protected async onDeviceInfo(info: KlapDeviceInfo): Promise<void> {
        if (typeof info.brightness === 'number') this.update('brightness', info.brightness);
    }
}
