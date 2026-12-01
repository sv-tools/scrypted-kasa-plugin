import crypto from 'crypto';
import dgram from 'dgram';
import http from 'http';
import https from 'https';
import { broadcastAddresses, localSubnetIps } from './discovery';
import { probeTpapDevice } from './tpap';

// Matter-era Kasa devices (KS205, KS225, EP40M) do not listen on UDP/TCP 9999. They answer
// TP-Link's TDP v2 discovery protocol on UDP/20002 and expose a local KLAP v2 HTTP API on TCP/80.
export const KLAP_DISCOVERY_PORT = 20002;
export const KLAP_DEFAULT_HTTP_PORT = 80;
export const KLAP_DEFAULT_USERNAME = 'test@tp-link.net';
export const KLAP_DEFAULT_PASSWORD = 'test';

// TDP v2 header magic value placed in the checksum slot (bytes 12..15) before computing the
// IEEE 802.3 CRC32 over the whole packet.
const TDP_CRC_PLACEHOLDER = 0x5a6b7c8d;
const TDP_HEADER_LEN = 16;
const REQUEST_TIMEOUT_MS = 5000;
const PROBE_TIMEOUT_MS = 3000;
const MAX_HTTP_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_SESSION_TIMEOUT_SEC = 1800;

export interface KlapCredentialCandidate {
    label: string;
    username: string;
    password: string;
    // True only for the factory default credentials (test@tp-link.net / test).
    isFactoryDefault?: boolean;
}

const DEFAULT_CREDENTIAL_CANDIDATES: readonly KlapCredentialCandidate[] = [
    {
        label: 'default (test@tp-link.net/test)',
        username: KLAP_DEFAULT_USERNAME,
        password: KLAP_DEFAULT_PASSWORD,
        isFactoryDefault: true,
    },
    { label: 'empty', username: '', password: '' },
    { label: 'kasaSetup', username: 'kasa@tp-link.net', password: 'kasaSetup' },
];

export interface KlapEncryptScheme {
    encryptType?: string;
    httpPort?: number;
    lv?: number;
    isSupportHttps?: boolean;
}

export interface KlapDiscoveredDevice {
    address: string;
    deviceId: string;
    deviceModel: string;
    modelName: string;
    deviceType: string;
    mac: string;
    owner: string;
    factoryDefault?: boolean;
    protocolVersion?: number;
    isSupportIotCloud?: boolean;
    encryptScheme?: KlapEncryptScheme;
    // True when the device advertises KLAP or exposes a mgt_encrypt_schm block without naming
    // another encryption type (older KS205/KS225 1.0.0 firmware omits the "KLAP" string).
    isKlap: boolean;
    // True when the device advertises TPAP (newer SPAKE2+ firmware, e.g. KS205/EP40M 1.4.0+).
    isTpap: boolean;
}

// Common SMART JSON transport surface shared by KlapClient and TpapClient.
export interface SmartDeviceClient {
    request(command: Record<string, any>): Promise<any>;
    getDeviceInfo(): Promise<KlapDeviceInfo>;
    setDeviceInfo(params: Record<string, any>): Promise<void>;
    getLedInfo(): Promise<KlapLedInfo | undefined>;
    setLedEnabled(enabled: boolean): Promise<void>;
    getChildDeviceList(): Promise<KlapChildDeviceInfo[]>;
    setChildDeviceInfo(childDeviceId: string, params: Record<string, any>): Promise<void>;
    destroy(): void;
}

// Decoded result of SMART protocol `get_device_info` over KLAP `/app/request`.
export interface KlapDeviceInfo {
    deviceId?: string;
    model?: string;
    type?: string;
    mac?: string;
    hwVer?: string;
    fwVer?: string;
    nickname?: string;
    deviceOn?: boolean;
    brightness?: number;
    childNum?: number;
    raw: Record<string, any>;
}

export interface KlapChildDeviceInfo {
    deviceId: string;
    position: number;
    nickname: string;
    deviceOn: boolean;
    model?: string;
    raw: Record<string, any>;
}

export interface KlapLedInfo {
    ledStatus?: boolean;
    ledRule?: string;
}

export interface KlapMatchedAuth {
    label: string;
    username: string;
    password: string;
    version: 'v1' | 'v2' | 'tpap';
    isFactoryDefault: boolean;
}

export interface KlapSeedProbeResult {
    ok: boolean;
    statusCode?: number;
    responseBytes?: number;
    hasSessionCookie?: boolean;
    matchedAuth?: KlapMatchedAuth;
    defaultCredsAccepted: boolean;
    bodyPreview?: string;
    error?: string;
}

export interface KlapProbeReport {
    device: KlapDiscoveredDevice;
    transport: 'klap' | 'tpap' | 'unknown';
    alreadyAdopted?: boolean;
    listedUnderLegacy?: boolean;
    tpapPake?: number[];
    ownerMatches?: string;
    seedProbe?: KlapSeedProbeResult;
    // Populated when authentication + get_device_info succeeded — gives us the device's
    // nickname, firmware, hardware revision, dimmer brightness, and child count.
    deviceInfo?: KlapDeviceInfo;
    children?: KlapChildDeviceInfo[];
    infoError?: string;
}

