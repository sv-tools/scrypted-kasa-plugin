import crypto from 'crypto';
import http from 'http';
import https from 'https';
import { xorDecryptInPlace } from './cipher';
import type {
    KlapChildDeviceInfo,
    KlapCredentialCandidate,
    KlapDeviceInfo,
    KlapDiscoveredDevice,
    KlapLedInfo,
    KlapMatchedAuth,
    KlapProbeReport,
    SmartDeviceClient,
} from './klap';
import { decodeKlapNickname, KLAP_DEFAULT_HTTP_PORT, KlapAuthError, KlapProtocolError } from './klap';

// Newer Matter-era Kasa firmware (e.g. KS205 / EP40M 1.4.0+) replaces KLAP with TPAP:
//   1. POST /          {"method":"login","params":{"sub_method":"discover"}}
//   2. POST /          {"method":"login","params":{"sub_method":"pake_register", ...}}
//   3. POST /          {"method":"login","params":{"sub_method":"pake_share", ...}}
//   4. POST /stok=<s>/ds  u32be(seq) || AEAD(JSON, nonce=baseNonce[0..8]||u32be(seq))
//
// Authentication uses RFC 9383 SPAKE2+ over NIST P-256. Unbound/Matter-only devices advertise
// pake:[0] ("default_userpw"), whose passcode is derived from the device's MAC address; cloud-
// bound devices advertise pake:[2] ("userpw") and authenticate with the Kasa account credentials.

const REQUEST_TIMEOUT_MS = 5000;
const PROBE_TIMEOUT_MS = 4000;
const MAX_HTTP_RESPONSE_BYTES = 256 * 1024;
const MAX_PBKDF2_ITERATIONS = 100_000;
const TAG_LEN = 16;
const NONCE_LEN = 12;

// NIST P-256 curve parameters (FIPS 186-4 / SEC 2).
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const A = P - 3n;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;

type EcPoint = readonly [bigint, bigint] | null;

const mod = (x: bigint, m: bigint = P): bigint => ((x % m) + m) % m;

function modPow(base: bigint, exp: bigint, m: bigint = P): bigint {
    let result = 1n;
    let b = mod(base, m);
    let e = exp;
    while (e > 0n) {
        if (e & 1n) result = (result * b) % m;
        e >>= 1n;
        b = (b * b) % m;
    }
    return result;
}

function modInv(a: bigint, m: bigint = P): bigint {
    return modPow(a, m - 2n, m);
}

function ptAdd(p1: EcPoint, p2: EcPoint): EcPoint {
    if (!p1) return p2;
    if (!p2) return p1;
    const [x1, y1] = p1;
    const [x2, y2] = p2;
    if (x1 === x2) {
        if (mod(y1 + y2) === 0n) return null;
        const lam = mod((3n * x1 * x1 + A) * modInv(2n * y1));
        const x3 = mod(lam * lam - 2n * x1);
        const y3 = mod(lam * (x1 - x3) - y1);
        return [x3, y3];
    }
    const lam = mod((y2 - y1) * modInv(x2 - x1));
    const x3 = mod(lam * lam - x1 - x2);
    const y3 = mod(lam * (x1 - x3) - y1);
    return [x3, y3];
}

function ptNeg(pt: EcPoint): EcPoint {
    return pt ? [pt[0], mod(-pt[1])] : null;
}

function ptMul(k: bigint, pt: EcPoint): EcPoint {
    let res: EcPoint = null;
    let addend = pt;
    let s = mod(k, N);
    while (s > 0n) {
        if (s & 1n) res = ptAdd(res, addend);
        addend = ptAdd(addend, addend);
        s >>= 1n;
    }
    return res;
}

function bufToBigInt(buf: Buffer): bigint {
    return BigInt('0x' + (buf.toString('hex') || '0'));
}

function bigIntToBuf32(n: bigint): Buffer {
    return Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
}

function decodePoint(sec1: Buffer): readonly [bigint, bigint] {
    if (sec1[0] === 0x04 && sec1.length === 65) {
        const x = bufToBigInt(sec1.subarray(1, 33));
        const y = bufToBigInt(sec1.subarray(33, 65));
        if (x >= P || y >= P || mod(y * y) !== mod(x * x * x + A * x + B)) {
            throw new Error('Invalid P-256 point: not on curve');
        }
        return [x, y];
    }
    if ((sec1[0] === 0x02 || sec1[0] === 0x03) && sec1.length === 33) {
        const x = bufToBigInt(sec1.subarray(1, 33));
        if (x >= P) throw new Error('Invalid P-256 point: x out of range');
        const rhs = mod(x * x * x + A * x + B);
        // P === 3 (mod 4), so sqrt(rhs) = rhs^((P + 1) / 4) mod P.
        let y = modPow(rhs, (P + 1n) / 4n);
        if (mod(y * y) !== rhs) throw new Error('Invalid P-256 point: not on curve');
        if (((y & 1n) === 1n) !== (sec1[0] === 0x03)) y = mod(-y);
        return [x, y];
    }
    throw new Error('Invalid P-256 SEC1 point encoding');
}

