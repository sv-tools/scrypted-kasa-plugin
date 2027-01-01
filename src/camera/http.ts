import crypto from 'crypto';
import type { ClientRequest } from 'http';
import tls from 'tls';

// Media TLS-PSK returned by 2.4.x cameras via smartlife.cam.ipcamera.system.get_media_psk
// over TPAP (:10443). The camera rotates this key every 7 days and serves :19443 / :18443
// exclusively over TLS 1.2 PSK (ECDHE-PSK-AES128-CBC-SHA256) using the raw UTF-8 key bytes.
export interface KasaMediaPsk {
    id: string;
    key: string;
    // Epoch ms when the camera's PSK expires (0 if the camera did not report an expiry).
    expiresAt: number;
}

const KASA_MEDIA_PSK_CIPHERS =
    'ECDHE-PSK-AES128-CBC-SHA256:ECDHE-PSK-AES256-CBC-SHA384:PSK-AES128-CBC-SHA256:@SECLEVEL=0';

export function createKasaPskConnection(
    options: { host?: string | null; port?: number | string | null },
    psk: KasaMediaPsk,
): tls.TLSSocket {
    const keyBuf = Buffer.from(psk.key, 'utf8');
    // TLS-PSK authenticates both peers via the shared key without X.509 certificates.
    return tls.connect({
        host: options.host || undefined,
        port: Number(options.port),
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        ciphers: KASA_MEDIA_PSK_CIPHERS,
        checkServerIdentity: () => undefined,
        pskCallback: () => ({ identity: psk.id, psk: keyBuf }),
    });
}

// Fatal TLS Alert 40 (handshake_failure) returned by 2.4.x cameras on :19443 / :18443 when a
// client offers standard non-PSK TLS cipher suites.
export function isTlsHandshakeFailure(e: unknown): boolean {
    if (!(e instanceof Error)) return false;
    const code = (e as NodeJS.ErrnoException).code || '';
    const msg = e.message || '';
    return /HANDSHAKE_FAILURE/i.test(code) || /handshake[_ ]failure|SSL alert number 40\b/i.test(msg);
}

// TLS errors that indicate a missing, stale, or rotated media PSK (Alert 20 bad_record_mac,
// Alert 40 handshake_failure, Alert 115 unknown_psk_identity, or other OpenSSL TLS errors).
export function isTlsPskError(e: unknown): boolean {
    if (!(e instanceof Error)) return false;
    if (isTlsHandshakeFailure(e)) return true;
    const code = (e as NodeJS.ErrnoException).code || '';
    const msg = e.message || '';
    return (
        code === 'EPROTO' ||
        code.startsWith('ERR_SSL_') ||
        /bad[_ ]record[_ ]mac|unknown[_ ]psk[_ ]identity|decryption failed|SSL alert number (20|40|115)\b/i.test(msg)
    );
}

// Every camera endpoint takes HTTP Basic auth with the Kasa account email and an encoded form
// of the account password, and the encoding differs per endpoint. They are kept side by side
// here so the difference stays visible; each endpoint rejects the other's encoding.
function basicAuth(username: string, encodedPassword: string): string {
    return 'Basic ' + Buffer.from(`${username}:${encodedPassword}`).toString('base64');
}

// Stream and snapshot (:19443): base64(plaintext).
export function kasaStreamAuth(username: string, password: string): string {
    return basicAuth(username, Buffer.from(password, 'utf8').toString('base64'));
}

// Talk (:18443) and LINKIE2 control (:10443): md5_hex(plaintext). Observed on KC420WS firmware
// 2.3.26 via mitmproxy capture of the official Kasa iOS app.
export function kasaControlAuth(username: string, password: string): string {
    return basicAuth(username, crypto.createHash('md5').update(password, 'utf8').digest('hex'));
}

// A request can fail on a reused kept-alive socket that the camera closed while it sat idle;
// Node only learns that on the next write. Mark that error where the request fails, and send
// the request once more where it was sent.
const STALE_SOCKET = Symbol('staleSocket');

export function markStaleSocket(req: ClientRequest, e: Error): Error {
    const code = (e as NodeJS.ErrnoException).code;
    if (req.reusedSocket && (code === 'ECONNRESET' || code === 'EPIPE')) (e as any)[STALE_SOCKET] = true;
    return e;
}

export function retryStaleSocketOnce<T>(send: () => Promise<T>): Promise<T> {
    return send().catch(e => {
        if (!e?.[STALE_SOCKET]) throw e;
        return send();
    });
}