export class KlapProtocolError extends Error {
    constructor(
        public readonly errorCode: number,
        message?: string,
    ) {
        super(message || `KLAP device returned error_code ${errorCode}`);
    }
}

export class KlapAuthError extends Error {
    constructor(
        message: string,
        public readonly statusCode?: number,
    ) {
        super(message);
    }
}

// Standard IEEE 802.3 CRC32 (polynomial 0xedb88320). Implemented inline rather than calling
// zlib.crc32 so the plugin stays compatible with Node 20.0+ (package.json engines >= 20).
const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buf: Buffer): number {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

// Newer TP-Link TDP v2 firmware expects a JSON body carrying an RSA public key PEM (and some
// builds require it to wake a lazily initialized local HTTP server). We never decrypt anything
// with this key, so generate a 1024-bit public key once lazily and reuse its JSON payload.
let cachedRsaPayload: Buffer | undefined;
function getTdpRsaPayload(): Buffer {
    if (!cachedRsaPayload) {
        const { publicKey } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 1024,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });
        cachedRsaPayload = Buffer.from(JSON.stringify({ params: { rsa_key: publicKey } }), 'utf8');
    }
    return cachedRsaPayload;
}

export function buildTdpDiscoveryPacket(payload: Buffer): Buffer {
    const pkt = Buffer.allocUnsafe(TDP_HEADER_LEN + payload.length);
    pkt[0] = 0x02; // TDP version 2
    pkt[1] = 0x00; // reserved
    pkt.writeUInt16BE(0x0001, 2); // opcode: discovery probe
    pkt.writeUInt16BE(payload.length, 4); // payload length
    pkt[6] = 0x11; // flags
    pkt[7] = 0x00; // result / padding
    crypto.randomBytes(4).copy(pkt, 8); // random sequence / serial
    pkt.writeUInt32BE(TDP_CRC_PLACEHOLDER, 12);
    payload.copy(pkt, TDP_HEADER_LEN);
    pkt.writeUInt32BE(crc32(pkt), 12);
    return pkt;
}

function parseBool(v: unknown): boolean | undefined {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    return undefined;
}

function parseTdpDiscoveryReply(msg: Buffer): Record<string, any> | undefined {
    if (!msg.length) return undefined;
    let payload: Buffer;
    if (msg[0] === 0x7b) {
        payload = msg;
    } else if (msg.length > TDP_HEADER_LEN) {
        const declared = msg.readUInt16BE(4);
        payload =
            declared > 0 && TDP_HEADER_LEN + declared <= msg.length
                ? msg.subarray(TDP_HEADER_LEN, TDP_HEADER_LEN + declared)
                : msg.subarray(TDP_HEADER_LEN);
    } else {
        return undefined;
    }
    let end = payload.length;
    while (end > 0 && payload[end - 1] === 0) end--;
    if (end === 0) return undefined;
    const parsed = JSON.parse(payload.subarray(0, end).toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return undefined;
    return parsed.result && typeof parsed.result === 'object' ? parsed.result : parsed;
}

function toKlapDevice(address: string, raw: Record<string, any>): KlapDiscoveredDevice | undefined {
    const deviceId = typeof raw.device_id === 'string' ? raw.device_id : '';
    const mac = typeof raw.mac === 'string' ? raw.mac : '';
    const deviceModel = typeof raw.device_model === 'string' ? raw.device_model : '';
    const modelName = typeof raw.model_name === 'string' ? raw.model_name : '';
    if (!deviceId && !mac && !deviceModel && !modelName) return undefined;

    const schm = raw.mgt_encrypt_schm && typeof raw.mgt_encrypt_schm === 'object' ? raw.mgt_encrypt_schm : undefined;
    const encryptScheme: KlapEncryptScheme | undefined = schm
        ? {
              encryptType: typeof schm.encrypt_type === 'string' ? schm.encrypt_type : undefined,
              httpPort: typeof schm.http_port === 'number' ? schm.http_port : undefined,
              lv: typeof schm.lv === 'number' ? schm.lv : undefined,
              isSupportHttps: parseBool(schm.is_support_https),
          }
        : undefined;

    const encryptUpper = encryptScheme?.encryptType?.toUpperCase();
    // Treat both explicit encrypt_type="KLAP" and a mgt_encrypt_schm block with no encrypt_type
    // (seen on KS205/KS225 1.0.0 builds) as KLAP candidates.
    const isKlap = encryptUpper === 'KLAP' || (!!encryptScheme && !encryptUpper);
    const isTpap = encryptUpper === 'TPAP';

    return {
        address,
        deviceId: deviceId || mac || address,
        deviceModel,
        modelName,
        deviceType: typeof raw.device_type === 'string' ? raw.device_type : '',
        mac,
        owner: typeof raw.owner === 'string' ? raw.owner : '',
        factoryDefault: parseBool(raw.factory_default),
        protocolVersion: typeof raw.protocol_version === 'number' ? raw.protocol_version : undefined,
        isSupportIotCloud: parseBool(raw.is_support_iot_cloud),
        encryptScheme,
        isKlap,
        isTpap,
    };
}

// One-shot UDP/20002 TDP v2 discovery sweep: broadcast + paced unicast across every local /24,
// mirroring discoverKasa() on port 9999 so devices that drop broadcasts are still found.
export async function discoverKlapDevices(
    durationMs: number = 2500,
    console?: Console,
): Promise<KlapDiscoveredDevice[]> {
    const found = new Map<string, KlapDiscoveredDevice>();
    const rsaProbe = buildTdpDiscoveryPacket(getTdpRsaPayload());
    const emptyProbe = buildTdpDiscoveryPacket(Buffer.alloc(0));
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    return new Promise((resolve, reject) => {
        let done = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (err?: Error) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                socket.close();
            } catch {}
            if (err) reject(err);
            else resolve([...found.values()]);
        };

        socket.on('error', e => finish(e));

        socket.on('message', (msg, rinfo) => {
            try {
                const raw = parseTdpDiscoveryReply(msg);
                if (!raw) return;
                const dev = toKlapDevice(rinfo.address, raw);
                if (!dev) return;
                const prev = found.get(dev.deviceId);
                if (prev && (prev.encryptScheme || !dev.encryptScheme)) return;
                found.set(dev.deviceId, dev);
            } catch (e) {
                console?.warn('kasa klap discovery: failed to parse reply from', rinfo.address, e);
            }
        });

        socket.bind(0, async () => {
            socket.setBroadcast(true);
            timer = setTimeout(() => finish(), durationMs);

            try {
                for (const addr of broadcastAddresses()) {
                    socket.send(rsaProbe, KLAP_DISCOVERY_PORT, addr);
                    socket.send(emptyProbe, KLAP_DISCOVERY_PORT, addr);
                }
            } catch {
                return;
            }

            for (const addr of localSubnetIps()) {
                if (done) break;
                try {
                    socket.send(rsaProbe, KLAP_DISCOVERY_PORT, addr, () => {});
                } catch {
                    break;
                }
                await new Promise(r => setTimeout(r, 3));
            }
        });
    });
}