function encodePoint(pt: EcPoint): Buffer {
    if (!pt) throw new Error('Cannot encode point at infinity');
    return Buffer.concat([Buffer.from([0x04]), bigIntToBuf32(pt[0]), bigIntToBuf32(pt[1])]);
}

const G: readonly [bigint, bigint] = [GX, GY];
// Standard RFC 9383 SPAKE2+ P-256 M and N generator points.
const PT_M = decodePoint(Buffer.from('02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f', 'hex'));
const PT_N = decodePoint(Buffer.from('03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49', 'hex'));
const M_ENC = encodePoint(PT_M);
const N_ENC = encodePoint(PT_N);
const PAKE_CTX = Buffer.from('PAKE V1', 'utf8');

type TpapCipherId = 'aes_128_ccm' | 'aes_256_ccm' | 'chacha20_poly1305';

const CIPHER_LABELS: Record<
    TpapCipherId,
    { keySalt: Buffer; keyInfo: Buffer; ivSalt: Buffer; ivInfo: Buffer; keyLen: number; nodeAlg: string }
> = {
    aes_128_ccm: {
        keySalt: Buffer.from('tp-kdf-salt-aes128-key'),
        keyInfo: Buffer.from('tp-kdf-info-aes128-key'),
        ivSalt: Buffer.from('tp-kdf-salt-aes128-iv'),
        ivInfo: Buffer.from('tp-kdf-info-aes128-iv'),
        keyLen: 16,
        nodeAlg: 'aes-128-ccm',
    },
    aes_256_ccm: {
        keySalt: Buffer.from('tp-kdf-salt-aes256-key'),
        keyInfo: Buffer.from('tp-kdf-info-aes256-key'),
        ivSalt: Buffer.from('tp-kdf-salt-aes256-iv'),
        ivInfo: Buffer.from('tp-kdf-info-aes256-iv'),
        keyLen: 32,
        nodeAlg: 'aes-256-ccm',
    },
    chacha20_poly1305: {
        keySalt: Buffer.from('tp-kdf-salt-chacha20-key'),
        keyInfo: Buffer.from('tp-kdf-info-chacha20-key'),
        ivSalt: Buffer.from('tp-kdf-salt-chacha20-iv'),
        ivInfo: Buffer.from('tp-kdf-info-chacha20-iv'),
        keyLen: 32,
        nodeAlg: 'chacha20-poly1305',
    },
};

// Error codes returned in plaintext JSON on /stok=.../ds when the session expired or was dropped.
// -60208 is returned by 2.4.x cameras when a TPAP session/auth check fails.
const SESSION_EXPIRED_CODES = new Set([9999, -40401, -40413, 1002, -2203, -60208]);
// Error codes during SPAKE2+ handshake that indicate rejected credentials or device lockout
// (as opposed to transient busy/reboot responses).
const TPAP_CREDENTIAL_ERROR_CODES = new Set([-2203, -2204, -1501, 1111, -1005, 1100, 1003, -40412, -60208]);

const DEFAULT_PASSCODE_SEED = Buffer.from('GqY5o136oa4i6VprTlMW2DpVXxmfW8', 'utf8');
const DEFAULT_PASSCODE_SALT = Buffer.from('tp-kdf-salt-default-passcode', 'utf8');
const DEFAULT_PASSCODE_INFO = Buffer.from('tp-kdf-info-default-passcode', 'utf8');

// Factory default passcode used by TPAP devices advertising pake:[0] ("default_userpw"):
// HKDF-SHA256(seed || mac[3..6] || mac[0..3], salt, info, 32) formatted as uppercase hex.
export function deriveTpapDefaultPasscode(mac: string): string {
    const clean = mac.replace(/[:-]/g, '').trim();
    const macBytes = Buffer.from(clean, 'hex');
    if (macBytes.length < 6) {
        throw new KlapAuthError(`Invalid MAC "${mac}" for TPAP default passcode derivation`);
    }
    const ikm = Buffer.concat([DEFAULT_PASSCODE_SEED, macBytes.subarray(3, 6), macBytes.subarray(0, 3)]);
    return Buffer.from(crypto.hkdfSync('sha256', ikm, DEFAULT_PASSCODE_SALT, DEFAULT_PASSCODE_INFO, 32))
        .toString('hex')
        .toUpperCase();
}

function md5Hex(s: string): string {
    return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

function sha1Hex(s: string): string {
    return crypto.createHash('sha1').update(s, 'utf8').digest('hex');
}

function sha256HexUpper(s: string): string {
    return crypto.createHash('sha256').update(s, 'utf8').digest('hex').toUpperCase();
}

function l8(buf: Buffer): Buffer {
    const len = Buffer.allocUnsafe(8);
    len.writeBigUInt64LE(BigInt(buf.length));
    return Buffer.concat([len, buf]);
}

// TP-Link's SPAKE2+ implementation encodes w with a leading 0x00 only when the minimal big-endian
// byte length is odd and the high bit is set (matching Java/OpenSSL BigInteger quirks).
function encodeW(w: bigint): Buffer {
    let hex = w.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    const u = Buffer.from(hex, 'hex');
    return u.length % 2 !== 0 && (u[0] & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), u]) : u;
}

const MD5_CRYPT_ALPHABET = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

