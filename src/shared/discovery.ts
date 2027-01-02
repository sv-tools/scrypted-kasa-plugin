import dgram from 'dgram';
import net from 'net';
import { networkInterfaces } from 'os';
import { xorDecryptInPlace, xorEncryptInPlace } from './cipher';
import { discoverCameraTpap } from './tpap';

export const KASA_DISCOVERY_PORT = 9999;
const KASA_TPAP_CAMERA_PORT = 10443;
const TPAP_TCP_PROBE_TIMEOUT_MS = 600;
const TPAP_DISCOVER_CONCURRENCY = 32;
const KASA_DISCOVERY_PROBE = '{"system":{"get_sysinfo":{}}}';

// Encrypted probe payload built once at module load and reused across every discovery
// sweep. dgram.send only reads from the buffer (never mutates), so sharing is safe.
const KASA_DISCOVERY_PROBE_BUFFER = xorEncryptInPlace(Buffer.from(KASA_DISCOVERY_PROBE, 'utf8'));
// Inbound UDP datagrams are owned by us (dgram allocates a fresh buffer per packet) and
// not retained anywhere after the message handler returns, so in-place is safe.
const xorDecryptToString = (b: Buffer) => xorDecryptInPlace(b).toString('utf8');

export interface KasaSysInfo {
    deviceId?: string;
    alias?: string;
    model?: string;
    mac?: string;
    mic_mac?: string;
    type?: string;
    mic_type?: string;
    sw_ver?: string;
    hw_ver?: string;
    // Read by adoption to pick the device class and its interfaces.
    dev_name?: string;
    feature?: string;
    brightness?: number;
    is_color?: number;
    is_variable_color_temp?: number;
    children?: unknown[];
    [key: string]: unknown;
}

export interface KasaDiscoveredDevice {
    address: string;
    deviceId: string;
    alias: string;
    model: string;
    mac: string;
    type: string;
    // sysinfo.sw_ver, when the device reported one.
    firmware?: string;
    sysinfo: KasaSysInfo;
}

// Compute IPv4 broadcast addresses of every non-loopback interface so the probe reaches every
// LAN even on hosts with multiple NICs. Falls back to the global 255.255.255.255 always.
export function broadcastAddresses(): string[] {
    const addrs = new Set<string>(['255.255.255.255']);
    const ifaces = networkInterfaces();
    for (const name of Object.keys(ifaces)) {
        for (const info of ifaces[name] || []) {
            if (info.family !== 'IPv4' || info.internal) continue;
            const ip = info.address.split('.').map(Number);
            const mask = info.netmask.split('.').map(Number);
            if (ip.length !== 4 || mask.length !== 4) continue;
            const broadcast = ip.map((b, i) => (b & mask[i]) | (~mask[i] & 0xff));
            addrs.add(broadcast.join('.'));
        }
    }
    return [...addrs];
}

// All host IPs in each local /24 we're attached to (excluding our own). Used for paced UDP
// unicast sweeps when broadcast misses devices. Networks that aren't exactly /24 are skipped
// — sweeping a /23 or larger would flood, and treating a /25 or smaller as /24 would send
// probes outside the actual subnet (wasted traffic + neighbor confusion).
export function* localSubnetIps(): Generator<string> {
    // De-dupe across interfaces — multi-homed hosts (Wi-Fi + Ethernet on the same /24,
    // VPN tunnels, etc.) would otherwise yield the same address twice and burn ~750 ms
    // resending probes that have already been sent. Generator avoids materializing the full
    // list (254 IPs per /24) when the caller pauses 3 ms between sends.
    const seen = new Set<string>();
    const ifaces = networkInterfaces();
    for (const name of Object.keys(ifaces)) {
        for (const info of ifaces[name] || []) {
            if (info.family !== 'IPv4' || info.internal) continue;
            const mask = info.netmask.split('.').map(Number);
            // Require exact /24 (255.255.255.0). The mask[3] === 0 check rejects /25 etc.
            if (mask.length !== 4 || mask[0] !== 255 || mask[1] !== 255 || mask[2] !== 255 || mask[3] !== 0) continue;
            const ip = info.address.split('.').map(Number);
            if (ip.length !== 4) continue;
            const prefix = `${ip[0]}.${ip[1]}.${ip[2]}.`;
            for (let host = 1; host < 255; host++) {
                if (host === ip[3]) continue;
                const addr = prefix + host;
                if (seen.has(addr)) continue;
                seen.add(addr);
                yield addr;
            }
        }
    }
}