function sha1(input: string | Buffer): Buffer {
    return crypto.createHash('sha1').update(input).digest();
}

function sha256(input: Buffer): Buffer {
    return crypto.createHash('sha256').update(input).digest();
}

function md5(input: string | Buffer): Buffer {
    return crypto.createHash('md5').update(input).digest();
}

// KLAP v2 auth_hash = SHA256(SHA1(username) || SHA1(password))
export function klapAuthHashV2(username: string, password: string): Buffer {
    return sha256(Buffer.concat([sha1(Buffer.from(username, 'utf8')), sha1(Buffer.from(password, 'utf8'))]));
}

// KLAP v1 auth_hash = MD5(MD5(username) || MD5(password))
export function klapAuthHashV1(username: string, password: string): Buffer {
    return md5(Buffer.concat([md5(Buffer.from(username, 'utf8')), md5(Buffer.from(password, 'utf8'))]));
}

function klapV2ServerHash(localSeed: Buffer, remoteSeed: Buffer, authHash: Buffer): Buffer {
    return sha256(Buffer.concat([localSeed, remoteSeed, authHash]));
}

function klapV1ServerHash(localSeed: Buffer, authHash: Buffer): Buffer {
    return sha256(Buffer.concat([localSeed, authHash]));
}

function klapV2ClientHash(remoteSeed: Buffer, localSeed: Buffer, authHash: Buffer): Buffer {
    return sha256(Buffer.concat([remoteSeed, localSeed, authHash]));
}

function klapV1ClientHash(remoteSeed: Buffer, authHash: Buffer): Buffer {
    return sha256(Buffer.concat([remoteSeed, authHash]));
}

// SMART protocol nickname fields arrive base64-encoded UTF-8. Tolerate plain strings too.
export function decodeKlapNickname(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
        const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
        // Reject garbage if the input wasn't valid base64 (re-encoding won't match).
        if (decoded && !decoded.includes('\ufffd') && Buffer.from(decoded, 'utf8').toString('base64') === trimmed) {
            return decoded.trim();
        }
    } catch {}
    return trimmed;
}

function formatBodyPreview(body: Buffer): string {
    if (!body.length) return '<empty>';
    const slice = body.subarray(0, 120);
    const printable = slice.every(b => b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e));
    if (printable) {
        const text = slice.toString('utf8').replace(/\s+/g, ' ').trim();
        return body.length > slice.length ? `${text}...` : text;
    }
    return `hex:${slice.subarray(0, 24).toString('hex')}${body.length > 24 ? '...' : ''}`;
}

interface KlapHttpResponse {
    statusCode: number;
    body: Buffer;
    sessionId?: string;
    timeoutSec?: number;
}