// Standard crypt(3) "$1$" MD5-crypt, used by TPAP devices (e.g. EC71 2.4.3) that send
// extra_crypt { type: "password_shadow", params: { passwd_id: 1, passwd_prefix: "$1$<salt>$" } }.
export function md5Crypt(password: string, salt: string): string {
    const pw = Buffer.from(password, 'utf8');
    const saltBuf = Buffer.from(salt.slice(0, 8), 'utf8');
    const md5 = (buf: Buffer) => crypto.createHash('md5').update(buf).digest();

    const alt = md5(Buffer.concat([pw, saltBuf, pw]));
    const initParts: Buffer[] = [pw, Buffer.from('$1$', 'utf8'), saltBuf];
    let n = pw.length;
    while (n > 16) {
        initParts.push(alt);
        n -= 16;
    }
    if (n > 0) initParts.push(alt.subarray(0, n));

    n = pw.length;
    const zeroByte = Buffer.from([0]);
    const firstPwByte = pw.length > 0 ? pw.subarray(0, 1) : zeroByte;
    while (n > 0) {
        initParts.push(n & 1 ? zeroByte : firstPwByte);
        n >>= 1;
    }

    let d = md5(Buffer.concat(initParts));
    for (let i = 0; i < 1000; i++) {
        const parts: Buffer[] = [i & 1 ? pw : d];
        if (i % 3 !== 0) parts.push(saltBuf);
        if (i % 7 !== 0) parts.push(pw);
        parts.push(i & 1 ? d : pw);
        d = md5(Buffer.concat(parts));
    }

    const encodeTriplet = (a: number, b: number, c: number): string => {
        const v = (d[a] << 16) | (d[b] << 8) | d[c];
        return (
            MD5_CRYPT_ALPHABET[v & 63] +
            MD5_CRYPT_ALPHABET[(v >> 6) & 63] +
            MD5_CRYPT_ALPHABET[(v >> 12) & 63] +
            MD5_CRYPT_ALPHABET[(v >> 18) & 63]
        );
    };

    const encoded =
        encodeTriplet(0, 6, 12) +
        encodeTriplet(1, 7, 13) +
        encodeTriplet(2, 8, 14) +
        encodeTriplet(3, 9, 15) +
        encodeTriplet(4, 10, 5) +
        MD5_CRYPT_ALPHABET[d[11] & 63] +
        MD5_CRYPT_ALPHABET[(d[11] >> 6) & 63];

    return `$1$${saltBuf.toString('utf8')}$${encoded}`;
}

function buildTpapCred(extra: Record<string, any> | undefined, user: string, pw: string, mac12: string): string {
    if (!extra || !extra.type) return user ? `${user}/${pw}` : pw;
    const kind = String(extra.type).toLowerCase();
    const p = (extra.params && typeof extra.params === 'object' ? extra.params : {}) as Record<string, any>;
    if (kind === 'password_shadow') {
        const pid = Number(p.passwd_id ?? 0);
        if (pid === 1) {
            const prefix = String(p.passwd_prefix || '');
            if (prefix.startsWith('$1$')) {
                const salt = prefix.slice(3).split('$')[0].slice(0, 8);
                return md5Crypt(pw, salt);
            }
            return pw;
        }
        if (pid === 2) return sha1Hex(pw);
        if (pid === 3 && user && mac12.length === 12) {
            const mac = mac12.match(/.{2}/g)!.join(':').toUpperCase();
            return sha1Hex(`${md5Hex(user)}_${mac}`);
        }
        return pw;
    }
    if (kind === 'password_sha_with_salt') {
        const name = Number(p.sha_name ?? -1) === 0 ? 'admin' : 'user';
        try {
            const salt = Buffer.from(String(p.sha_salt || ''), 'base64').toString('utf8');
            return crypto
                .createHash('sha256')
                .update(name + salt + pw, 'utf8')
                .digest('hex');
        } catch {
            return pw;
        }
    }
    return user ? `${user}/${pw}` : pw;
}

function extractTpapErrorCode(obj: any): number {
    if (!obj || typeof obj !== 'object') return 0;
    if (typeof obj.error_code === 'number') return obj.error_code;
    if (typeof obj.err_code === 'number') return obj.err_code;
    return 0;
}

function formatTpapErrorDetail(obj: any): string {
    const info = obj?.error_info && typeof obj.error_info === 'object' ? obj.error_info : undefined;
    const parts: string[] = [];
    if (typeof obj?.err_msg === 'string' && obj.err_msg.trim()) parts.push(obj.err_msg.trim());
    if (info) {
        if (info.remainAttempts !== undefined) parts.push(`attempts left: ${info.remainAttempts}`);
        if (info.lockedMinute !== undefined) parts.push(`locked minutes: ${info.lockedMinute}`);
    }
    return parts.length ? ` (${parts.join(', ')})` : '';
}

export interface TpapDiscoverInfo {
    mac: string;
    pake: number[];
    tls: number;
    port: number;
    userHashType: number;
}

interface TpapSession {
    stok: string;
    seq: number;
    expiresAt: number;
    cipherId: TpapCipherId;
    key: Buffer;
    baseNonce: Buffer;
}