// Best-effort extraction of sysinfo-like fields from a JSON response. Different Kasa device
// families nest the same data under different keys (system.get_sysinfo for plugs, smartlife
// .iot.IPCamera.* for cameras, etc.), so walk the tree and pick up whatever looks right.
function extractSysInfo(json: any): KasaSysInfo | undefined {
    if (!json || typeof json !== 'object') return;
    const candidates: any[] = [];
    const walk = (node: any, depth: number) => {
        if (!node || typeof node !== 'object' || depth > 4) return;
        if (
            typeof node.model === 'string' ||
            typeof node.alias === 'string' ||
            typeof node.deviceId === 'string' ||
            typeof node.dev_id === 'string'
        )
            candidates.push(node);
        for (const v of Object.values(node)) walk(v, depth + 1);
    };
    walk(json, 0);
    if (!candidates.length) return;
    // Prefer the candidate with the most identifying fields populated.
    candidates.sort((a, b) => fieldCount(b) - fieldCount(a));
    const best = candidates[0];
    return {
        deviceId: best.deviceId || best.dev_id,
        alias: best.alias,
        model: best.model || best.hwId || best.hw_id,
        mac: best.mic_mac || best.mac,
        type: best.type || best.mic_type || best.deviceType,
        ...best,
    };
}

function fieldCount(o: any): number {
    let n = 0;
    if (o.model) n++;
    if (o.alias) n++;
    if (o.deviceId || o.dev_id) n++;
    if (o.mac || o.mic_mac) n++;
    if (o.type || o.mic_type) n++;
    return n;
}

// One-shot UDP discovery: send a broadcast, then a paced unicast probe at every IP on the
// local /24, all on a single socket while listening for replies. Cameras that ignore
// broadcast (newer KC420WS firmware does) still answer the unicast hit. Pacing the unicast
// sends a few ms apart prevents the network/kernel from dropping the burst — sending 250
// packets back-to-back was the reason the earlier UDP-only attempt missed cameras.
export async function discoverKasa(durationMs: number = 2500, console?: Console): Promise<KasaDiscoveredDevice[]> {
    const found = new Map<string, KasaDiscoveredDevice>();
    const probe = KASA_DISCOVERY_PROBE_BUFFER;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    return new Promise((resolve, reject) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            try {
                socket.close();
            } catch {}
            resolve([...found.values()]);
        };

        socket.on('error', e => {
            if (done) return;
            done = true;
            try {
                socket.close();
            } catch {}
            reject(e);
        });

        socket.on('message', (msg, rinfo) => {
            try {
                const json = JSON.parse(xorDecryptToString(msg));
                const sys = extractSysInfo(json);
                if (!sys) return;
                const deviceId = sys.deviceId || sys.mic_mac || sys.mac;
                if (!deviceId) return;
                if (found.has(deviceId)) return;
                // Slim the retained sysinfo to fields actually consumed by adoption
                // (classifyKasa, isDimmer, bulbCapabilities, firmware tag). Full sysinfo
                // contains ~20 fields, most unused (oemId, latitude/longitude, c_opt, etc.).
                // Cached entries live up to 5 minutes per device, so dropping the rest noticeably
                // shrinks retained heap when many devices are on the LAN.
                const slim: KasaSysInfo = {
                    deviceId: sys.deviceId,
                    alias: sys.alias,
                    model: sys.model,
                    mac: sys.mac,
                    mic_mac: sys.mic_mac,
                    type: sys.type,
                    mic_type: sys.mic_type,
                    sw_ver: sys.sw_ver,
                    hw_ver: sys.hw_ver,
                    dev_name: sys.dev_name,
                    feature: sys.feature,
                    brightness: sys.brightness,
                    is_color: sys.is_color,
                    is_variable_color_temp: sys.is_variable_color_temp,
                    children: sys.children,
                };
                found.set(deviceId, {
                    address: rinfo.address,
                    deviceId,
                    alias: sys.alias || '',
                    model: sys.model || '',
                    mac: (sys.mic_mac || sys.mac || '').toString(),
                    type: (sys.type || sys.mic_type || '').toString(),
                    firmware: typeof sys.sw_ver === 'string' ? sys.sw_ver : undefined,
                    sysinfo: slim,
                });
            } catch (e) {
                console?.warn('kasa discovery: failed to parse reply from', rinfo.address, e);
            }
        });

        socket.bind(0, async () => {
            socket.setBroadcast(true);
            // Hard deadline starts now; unicast pacing happens during the same window.
            setTimeout(finish, durationMs);

            // socket.send throws synchronously (ERR_SOCKET_DGRAM_NOT_RUNNING) if the
            // deadline timer fires and closes the socket mid-sweep. Wrap both loops so
            // that race can't crash the discovery promise — we just stop sending.
            try {
                for (const addr of broadcastAddresses()) socket.send(probe, KASA_DISCOVERY_PORT, addr);
            } catch {
                return;
            }

            // Paced unicast — ~3 ms between sends keeps a /24 sweep under 1 s of network
            // traffic without flooding. Suppress per-target send errors (EHOSTDOWN spam from
            // dead IPs is uninteresting and would dominate the log).
            for (const addr of localSubnetIps()) {
                if (done) break;
                try {
                    socket.send(probe, KASA_DISCOVERY_PORT, addr, () => {});
                } catch {
                    // Socket was closed (deadline elapsed) — stop sending.
                    break;
                }
                await new Promise(r => setTimeout(r, 3));
            }
        });
    });
}