function parseSessionCookie(headers: http.IncomingHttpHeaders): { sessionId?: string; timeoutSec?: number } {
    const raw = headers['set-cookie'];
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const cookie of list) {
        const idMatch = /TP_SESSIONID=([^;\s]+)/i.exec(cookie);
        if (!idMatch) continue;
        const timeoutMatch = /TIMEOUT=(\d+)/i.exec(cookie);
        return {
            sessionId: idMatch[1],
            timeoutSec: timeoutMatch ? Number(timeoutMatch[1]) : undefined,
        };
    }
    return {};
}

const LSK_PREFIX = Buffer.from('lsk', 'utf8');
const IV_PREFIX = Buffer.from('iv', 'utf8');
const LDK_PREFIX = Buffer.from('ldk', 'utf8');

interface KlapSession {
    sessionId: string;
    expiresAt: number;
    key: Buffer;
    ivPrefix: Buffer;
    sig: Buffer;
    seq: number;
}

export function deriveKlapSession(
    localSeed: Buffer,
    remoteSeed: Buffer,
    authHash: Buffer,
    sessionId: string,
    timeoutSec?: number,
): KlapSession {
    const localHash = Buffer.concat([localSeed, remoteSeed, authHash]);
    const key = sha256(Buffer.concat([LSK_PREFIX, localHash])).subarray(0, 16);
    const ivFull = sha256(Buffer.concat([IV_PREFIX, localHash]));
    const ivPrefix = ivFull.subarray(0, 12);
    // Initial seq is a signed 32-bit big-endian integer taken from the last 4 bytes of ivFull;
    // the first /app/request increments it by 1 before use.
    const seq = ivFull.readInt32BE(28);
    const sig = sha256(Buffer.concat([LDK_PREFIX, localHash])).subarray(0, 28);
    const ttlSec = Math.max(30, (timeoutSec || DEFAULT_SESSION_TIMEOUT_SEC) - 60);
    return {
        sessionId,
        expiresAt: Date.now() + ttlSec * 1000,
        key,
        ivPrefix,
        sig,
        seq,
    };
}