export interface TpapClientOptions {
    host: string;
    port?: number;
    username?: string;
    password?: string;
    useHttps?: boolean;
    timeoutMs?: number;
    // Camera 2.4.x TPAP mode (EC70/EC71/KD110 over HTTPS :10443):
    //   - passcode is lowercase md5_hex(password) (or md5_crypt of that for password_shadow/1),
    //     without a username prefix;
    //   - closes TCP connections between requests (cameras drop keep-alive sockets mid-handshake);
    //   - ignores bogus discover ports (observed 299160 on EC71 2.4.3);
    //   - decrypted /stok=.../ds responses may still be LINKIE-encoded (base64(xor_ab(json))).
    cameraMode?: boolean;
}

// Persistent TPAP (SPAKE2+ + AEAD) client for a single device, implementing the exact same
// SmartDeviceClient surface as KlapClient so all SMART plug/switch/dimmer classes can use
// either transport transparently. Also supports 2.4.x camera TPAP when cameraMode is enabled.
export class TpapClient implements SmartDeviceClient {
    private readonly host: string;
    private port: number;
    private readonly username: string;
    private readonly password: string;
    private useHttps: boolean;
    private readonly cameraMode: boolean;
    private readonly timeoutMs: number;
    private agent: http.Agent;
    private session?: TpapSession;
    private authFailed?: KlapAuthError;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(options: TpapClientOptions) {
        this.host = options.host;
        this.port = options.port || KLAP_DEFAULT_HTTP_PORT;
        this.username = options.username || '';
        this.password = options.password || '';
        this.cameraMode = !!options.cameraMode;
        this.useHttps = this.cameraMode ? options.useHttps !== false : !!options.useHttps && this.port === 443;
        this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
        this.agent = this.createAgent();
    }

    private createAgent(): http.Agent {
        return this.useHttps
            ? new https.Agent({
                  // 2.4.x cameras drop kept-alive connections on :10443 between login steps and /ds.
                  keepAlive: !this.cameraMode,
                  maxSockets: 1,
                  rejectUnauthorized: false,
                  ...(this.cameraMode ? { ciphers: 'DEFAULT:@SECLEVEL=0' } : {}),
              })
            : new http.Agent({ keepAlive: true, maxSockets: 1 });
    }

    destroy(): void {
        this.session = undefined;
        this.agent.destroy();
    }