export interface TpapDiscoveredCamera {
    address: string;
    mac: string;
    pake: number[];
    port: number;
}

// Callback wired from KasaPlugin into each adopted device to trigger a cooldown-throttled
// LAN discovery sweep when a device appears unreachable (e.g. after a DHCP IP rotation).
// Returns true if a sweep was started or is already in flight (so the caller should latch
// until recovery), or false if suppressed by cooldown (so the caller may try again later).
export type UnreachableCallback = (reason: string) => boolean;

// Network errors that commonly indicate a device's DHCP IP rotated (or another host took
// its old address). ECONNREFUSED is opt-in because on cameras it can mean a wedged stream
// server (:19443 refused while :10443 still answers), which is handled by Reboot camera.
export function isStaleIpError(e: unknown, includeConnRefused = true): boolean {
    if (!(e instanceof Error)) return false;
    const code = (e as NodeJS.ErrnoException).code || '';
    if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ETIMEDOUT') return true;
    if (includeConnRefused && code === 'ECONNREFUSED') return true;
    const msg = e.message || '';
    if (/\b(EHOSTUNREACH|ENETUNREACH|ETIMEDOUT)\b|timeout after \d+ms/i.test(msg)) return true;
    if (includeConnRefused && /\bECONNREFUSED\b/.test(msg)) return true;
    return false;
}

function tcpPortOpen(host: string, port: number, timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
        let settled = false;
        const finish = (open: boolean) => {
            if (settled) return;
            settled = true;
            try {
                socket.destroy();
            } catch {}
            resolve(open);
        };
        const socket = net.connect({ host, port });
        socket.setTimeout(timeoutMs, () => finish(false));
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}

// Discover 2.4.x Kasa cameras (EC70/EC71/KD110) on the local /24. These builds no longer
// answer UDP 9999 or UDP 20002, so we check for an open TCP :10443 listener and confirm
// with a read-only TPAP `discover` POST (no credentials sent, never triggers lockout).
export async function discoverTpapCameras(
    excludeIps?: ReadonlySet<string>,
    console?: Console,
): Promise<TpapDiscoveredCamera[]> {
    const ips = [...localSubnetIps()].filter(ip => !excludeIps?.has(ip));
    if (!ips.length) return [];

    const found: TpapDiscoveredCamera[] = [];
    let idx = 0;

    const worker = async () => {
        while (idx < ips.length) {
            const ip = ips[idx++];
            if (!(await tcpPortOpen(ip, KASA_TPAP_CAMERA_PORT, TPAP_TCP_PROBE_TIMEOUT_MS))) continue;
            try {
                const info = await discoverCameraTpap(ip, KASA_TPAP_CAMERA_PORT, 2000);
                if (!info) continue;
                found.push({
                    address: ip,
                    mac: info.mac,
                    pake: info.pake,
                    port: KASA_TPAP_CAMERA_PORT,
                });
            } catch (e) {
                console?.warn('kasa tpap camera discovery: probe failed for', ip, e);
            }
        }
    };

    const workers = Array.from({ length: Math.min(TPAP_DISCOVER_CONCURRENCY, ips.length) }, () => worker());
    await Promise.all(workers);
    return found;
}