export function encryptKlapPayload(
    session: KlapSession,
    plaintext: Buffer,
): { seq: number; iv: Buffer; seqBuf: Buffer; body: Buffer } {
    const seq = (session.seq + 1) | 0;
    session.seq = seq;
    const seqBuf = Buffer.allocUnsafe(4);
    seqBuf.writeInt32BE(seq, 0);
    const iv = Buffer.concat([session.ivPrefix, seqBuf]);
    const cipher = crypto.createCipheriv('aes-128-cbc', session.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const signature = sha256(Buffer.concat([session.sig, seqBuf, ciphertext]));
    return { seq, iv, seqBuf, body: Buffer.concat([signature, ciphertext]) };
}

export function decryptKlapPayload(session: KlapSession, iv: Buffer, seqBuf: Buffer, body: Buffer): Buffer {
    if (body.length <= 32) {
        throw new Error(`KLAP response too short (${body.length} bytes)`);
    }
    const respSig = body.subarray(0, 32);
    const respCipher = body.subarray(32);
    const expectedSig = sha256(Buffer.concat([session.sig, seqBuf, respCipher]));
    if (!crypto.timingSafeEqual(respSig, expectedSig)) {
        throw new Error('KLAP response signature mismatch');
    }
    const decipher = crypto.createDecipheriv('aes-128-cbc', session.key, iv);
    return Buffer.concat([decipher.update(respCipher), decipher.final()]);
}

export interface KlapClientOptions {
    host: string;
    port?: number;
    username: string;
    password: string;
    version?: 'v1' | 'v2';
    useHttps?: boolean;
    timeoutMs?: number;
}

// Persistent KLAP v2 (and v1) HTTP session client for a single device.
//
// KLAP binds an incrementing sequence number (`seq`) to each session, so all requests on a
// client are strictly serialized through an internal promise queue. A kept-alive HTTP agent
// with maxSockets=1 avoids TCP setup overhead while preventing parallel connections from
// tripping the embedded HTTP server. Expired sessions (HTTP 403) and idle-closed sockets are
// transparently re-handshaken once.
export class KlapClient implements SmartDeviceClient {
    private readonly host: string;
    private readonly port: number;
    private readonly username: string;
    private readonly password: string;
    private readonly version: 'v1' | 'v2';
    private readonly useHttps: boolean;
    private readonly timeoutMs: number;
    private readonly agent: http.Agent;
    private session?: KlapSession;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(options: KlapClientOptions) {
        this.host = options.host;
        this.port = options.port || KLAP_DEFAULT_HTTP_PORT;
        this.username = options.username;
        this.password = options.password;
        this.version = options.version || 'v2';
        this.useHttps = !!options.useHttps && this.port === 443;
        this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
        this.agent = this.useHttps
            ? new https.Agent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: false })
            : new http.Agent({ keepAlive: true, maxSockets: 1 });
    }

    destroy(): void {
        this.session = undefined;
        this.agent.destroy();
    }

    private httpPost(path: string, body: Buffer, sessionId?: string): Promise<KlapHttpResponse> {
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (err?: Error, res?: KlapHttpResponse) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (err) {
                    try {
                        req.destroy();
                    } catch {}
                    reject(err);
                } else {
                    resolve(res!);
                }
            };

            const headers: http.OutgoingHttpHeaders = {
                Host: this.port === 80 || this.port === 443 ? this.host : `${this.host}:${this.port}`,
                'Content-Type': 'application/octet-stream',
                'Content-Length': body.length,
                Connection: 'keep-alive',
            };
            if (sessionId) headers.Cookie = `TP_SESSIONID=${sessionId}`;

            const options: https.RequestOptions = {
                host: this.host,
                port: this.port,
                method: 'POST',
                path,
                headers,
                agent: this.agent,
                ...(this.useHttps ? { rejectUnauthorized: false } : {}),
            };

            const transport = this.useHttps ? https : http;
            const req = transport.request(options, res => {
                const chunks: Buffer[] = [];
                let total = 0;
                const { sessionId: newSessionId, timeoutSec } = parseSessionCookie(res.headers);

                res.on('data', (chunk: Buffer) => {
                    if (settled) return;
                    total += chunk.length;
                    if (total > MAX_HTTP_RESPONSE_BYTES) {
                        finish(new Error(`KLAP response exceeds ${MAX_HTTP_RESPONSE_BYTES} bytes`));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('end', () => {
                    finish(undefined, {
                        statusCode: res.statusCode ?? 0,
                        body: Buffer.concat(chunks, total),
                        sessionId: newSessionId,
                        timeoutSec,
                    });
                });
                res.on('error', e => finish(e));
            });

            const timer = setTimeout(
                () => finish(new Error(`KLAP request ${path} timeout after ${this.timeoutMs}ms`)),
                this.timeoutMs,
            );
            req.on('error', e => finish(e));
            req.end(body);
        });
    }

    private async handshake(): Promise<KlapSession> {
        const authHash =
            this.version === 'v1'
                ? klapAuthHashV1(this.username, this.password)
                : klapAuthHashV2(this.username, this.password);
        const localSeed = crypto.randomBytes(16);

        const r1 = await this.httpPost('/app/handshake1', localSeed);
        if (r1.statusCode !== 200 || r1.body.length !== 48 || !r1.sessionId) {
            throw new KlapAuthError(
                `KLAP handshake1 failed: HTTP ${r1.statusCode} (${r1.body.length}B: ${formatBodyPreview(r1.body)})`,
                r1.statusCode,
            );
        }

        const remoteSeed = r1.body.subarray(0, 16);
        const serverHash = r1.body.subarray(16, 48);
        const expectedServerHash =
            this.version === 'v1'
                ? klapV1ServerHash(localSeed, authHash)
                : klapV2ServerHash(localSeed, remoteSeed, authHash);
        if (!crypto.timingSafeEqual(expectedServerHash, serverHash)) {
            throw new KlapAuthError('KLAP credentials rejected (server hash mismatch)');
        }

        const clientHash =
            this.version === 'v1'
                ? klapV1ClientHash(remoteSeed, authHash)
                : klapV2ClientHash(remoteSeed, localSeed, authHash);
        const r2 = await this.httpPost('/app/handshake2', clientHash, r1.sessionId);
        if (r2.statusCode !== 200) {
            throw new KlapAuthError(
                `KLAP handshake2 failed: HTTP ${r2.statusCode} (${r2.body.length}B: ${formatBodyPreview(r2.body)})`,
                r2.statusCode,
            );
        }

        const session = deriveKlapSession(localSeed, remoteSeed, authHash, r1.sessionId, r1.timeoutSec);
        this.session = session;
        return session;
    }

    private async sendOnce(plaintext: Buffer): Promise<any> {
        const session = this.session && Date.now() < this.session.expiresAt ? this.session : await this.handshake();
        const { seq, iv, seqBuf, body } = encryptKlapPayload(session, plaintext);
        const res = await this.httpPost(`/app/request?seq=${seq}`, body, session.sessionId);
        if (res.statusCode === 403) {
            this.session = undefined;
            const err = new Error('KLAP session expired (HTTP 403)');
            (err as any).klapRetryable = true;
            throw err;
        }
        if (res.statusCode !== 200) {
            throw new Error(
                `KLAP request failed: HTTP ${res.statusCode} (${res.body.length}B: ${formatBodyPreview(res.body)})`,
            );
        }
        const decrypted = decryptKlapPayload(session, iv, seqBuf, res.body);
        const json = JSON.parse(decrypted.toString('utf8'));
        if (typeof json?.error_code === 'number' && json.error_code !== 0) {
            throw new KlapProtocolError(json.error_code);
        }
        return json;
    }

    private enqueue<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.queue.then(fn, fn);
        // Keep the tail resolved so one failed call never stalls later callers.
        this.queue = run.catch(() => {});
        return run;
    }

    request(command: Record<string, any>): Promise<any> {
        const plaintext = Buffer.from(JSON.stringify(command), 'utf8');
        return this.enqueue(async () => {
            const hadSession = !!this.session;
            try {
                return await this.sendOnce(plaintext);
            } catch (e) {
                const code = (e as NodeJS.ErrnoException)?.code;
                const retryable =
                    !!(e as any)?.klapRetryable || (hadSession && (code === 'ECONNRESET' || code === 'EPIPE'));
                if (!retryable) throw e;
                this.session = undefined;
                return this.sendOnce(plaintext);
            }
        });
    }

    async getDeviceInfo(): Promise<KlapDeviceInfo> {
        const resp = await this.request({ method: 'get_device_info' });
        const r = resp?.result && typeof resp.result === 'object' ? resp.result : {};
        return {
            deviceId: typeof r.device_id === 'string' ? r.device_id : undefined,
            model: typeof r.model === 'string' ? r.model : undefined,
            type: typeof r.type === 'string' ? r.type : undefined,
            mac: typeof r.mac === 'string' ? r.mac : undefined,
            hwVer: typeof r.hw_ver === 'string' ? r.hw_ver : undefined,
            fwVer: typeof r.fw_ver === 'string' ? r.fw_ver : undefined,
            nickname: decodeKlapNickname(r.nickname),
            deviceOn: typeof r.device_on === 'boolean' ? r.device_on : undefined,
            brightness: typeof r.brightness === 'number' ? r.brightness : undefined,
            childNum: typeof r.child_num === 'number' ? r.child_num : undefined,
            raw: r,
        };
    }

    async setDeviceInfo(params: Record<string, any>): Promise<void> {
        await this.request({ method: 'set_device_info', params });
    }

    async getLedInfo(): Promise<KlapLedInfo | undefined> {
        try {
            const resp = await this.request({ method: 'get_led_info' });
            const r = resp?.result;
            if (!r || typeof r !== 'object') return undefined;
            return {
                ledStatus: typeof r.led_status === 'boolean' ? r.led_status : undefined,
                ledRule: typeof r.led_rule === 'string' ? r.led_rule : undefined,
            };
        } catch (e) {
            if (e instanceof KlapProtocolError) return undefined;
            throw e;
        }
    }

    async setLedEnabled(enabled: boolean): Promise<void> {
        await this.request({
            method: 'set_led_info',
            params: { led_rule: enabled ? 'always' : 'never' },
        });
    }

    async getChildDeviceList(): Promise<KlapChildDeviceInfo[]> {
        try {
            const resp = await this.request({ method: 'get_child_device_list' });
            const list = resp?.result?.child_device_list;
            if (!Array.isArray(list)) return [];
            return list
                .filter((c: any) => c && typeof c.device_id === 'string')
                .map((c: any, idx: number) => ({
                    deviceId: c.device_id,
                    position: typeof c.position === 'number' ? c.position : idx,
                    nickname: decodeKlapNickname(c.nickname) || `Outlet ${idx + 1}`,
                    deviceOn: !!c.device_on,
                    model: typeof c.model === 'string' ? c.model : undefined,
                    raw: c,
                }))
                .sort((a, b) => a.position - b.position);
        } catch (e) {
            if (e instanceof KlapProtocolError) return [];
            throw e;
        }
    }

    async setChildDeviceInfo(childDeviceId: string, params: Record<string, any>): Promise<void> {
        const resp = await this.request({
            method: 'control_child',
            params: {
                device_id: childDeviceId,
                requestData: {
                    method: 'set_device_info',
                    params,
                },
            },
        });
        const innerCode = resp?.result?.responseData?.error_code;
        if (typeof innerCode === 'number' && innerCode !== 0) {
            throw new KlapProtocolError(innerCode);
        }
    }
}