    private httpPost(path: string, body: Buffer, binary: boolean): Promise<{ statusCode: number; body: Buffer }> {
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (err?: Error, res?: { statusCode: number; body: Buffer }) => {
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
                host: this.host,
                port: this.port,
                method: 'POST',
                path,
                headers: {
                    Host: this.port === 80 || this.port === 443 ? this.host : `${this.host}:${this.port}`,
                    'Content-Type': binary ? 'application/octet-stream' : 'application/json',
                    'Content-Length': body.length,
                    Accept: '*/*',
                    Connection: this.cameraMode ? 'close' : 'keep-alive',
                },
                agent: this.agent,
            };

            const transport = this.useHttps ? https : http;
            const req = transport.request(options, res => {
                const chunks: Buffer[] = [];
                let total = 0;
                res.on('data', (chunk: Buffer) => {
                    if (settled) return;
                    total += chunk.length;
                    if (total > MAX_HTTP_RESPONSE_BYTES) {
                        finish(new Error(`TPAP response exceeds ${MAX_HTTP_RESPONSE_BYTES} bytes`));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('end', () => {
                    finish(undefined, {
                        statusCode: res.statusCode ?? 0,
                        body: Buffer.concat(chunks, total),
                    });
                });
                res.on('error', e => finish(e));
            });

            const timer = setTimeout(
                () => finish(new Error(`TPAP request ${path} timeout after ${this.timeoutMs}ms`)),
                this.timeoutMs,
            );
            req.on('error', e => finish(e));
            req.end(body);
        });
    }

    private async postJson(path: string, payload: Record<string, any>): Promise<any> {
        const res = await this.httpPost(path, Buffer.from(JSON.stringify(payload), 'utf8'), false);
        if (res.statusCode !== 200) {
            // 2.4.x cameras may return HTTP 401 with a JSON error body containing err_code and
            // lockout error_info; surface that cleanly so handshake() latches credential failures.
            if (res.body.length > 0 && res.body[0] === 0x7b) {
                try {
                    const parsed = JSON.parse(res.body.toString('utf8'));
                    const code = extractTpapErrorCode(parsed);
                    if (code !== 0 || parsed?.error_info) {
                        const detail = formatTpapErrorDetail(parsed);
                        if (TPAP_CREDENTIAL_ERROR_CODES.has(code) || parsed?.error_info) {
                            throw new KlapAuthError(
                                `TPAP ${path} failed: HTTP ${res.statusCode}, error ${code}${detail}`,
                            );
                        }
                        throw new KlapProtocolError(
                            code,
                            `TPAP ${path} failed: HTTP ${res.statusCode}, error ${code}${detail}`,
                        );
                    }
                } catch (e) {
                    if (e instanceof KlapAuthError || e instanceof KlapProtocolError) throw e;
                }
            }
            throw new Error(`TPAP ${path} failed: HTTP ${res.statusCode}`);
        }
        return JSON.parse(res.body.toString('utf8'));
    }

    async discoverInfo(): Promise<TpapDiscoverInfo> {
        const resp = await this.postJson('/', { method: 'login', params: { sub_method: 'discover' } });
        const errCode = extractTpapErrorCode(resp);
        if (errCode) {
            throw new KlapProtocolError(errCode, `TPAP discover failed (error_code=${errCode})`);
        }
        const r = resp?.result || {};
        const tpap = r.tpap && typeof r.tpap === 'object' ? r.tpap : {};
        const pake = Array.isArray(tpap.pake) ? tpap.pake.map(Number).filter(Number.isFinite) : [];
        const rawPort = Number(tpap.port);
        // EC71 2.4.3 reports an out-of-range port (e.g. 299160) in discover; ignore invalid values.
        const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : this.port;
        return {
            mac: String(r.mac || '').replace(/[:-]/g, ''),
            pake,
            tls: Number(tpap.tls ?? 0),
            port,
            userHashType: Number(tpap.user_hash_type ?? r.user_hash_type ?? 0),
        };
    }

    private async handshake(): Promise<TpapSession> {
        const info = await this.discoverInfo();
        // Switch transport/port if a non-camera device's discover reply specifies a different port.
        if (!this.cameraMode) {
            const wantHttps = info.tls !== 0;
            if (info.port !== this.port || wantHttps !== this.useHttps) {
                this.port = info.port;
                this.useHttps = wantHttps;
                this.agent.destroy();
                this.agent = this.createAgent();
            }
        }

        const ptype = this.cameraMode
            ? info.pake.includes(2)
                ? 'userpw'
                : info.pake.includes(3)
                  ? 'shared_token'
                  : 'userpw'
            : info.pake.includes(0)
              ? 'default_userpw'
              : info.pake.includes(2)
                ? 'userpw'
                : info.pake.includes(3)
                  ? 'shared_token'
                  : 'default_userpw';

        // Validate required credentials before sending pake_register so a missing password
        // never contacts the device or risks counting toward the 15-attempt PAKE lockout.
        if (this.cameraMode) {
            if (!this.password) throw new KlapAuthError('TPAP camera login requires Kasa account password');
        } else {
            if (ptype === 'userpw' && (!this.username || !this.password)) {
                throw new KlapAuthError('TPAP userpw requires Kasa account email and password');
            }
            if (ptype === 'shared_token' && !this.password) {
                throw new KlapAuthError('TPAP shared_token requires password');
            }
        }

        const userRand = crypto.randomBytes(32);
        const loginUser = info.userHashType === 1 ? sha256HexUpper('admin') : md5Hex('admin');

        const regParams: Record<string, any> = {
            sub_method: 'pake_register',
            username: loginUser,
            user_random: userRand.toString('base64'),
            cipher_suites: [1],
            encryption: ['aes_128_ccm', 'chacha20_poly1305', 'aes_256_ccm'],
            passcode_type: ptype,
        };
        if (!this.cameraMode) regParams.stok = null;

        const reg = await this.postJson('/', {
            method: 'login',
            params: regParams,
        });
        const regErr = extractTpapErrorCode(reg);
        if (regErr) {
            const detail = formatTpapErrorDetail(reg);
            if (TPAP_CREDENTIAL_ERROR_CODES.has(regErr) || reg?.error_info) {
                throw new KlapAuthError(`TPAP pake_register failed: error_code=${regErr}${detail}`);
            }
            throw new KlapProtocolError(regErr, `TPAP pake_register failed: error_code=${regErr}${detail}`);
        }
        const r = reg?.result || {};
        const iters = Number(r.iterations || 10000);
        if (iters <= 0 || iters > MAX_PBKDF2_ITERATIONS) {
            throw new Error(`TPAP pake_register returned invalid iterations (${iters})`);
        }
        const rawCipher = String(r.encryption || 'aes_128_ccm')
            .toLowerCase()
            .replace(/-/g, '_');
        if (!(rawCipher in CIPHER_LABELS)) {
            throw new Error(`TPAP unsupported cipher: ${rawCipher}`);
        }
        const cipherId = rawCipher as TpapCipherId;
        const suite = Number(r.cipher_suites || 1);
        const hashAlg = [2, 4, 5, 7, 9].includes(suite) ? 'sha512' : 'sha256';
        const dlen = hashAlg === 'sha512' ? 64 : 32;

        let cred: string;
        if (this.cameraMode) {
            // Camera SPAKE2+ passcode is lowercase md5_hex(password) with no username prefix
            // (or md5_crypt of that when extra_crypt specifies password_shadow passwd_id=1).
            cred = buildTpapCred(r.extra_crypt, '', md5Hex(this.password), info.mac);
        } else if (ptype === 'default_userpw') {
            cred = deriveTpapDefaultPasscode(info.mac);
        } else if (ptype === 'shared_token') {
            cred = md5Hex(this.password);
        } else {
            cred = buildTpapCred(r.extra_crypt, this.username, this.password, info.mac);
        }

        const salt = Buffer.from(String(r.dev_salt || ''), 'base64');
        const devRand = Buffer.from(String(r.dev_random || ''), 'base64');
        const devShareBuf = Buffer.from(String(r.dev_share || ''), 'base64');

        const iD = 40;
        const pbk = crypto.pbkdf2Sync(Buffer.from(cred, 'utf8'), salt, iters, 2 * iD, 'sha256');
        const w = mod(bufToBigInt(pbk.subarray(0, iD)), N);
        const h = mod(bufToBigInt(pbk.subarray(iD, 2 * iD)), N);
        const x = mod(bufToBigInt(crypto.randomBytes(32)), N - 1n) + 1n;

        const L = ptAdd(ptMul(x, G), ptMul(w, PT_M));
        const L_enc = encodePoint(L);
        const R = decodePoint(devShareBuf);
        const R_enc = encodePoint(R);
        const Rp = ptAdd(R, ptNeg(ptMul(w, PT_N)));
        if (!Rp) throw new KlapAuthError('TPAP SPAKE2+ invalid peer share');
        const Z_enc = encodePoint(ptMul(x, Rp));
        const V_enc = encodePoint(ptMul(h, Rp));

        const hash = (buf: Buffer) => crypto.createHash(hashAlg).update(buf).digest();
        const ctx = hash(Buffer.concat([PAKE_CTX, userRand, devRand]));
        const trans = Buffer.concat([
            l8(ctx),
            l8(Buffer.alloc(0)),
            l8(Buffer.alloc(0)),
            l8(M_ENC),
            l8(N_ENC),
            l8(L_enc),
            l8(R_enc),
            l8(Z_enc),
            l8(V_enc),
            l8(encodeW(w)),
        ]);
        const T = hash(trans);

        const conf = Buffer.from(
            crypto.hkdfSync(hashAlg, T, Buffer.alloc(dlen), Buffer.from('ConfirmationKeys'), 2 * dlen),
        );
        const KcA = conf.subarray(0, dlen);
        const KcB = conf.subarray(dlen, 2 * dlen);
        const shared = Buffer.from(crypto.hkdfSync(hashAlg, T, Buffer.alloc(dlen), Buffer.from('SharedKey'), dlen));
        const uConf = crypto.createHmac(hashAlg, KcA).update(R_enc).digest();
        const eConf = crypto.createHmac(hashAlg, KcB).update(L_enc).digest();

        const share = await this.postJson('/', {
            method: 'login',
            params: {
                sub_method: 'pake_share',
                user_share: L_enc.toString('base64'),
                user_confirm: uConf.toString('base64'),
            },
        });
        const shareErr = extractTpapErrorCode(share);
        if (shareErr) {
            const detail = formatTpapErrorDetail(share);
            if (this.cameraMode || TPAP_CREDENTIAL_ERROR_CODES.has(shareErr) || share?.error_info) {
                throw new KlapAuthError(`TPAP pake_share failed: error_code=${shareErr}${detail}`);
            }
            throw new KlapProtocolError(shareErr, `TPAP pake_share failed: error_code=${shareErr}${detail}`);
        }
        const s = share?.result || {};
        const devConf = Buffer.from(String(s.dev_confirm || ''), 'base64');
        if (devConf.length !== eConf.length || !crypto.timingSafeEqual(devConf, eConf)) {
            throw new KlapAuthError('TPAP SPAKE2+ dev_confirm mismatch');
        }
        const stok = String(s.sessionId || s.stok || '');
        if (!stok) throw new Error('TPAP pake_share missing session token');

        const labels = CIPHER_LABELS[cipherId];
        const key = Buffer.from(crypto.hkdfSync(hashAlg, shared, labels.keySalt, labels.keyInfo, labels.keyLen));
        const baseNonce = Buffer.from(crypto.hkdfSync(hashAlg, shared, labels.ivSalt, labels.ivInfo, NONCE_LEN));
        const ttlSec = Math.max(60, Number(s.expired || 3600) - 60);

        const session: TpapSession = {
            stok,
            seq: Number(s.start_seq ?? 1) >>> 0,
            expiresAt: Date.now() + ttlSec * 1000,
            cipherId,
            key,
            baseNonce,
        };
        this.session = session;
        return session;
    }

    private makeNonce(baseNonce: Buffer, seq: number): Buffer {
        const out = Buffer.from(baseNonce);
        out.writeUInt32BE(seq >>> 0, 8);
        return out;
    }

    private encryptAead(session: TpapSession, seq: number, plaintext: Buffer): Buffer {
        const { nodeAlg } = CIPHER_LABELS[session.cipherId];
        const cipher = crypto.createCipheriv(
            nodeAlg as crypto.CipherCCMTypes,
            session.key,
            this.makeNonce(session.baseNonce, seq),
            { authTagLength: TAG_LEN },
        );
        const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        const tag = cipher.getAuthTag();
        const seqBuf = Buffer.allocUnsafe(4);
        seqBuf.writeUInt32BE(seq >>> 0, 0);
        return Buffer.concat([seqBuf, ct, tag]);
    }

    private decryptAead(session: TpapSession, expectedSeq: number, raw: Buffer): Buffer {
        if (raw.length < 4 + TAG_LEN) {
            const err = new Error(`TPAP response too short (${raw.length} bytes)`);
            (err as any).tpapRetryable = true;
            throw err;
        }
        const rseq = raw.readUInt32BE(0);
        if (rseq !== expectedSeq) {
            const err = new Error(`TPAP response sequence mismatch (expected ${expectedSeq}, got ${rseq})`);
            (err as any).tpapRetryable = true;
            throw err;
        }
        const ct = raw.subarray(4, raw.length - TAG_LEN);
        const tag = raw.subarray(raw.length - TAG_LEN);
        const { nodeAlg } = CIPHER_LABELS[session.cipherId];
        const decipher = crypto.createDecipheriv(
            nodeAlg as crypto.CipherCCMTypes,
            session.key,
            this.makeNonce(session.baseNonce, rseq),
            { authTagLength: TAG_LEN },
        );
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ct), decipher.final()]);
    }

    private async sendOnce(plaintext: Buffer): Promise<any> {
        if (this.authFailed) throw this.authFailed;
        let session: TpapSession;
        if (this.session && Date.now() < this.session.expiresAt) {
            session = this.session;
        } else {
            try {
                session = await this.handshake();
            } catch (e) {
                // Latch credential failures on this client instance so any requests already
                // queued behind it fail immediately instead of spending extra PAKE lockout attempts.
                if (e instanceof KlapAuthError) this.authFailed = e;
                throw e;
            }
        }
        // Consume the sequence number before transmitting so a failed/timed-out request can
        // never reuse the same AEAD (key, nonce) pair on a subsequent command.
        const seq = session.seq;
        session.seq = (seq + 1) >>> 0;
        const body = this.encryptAead(session, seq, plaintext);

        let res: { statusCode: number; body: Buffer };
        try {
            res = await this.httpPost(`/stok=${session.stok}/ds`, body, true);
        } catch (e) {
            this.session = undefined;
            throw e;
        }
        if (res.statusCode === 401 || res.statusCode === 403) {
            this.session = undefined;
            const err = new Error(`TPAP session expired (HTTP ${res.statusCode})`);
            (err as any).tpapRetryable = true;
            throw err;
        }
        if (res.statusCode !== 200) {
            this.session = undefined;
            throw new Error(`TPAP /ds failed: HTTP ${res.statusCode}`);
        }
        // Plaintext JSON reply on /ds indicates the device refused decryption (expired/dropped
        // session). An encrypted binary reply's leading 4-byte sequence number can also start
        // with 0x7b ('{'), so only treat the body as a plaintext refusal when it parses as JSON
        // containing a numeric error_code or err_code; otherwise proceed with AEAD decryption.
        if (res.body.length > 0 && res.body[0] === 0x7b) {
            let code: number | undefined;
            try {
                const parsed = JSON.parse(res.body.toString('utf8'));
                if (parsed && typeof parsed === 'object') {
                    if (typeof parsed.error_code === 'number') code = parsed.error_code;
                    else if (typeof parsed.err_code === 'number') code = parsed.err_code;
                }
            } catch {}
            if (code !== undefined) {
                this.session = undefined;
                if (SESSION_EXPIRED_CODES.has(code)) {
                    const err = new Error(`TPAP session expired (error_code=${code})`);
                    (err as any).tpapRetryable = true;
                    throw err;
                }
                throw new KlapProtocolError(code, `TPAP /ds refused (error_code=${code})`);
            }
        }

        let json: any;
        try {
            const decrypted = this.decryptAead(session, seq, res.body);
            let jsonText = decrypted.toString('utf8').trim();
            if (this.cameraMode && !jsonText.startsWith('{')) {
                // 2.4.x camera /stok=.../ds replies remain LINKIE-encoded (base64(xor_ab(json)))
                // inside the AES-128-CCM payload.
                const decoded = xorDecryptInPlace(Buffer.from(jsonText, 'base64')).toString('utf8');
                if (decoded.startsWith('{')) jsonText = decoded;
            }
            json = JSON.parse(jsonText);
        } catch (e) {
            const fallback = this.cameraMode ? this.tryDecodeCameraFallback(res.body) : undefined;
            if (!fallback) {
                this.session = undefined;
                (e as any).tpapRetryable = true;
                throw e;
            }
            json = fallback;
        }
        const topErr = extractTpapErrorCode(json);
        if (topErr !== 0) {
            if (SESSION_EXPIRED_CODES.has(topErr)) {
                this.session = undefined;
                const err = new Error(`TPAP session expired (error_code=${topErr})`);
                (err as any).tpapRetryable = true;
                throw err;
            }
            throw new KlapProtocolError(topErr);
        }
        return json;
    }

    // 2.4.x cameras occasionally return /stok=<stok>/ds error replies (such as -10008
    // "Unsupported API call" when probing an unsupported feature) unencrypted as LINKIE text
    // (`base64(xor_ab(json))`) or plain JSON instead of AES-128-CCM.
    private tryDecodeCameraFallback(raw: Buffer): any | undefined {
        const text = raw.toString('utf8').trim();
        if (!text) return undefined;
        let jsonText: string | undefined;
        if (text.startsWith('{')) {
            jsonText = text;
        } else if (/^[A-Za-z0-9+/=\s]+$/.test(text)) {
            try {
                const decoded = xorDecryptInPlace(Buffer.from(text, 'base64')).toString('utf8');
                if (decoded.startsWith('{')) jsonText = decoded;
            } catch {}
        }
        if (!jsonText) return undefined;
        try {
            const parsed = JSON.parse(jsonText);
            return parsed && typeof parsed === 'object' ? parsed : undefined;
        } catch {
            return undefined;
        }
    }

    private enqueue<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.queue.then(fn, fn);
        this.queue = run.catch(() => {});
        return run;
    }

    private sendQueued(plaintext: Buffer): Promise<any> {
        return this.enqueue(async () => {
            const hadSession = !!this.session;
            try {
                return await this.sendOnce(plaintext);
            } catch (e) {
                const code = (e as NodeJS.ErrnoException)?.code;
                const retryable =
                    hadSession && (!!(e as any)?.tpapRetryable || code === 'ECONNRESET' || code === 'EPIPE');
                if (!retryable) throw e;
                this.session = undefined;
                return this.sendOnce(plaintext);
            }
        });
    }

    request(command: Record<string, any>): Promise<any> {
        const payload = command.params === undefined ? { ...command, params: {} } : command;
        return this.sendQueued(Buffer.from(JSON.stringify(payload), 'utf8'));
    }

    // Sends a raw JSON payload inside /stok=.../ds without adding a SMART `params` wrapper.
    // Used by 2.4.x cameras for LINKIE-style `{ "smartlife.cam.ipcamera.<mod>": { ... } }` calls.
    requestRaw(command: Record<string, any>): Promise<any> {
        return this.sendQueued(Buffer.from(JSON.stringify(command), 'utf8'));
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

// Read-only probe for 2.4.x camera TPAP on HTTPS :10443. Sends no credentials and never
// counts toward PAKE lockout. Returns discovery metadata when the host answers with a
// `result.tpap` object, or undefined otherwise (e.g. HTTP 302 on 2.3.x cameras).
export async function discoverCameraTpap(
    host: string,
    port: number = 10443,
    timeoutMs: number = 2500,
): Promise<TpapDiscoverInfo | undefined> {
    const client = new TpapClient({ host, port, useHttps: true, cameraMode: true, timeoutMs });
    try {
        const info = await client.discoverInfo();
        // A valid TPAP camera advertises at least one PAKE mode or TLS flag.
        if (!info.pake.length && !info.tls) return undefined;
        return info;
    } catch {
        return undefined;
    } finally {
        client.destroy();
    }
}

// Probe a TPAP device during discovery: inspect its supported PAKE modes, then authenticate
// using either MAC-derived default_userpw (pake:[0]) or at most one saved Kasa account
// credential (pake:[2] — never brute-force, since TPAP enforces a 15-attempt lockout).
export async function probeTpapDevice(
    device: KlapDiscoveredDevice,
    extraCandidates: readonly KlapCredentialCandidate[],
    ownerMatches: string | undefined,
    timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<KlapProbeReport> {
    const port = device.encryptScheme?.httpPort || KLAP_DEFAULT_HTTP_PORT;
    const probeClient = new TpapClient({
        host: device.address,
        port,
        useHttps: device.encryptScheme?.isSupportHttps,
        timeoutMs,
    });

    let disc: TpapDiscoverInfo;
    try {
        disc = await probeClient.discoverInfo();
    } catch (e) {
        probeClient.destroy();
        return {
            device,
            transport: 'tpap',
            ownerMatches,
            infoError: (e as Error).message || String(e),
        };
    } finally {
        probeClient.destroy();
    }

    // Pick a single auth credential to attempt: MAC-derived default (pake:[0]) or a saved
    // Kasa account whose MD5 matches the device's advertised owner hash (pake:[2]). Never
    // blindly guess a saved account on pake:[2], since TPAP enforces a 15-attempt lockout.
    let matchedAuth: KlapMatchedAuth | undefined;
    let username = '';
    let password = '';
    if (disc.pake.includes(0)) {
        matchedAuth = {
            label: 'default MAC auth',
            username: '',
            password: '',
            version: 'tpap',
            isFactoryDefault: true,
        };
    } else if (disc.pake.includes(2) && ownerMatches) {
        const best = extraCandidates.find(c => c.label === ownerMatches);
        if (best) {
            username = best.username;
            password = best.password;
            matchedAuth = {
                label: best.label,
                username,
                password,
                version: 'tpap',
                isFactoryDefault: false,
            };
        }
    }

    if (!matchedAuth) {
        return {
            device,
            transport: 'tpap',
            tpapPake: disc.pake,
            ownerMatches,
        };
    }

    const client = new TpapClient({
        host: device.address,
        port: disc.port || port,
        username,
        password,
        useHttps: disc.tls !== 0,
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
            transport: 'tpap',
            tpapPake: disc.pake,
            ownerMatches,
            seedProbe: {
                ok: true,
                matchedAuth,
                defaultCredsAccepted: matchedAuth.isFactoryDefault,
            },
            deviceInfo,
            children: children?.length ? children : undefined,
        };
    } catch (e) {
        return {
            device,
            transport: 'tpap',
            tpapPake: disc.pake,
            ownerMatches,
            infoError: (e as Error).message || String(e),
        };
    } finally {
        client.destroy();
    }
}