function postRawHandshake1(
    device: KlapDiscoveredDevice,
    localSeed: Buffer,
    timeoutMs: number,
): Promise<KlapHttpResponse> {
    const port = device.encryptScheme?.httpPort || KLAP_DEFAULT_HTTP_PORT;
    const useHttps = !!device.encryptScheme?.isSupportHttps && port === 443;

    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error, res?: KlapHttpResponse) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) {
                try {
                    req.destroy();
                } catch {}
                reject(err);
            } else {
                resolve(res!);
            }
        };

        const options: https.RequestOptions = {
            host: device.address,
            port,
            method: 'POST',
            path: '/app/handshake1',
            headers: {
                Host: port === 80 || port === 443 ? device.address : `${device.address}:${port}`,
                'Content-Type': 'application/octet-stream',
                'Content-Length': localSeed.length,
                Connection: 'close',
            },
            ...(useHttps ? { rejectUnauthorized: false } : {}),
        };

        const transport = useHttps ? https : http;
        const req = transport.request(options, res => {
            const chunks: Buffer[] = [];
            let total = 0;
            const { sessionId, timeoutSec } = parseSessionCookie(res.headers);

            res.on('data', (chunk: Buffer) => {
                if (settled) return;
                total += chunk.length;
                if (total > MAX_HTTP_RESPONSE_BYTES) {
                    finish(new Error(`response exceeds ${MAX_HTTP_RESPONSE_BYTES} bytes`));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                finish(undefined, {
                    statusCode: res.statusCode ?? 0,
                    body: Buffer.concat(chunks, total),
                    sessionId,
                    timeoutSec,
                });
            });
            res.on('error', e => finish(e));
        });

        const timer = setTimeout(() => finish(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
        req.on('error', e => finish(e));
        req.end(localSeed);
    });
}

async function runSeedProbe(
    device: KlapDiscoveredDevice,
    candidates: readonly KlapCredentialCandidate[],
    timeoutMs: number,
): Promise<KlapSeedProbeResult> {
    const localSeed = crypto.randomBytes(16);
    try {
        const res = await postRawHandshake1(device, localSeed, timeoutMs);
        if (res.statusCode !== 200 || res.body.length !== 48) {
            return {
                ok: false,
                statusCode: res.statusCode,
                responseBytes: res.body.length,
                hasSessionCookie: !!res.sessionId,
                defaultCredsAccepted: false,
                bodyPreview: formatBodyPreview(res.body),
            };
        }

        const remoteSeed = res.body.subarray(0, 16);
        const serverHash = res.body.subarray(16, 48);
        const versions: ('v1' | 'v2')[] = device.encryptScheme?.lv === 1 ? ['v1', 'v2'] : ['v2', 'v1'];

        for (const version of versions) {
            for (const cand of candidates) {
                const expected =
                    version === 'v2'
                        ? klapV2ServerHash(localSeed, remoteSeed, klapAuthHashV2(cand.username, cand.password))
                        : klapV1ServerHash(localSeed, klapAuthHashV1(cand.username, cand.password));
                if (crypto.timingSafeEqual(expected, serverHash)) {
                    return {
                        ok: true,
                        statusCode: res.statusCode,
                        responseBytes: res.body.length,
                        hasSessionCookie: !!res.sessionId,
                        matchedAuth: {
                            label: cand.label,
                            username: cand.username,
                            password: cand.password,
                            version,
                            isFactoryDefault: !!cand.isFactoryDefault,
                        },
                        defaultCredsAccepted: !!cand.isFactoryDefault,
                    };
                }
            }
        }

        return {
            ok: true,
            statusCode: res.statusCode,
            responseBytes: res.body.length,
            hasSessionCookie: !!res.sessionId,
            defaultCredsAccepted: false,
        };
    } catch (e) {
        return {
            ok: false,
            defaultCredsAccepted: false,
            error: (e as Error).message || String(e),
        };
    }
}

// Lightweight one-shot KLAP handshake1 probe for a known host:port, used when a TPAP device
// stops speaking TPAP (e.g. Third-Party Compatibility toggled on) and may have switched to KLAP.
export function probeKlapHandshake1(
    host: string,
    port: number = KLAP_DEFAULT_HTTP_PORT,
    extraCandidates: readonly KlapCredentialCandidate[] = [],
    timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<KlapSeedProbeResult> {
    const device: KlapDiscoveredDevice = {
        address: host,
        deviceId: host,
        deviceModel: '',
        modelName: '',
        deviceType: '',
        mac: '',
        owner: '',
        encryptScheme: { encryptType: 'KLAP', httpPort: port, lv: 2 },
        isKlap: true,
        isTpap: false,
    };
    return runSeedProbe(device, [...extraCandidates, ...DEFAULT_CREDENTIAL_CANDIDATES], timeoutMs);
}

function matchOwnerHash(owner: string, candidates: readonly KlapCredentialCandidate[]): string | undefined {
    const normalized = owner.trim().toLowerCase();
    if (!normalized) return undefined;
    for (const cand of candidates) {
        if (md5(Buffer.from(cand.username, 'utf8')).toString('hex') === normalized) return cand.label;
    }
    return undefined;
}

export async function probeKlapDevice(
    device: KlapDiscoveredDevice,
    extraCandidates: readonly KlapCredentialCandidate[] = [],
    timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<KlapProbeReport> {
    const candidates = [...DEFAULT_CREDENTIAL_CANDIDATES, ...extraCandidates];
    const ownerMatches = matchOwnerHash(device.owner, candidates);

    if (device.isTpap) {
        return probeTpapDevice(device, extraCandidates, ownerMatches, timeoutMs);
    }

    if (!device.isKlap) {
        return { device, transport: 'unknown', ownerMatches };
    }

    const seedProbe = await runSeedProbe(device, candidates, timeoutMs);
    if (!seedProbe.matchedAuth) {
        return { device, transport: 'klap', ownerMatches, seedProbe };
    }

    // Complete handshake2 + get_device_info so discovery knows the device's real nickname,
    // firmware, hardware revision, dimmer capability, and multi-outlet children.
    const client = new KlapClient({
        host: device.address,
        port: device.encryptScheme?.httpPort,
        username: seedProbe.matchedAuth.username,
        password: seedProbe.matchedAuth.password,
        version: seedProbe.matchedAuth.version === 'v1' ? 'v1' : 'v2',
        useHttps: device.encryptScheme?.isSupportHttps,
        timeoutMs,
    });
    try {
        const deviceInfo = await client.getDeviceInfo();
        const mayHaveChildren =
            (deviceInfo.childNum ?? 0) > 0 ||
            /PLUG/i.test(device.deviceType || deviceInfo.type || '') ||
            /^EP40M/i.test(device.deviceModel || device.modelName);
        const children = mayHaveChildren ? await client.getChildDeviceList() : undefined;
        return {
            device,
            transport: 'klap',
            ownerMatches,
            seedProbe,
            deviceInfo,
            children: children?.length ? children : undefined,
        };
    } catch (e) {
        return {
            device,
            transport: 'klap',
            ownerMatches,
            seedProbe,
            infoError: (e as Error).message || String(e),
        };
    } finally {
        client.destroy();
    }
}

export async function probeKlapDevices(
    devices: readonly KlapDiscoveredDevice[],
    extraCandidates: readonly KlapCredentialCandidate[] = [],
    concurrency: number = 4,
): Promise<KlapProbeReport[]> {
    if (!devices.length) return [];
    const results: KlapProbeReport[] = new Array(devices.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, devices.length) }, async () => {
        while (next < devices.length) {
            const idx = next++;
            results[idx] = await probeKlapDevice(devices[idx], extraCandidates);
        }
    });
    await Promise.all(workers);
    return results;
}

export function formatKlapSeedSummary(probe: KlapSeedProbeResult | undefined): string {
    if (!probe) return 'skipped';
    if (probe.error) return `err: ${probe.error}`;
    if (probe.ok) {
        if (probe.matchedAuth) {
            if (probe.matchedAuth.version === 'tpap') {
                return `MATCH ${probe.matchedAuth.label} (tpap)`;
            }
            const cookie = probe.hasSessionCookie ? 'cookie' : 'no-cookie';
            return `MATCH ${probe.matchedAuth.label} (${probe.matchedAuth.version}, ${cookie})`;
        }
        const cookie = probe.hasSessionCookie ? 'cookie' : 'no-cookie';
        return `48B (${cookie}), no cred match`;
    }
    return `HTTP ${probe.statusCode} (${probe.responseBytes}B: ${probe.bodyPreview || ''})`;
}

export function formatKlapScheme(device: KlapDiscoveredDevice): string {
    const s = device.encryptScheme;
    if (!s) return 'none';
    const parts: string[] = [s.encryptType || '(unnamed)'];
    if (s.lv !== undefined) parts.push(`lv=${s.lv}`);
    if (s.httpPort !== undefined) parts.push(`port=${s.httpPort}`);
    if (s.isSupportHttps) parts.push('https');
    return parts.join('/');
}

export function formatKlapProbeLog(report: KlapProbeReport): string {
    const d = report.device;
    const model = d.deviceModel || d.modelName || d.deviceType || 'unknown';
    const parts = [
        `${model} @ ${d.address}`,
        `mac=${d.mac || '?'}`,
        `id=${d.deviceId}`,
        `scheme=${formatKlapScheme(d)}`,
        `factory_default=${d.factoryDefault ?? '?'}`,
    ];
    if (report.tpapPake?.length) parts.push(`pake=[${report.tpapPake.join(',')}]`);
    if (report.ownerMatches) parts.push(`owner=${report.ownerMatches}`);
    else if (d.owner) parts.push(`owner=${d.owner.slice(0, 8)}...`);

    if (report.alreadyAdopted) {
        parts.push('already adopted (probe skipped)');
    } else if (report.listedUnderLegacy) {
        parts.push('listed under UDP 9999 (probe skipped)');
    } else if (report.transport === 'unknown') {
        parts.push('unsupported scheme (skipped)');
    } else {
        if (report.seedProbe) parts.push(`auth=[${formatKlapSeedSummary(report.seedProbe)}]`);
        else if (report.transport === 'tpap') parts.push('auth=[credentials required]');
        if (report.deviceInfo) {
            const infoBits: string[] = [];
            if (report.deviceInfo.nickname) infoBits.push(`name="${report.deviceInfo.nickname}"`);
            if (report.deviceInfo.fwVer) infoBits.push(`fw=${report.deviceInfo.fwVer}`);
            if (report.deviceInfo.hwVer) infoBits.push(`hw=${report.deviceInfo.hwVer}`);
            if (typeof report.deviceInfo.brightness === 'number') {
                infoBits.push(`brightness=${report.deviceInfo.brightness}`);
            }
            if (report.children?.length) infoBits.push(`children=${report.children.length}`);
            if (infoBits.length) parts.push(`info=[${infoBits.join(', ')}]`);
        } else if (report.infoError) {
            parts.push(`info-err=[${report.infoError}]`);
        }
    }
    return `kasa smart device: ${parts.join(' | ')}`;
}
