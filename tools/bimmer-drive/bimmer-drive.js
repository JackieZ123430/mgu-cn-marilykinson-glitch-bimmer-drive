'use strict';
/**
 * bimmer-drive.js - Unified Root Cluster & Camera Coordinator for BMW MGU iDrive 7 (`1.2.3`).
 *
 * Replaces THREE separate 24/7 systemd services (`xinhan-cam`, `vietmap-signs`, `vietmap-cluster`)
 * and TWO child Node workers (`nav.js`, `probe.js` unless diagnostic probing is explicitly enabled)
 * with ONE unified event-driven coordinator:
 *   1. Supervises `mgu-sidecam` (`1.0.1`) with idle H.264 loop-filter sleep & half-frame smart pairing.
 *   2. Listens on Unix control socket `/run/bimmer-drive/app/ctl.sock` (`<1ms` zero-polling IPC from `apps/bimmer_drive`)
 *      with automatic fallback to `/run/bimmer-drive/app/control.json`.
 *   3. Coordinates `cluster-render` speed-limit sign & camera-alert layers (`map`, `panel`, `hud`,
 *      Vietnam P.127 + OEM BMW `---` 3-dash) synchronously in-memory with `mgu-sidecam` and `waze-on-cluster`.
 *   4. Receives VietMap Live speed signs & camera alerts via USB Serial ESP32 bridge (`vm-hud.js`)
 *      with BlueZ BLE GATT (`dbus-bluez-hud.js`) fallback.
 *   5. Embeds `woc-mirror` (`VietMap trên đồng hồ`) with zero overhead when off.
 *   6. Wakes `anh-dai-dien.service` (`MGU Studio`) on-demand only when the user opens `MGU Studio` on iDrive!
 *
 * Node 8 (ES2017) compatible, zero external npm dependencies.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const cp = require('child_process');
const zlib = require('zlib');

const signsCam = require('./signs-cam');
const wocMirror = require('./woc-mirror');
const vmHud = require('./vm-hud');
const dbusBluezHud = require('./dbus-bluez-hud');
const oemBridge = require('./oem-bridge');

const VERSION = '1.3.3';
const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);

const CFG = {
    oap: env('BD_OAP', '/var/opt/public/oap'),
    proc: env('BD_PROC', '/proc'),
    run: env('BD_RUN', '/run/bimmer-drive'),
    compatSignRun: env('BD_COMPAT_SIGN_RUN', '/run/vietmap-signs'),
    state: env('BD_STATE', '/var/opt/bimmer-drive'),
    bin: env('BD_BIN', path.join(__dirname, 'mgu-sidecam')),
    args: env('BD_ARGS', '').split(' ').filter(Boolean),
    staleMs: Number(env('BD_STALE_MS', 2500)),
    pollMs: Number(env('BD_POLL_MS', 400)),
    log: env('BD_LOG', '/var/opt/bimmer-drive/bimmer-drive.log'),
    systemctl: env('BD_SYSTEMCTL', 'systemctl'),
    wocRun: env('BD_WOC_RUN', '/run/waze-on-cluster'),
    wocDir: env('BD_WOC_DIR', '/var/opt/waze-on-cluster'),
    crClient: env('BD_CR_CLIENT', '/var/opt/cluster-render/current/cluster_render_client.js'),
    crSocket: env('BD_CR_SOCKET', ''),
    vmHud: env('BD_VMHUD', '1') !== '0',
    dbusSock: env('BD_DBUS_SOCK', '/var/run/dbus/system_bus_socket'),
    vmhudStaleMs: Number(env('BD_VMHUD_STALE_MS', 15000)),
    vmhudSerial: env('BD_VMHUD_SERIAL', ''),
    vmhudDevDir: env('BD_VMHUD_DEV_DIR', '/dev'),
    vmhudRawLog: env('BD_VMHUD_RAW_LOG', '/var/opt/bimmer-drive/vmhud-raw.log'),
    vmhudSysTty: env('BD_VMHUD_SYS_TTY', '/sys/class/tty'),
    vmhudSysBt: env('BD_VMHUD_SYS_BT', '/sys/class/bluetooth'),
    wocStaleMs: Number(env('BD_WOC_STALE_MS', 30000)),
    grabber: env('BD_GRABBER', '/usr/bin/winston-grabber'),
    wayland: env('BD_XDG_RUNTIME_DIR', '/run/wayland'),
    camera: env('BD_CAMERA', '1') !== '0',
    someip: env('BD_SOMEIP', '/usr/lib/someip.node'),
    catalog: env('BD_CATALOG', '/etc/oap/someip/someip-interfaces.json'),
    gen: env('BD_GEN', path.join(__dirname, 'oapgen-gen.js')),
    camHoldKm: Number(env('BD_CAMERA_HOLD_KM', signsCam.DEFAULT_HOLD_KM)),
    anhRun: env('BD_ANH_RUN', '/run/anh-dai-dien'),
    anhUnit: env('BD_ANH_UNIT', 'anh-dai-dien.service'),
};

const APP = /^bimmer_drive\d*$/;
const ANH_APP = /^anh_dai_dien\d*$/;
const VIEWS = ['none', 'left', 'right', 'all', 'front'];
const RESTART_MS = 2000, RESTART_MAX_MS = 60000, YOUNG_MS = 10000, LOG_MAX = 512 * 1024;
const VMHUD_SIGN_STALE_MS = 8000;
const VMHUD_NAV_ALERT_STALE_MS = 8000;
const STATUS_FILE = () => path.join(CFG.run, 'status.json');
const APP_RUN = () => path.join(CFG.run, 'app');
const CTL_SOCK = () => path.join(APP_RUN(), 'ctl.sock');

const MAP_W = 1088, MAP_H = 480, PANEL_W = 1920, PANEL_H = 720, PANEL_MAP_X = 416, PANEL_MAP_Y = 120, HUD_W = 800, HUD_H = 480;
const SIZES = { small: { map: 96, hud: 64 }, medium: { map: 128, hud: 80 }, large: { map: 160, hud: 100 } };
const OEM_SIZES = { small: { panel: 68, hud: 52 }, medium: { panel: 80, hud: 64 }, large: { panel: 96, hud: 76 } };
const OEM_PANEL_CENTER = { cx: 556, cy: 582 };
const OEM_HUD_CENTER = { cx: 142, cy: 356 };
const HUD_SEEN = { x: 80, y: 90, w: 640, h: 300 };
const MAP_EDGE_X = 200, MAP_TOP = 36;
const PREVIEW_LIMIT = 60;

const SIGN_DEFAULTS = {
    mode: 'on', place: 'oem', show: 'both', side: 'right', hudSide: 'left', size: 'medium',
    source: 'auto', warn: '5', camera: 'on', probe: 'off', bmwmap: 'on',
    empty: 'dashes', frontcam: 'on', minLimit: '10', tlaCountry: 'de',
};
const WARN_MAP = { off: null, '0': 0, '5': 5, '10': 10 };

function log(m) {
    const line = new Date().toISOString() + ' ' + m;
    process.stdout.write(line + '\n');
    try { if (fs.statSync(CFG.log).size > LOG_MAX) fs.renameSync(CFG.log, CFG.log + '.1'); } catch (e) {}
    try { fs.appendFileSync(CFG.log, line + '\n'); } catch (e) {}
}

/* What VietMap Live sends the USB bridge, filtered (vm-hud.js createRawFilter): one small file + .1 */
const VMHUD_RAW_MAX = 256 * 1024;
function appendVmHudRaw(line) {
    if (!CFG.vmhudRawLog || !line) return;
    try { if (fs.statSync(CFG.vmhudRawLog).size > VMHUD_RAW_MAX) fs.renameSync(CFG.vmhudRawLog, CFG.vmhudRawLog + '.1'); } catch (e) {}
    try { fs.appendFileSync(CFG.vmhudRawLog, line + '\n'); } catch (e) {}
}

function readText(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } }
function readJson(p) { const t = readText(p); try { return t === null ? null : JSON.parse(t); } catch (e) { return null; } }
function mtime(p) { try { return fs.statSync(p).mtime.getTime(); } catch (e) { return 0; } }
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function mkdirp(d, mode) {
    if (!d || fs.existsSync(d)) return;
    mkdirp(path.dirname(d), mode);
    try { fs.mkdirSync(d, mode || 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

function writeAtomic(p, text, mode) {
    mkdirp(path.dirname(p));
    const tmp = p + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, text, { mode: mode || 0o644 });
    fs.renameSync(tmp, p);
}

function readSmall(p) {
    let fd = -1;
    try {
        fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > 16384) return null;
        const b = Buffer.alloc(st.size);
        const n = st.size ? fs.readSync(fd, b, 0, st.size, 0) : 0;
        return { text: b.slice(0, n).toString('utf8'), mtime: st.mtime.getTime() };
    } catch (e) { return null; } finally { if (fd >= 0) try { fs.closeSync(fd); } catch (e) {} }
}

function readSmallJson(p) {
    const r = readSmall(p);
    if (!r) return null;
    try { const j = JSON.parse(r.text); return j && typeof j === 'object' ? { j, mtime: r.mtime } : null; } catch (e) { return null; }
}

/* ---------------- Speed-Limit Sign Renderer (Vietnam P.127 + OEM BMW "---") ---------------- */

let DIGITS = null;
function digits() {
    if (DIGITS) return DIGITS;
    const d = JSON.parse(fs.readFileSync(path.join(__dirname, 'digits.json'), 'utf8'));
    Object.keys(d.glyphs).forEach((k) => {
        const g = d.glyphs[k];
        g.mask = zlib.inflateSync(Buffer.from(g.data, 'base64'));
        g.h = d.height;
        if (g.mask.length !== g.w * g.h) throw new Error('digits.json: digit ' + k + ' has wrong size');
    });
    DIGITS = d;
    return d;
}

function sampleGlyph(g, u, v) {
    const x0 = Math.floor(u), y0 = Math.floor(v), fx = u - x0, fy = v - y0;
    const at = (x, y) => (x < 0 || y < 0 || x >= g.w || y >= g.h ? 0 : g.mask[y * g.w + x]);
    return (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
}

function drawSign(limit, S, warn) {
    const px = Buffer.alloc(S * S * 4);
    const c = S / 2, R = S / 2 - 0.5;
    const rim = Math.max(1.5, S * 0.035), ring = S * 0.12;
    const rRed = R - rim, rIn = warn ? -1 : rRed - ring;
    const RED = [215, 25, 32], WHITE = [255, 255, 255], INK = warn ? [255, 255, 255] : [17, 17, 17];
    for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
            const dx = x + 0.5 - c, dy = y + 0.5 - c, d = Math.sqrt(dx * dx + dy * dy);
            const a = clamp01(R - d + 0.5);
            if (a <= 0) continue;
            const red = clamp01(rRed - d + 0.5) * (1 - clamp01(rIn - d + 0.5));
            const o = (y * S + x) * 4;
            for (let i = 0; i < 3; i++) px[o + i] = Math.round(WHITE[i] * (1 - red) + RED[i] * red);
            px[o + 3] = Math.round(a * 255);
        }
    }
    if (!limit || limit === '---' || limit === 'none') {
        const spanW = 2 * (rRed - ring) * 0.72;
        const dashW = spanW / 3.9, gapW = dashW * 0.45;
        const dashH = Math.max(2.4, S * 0.062), rad = dashH * 0.25;
        const hw = Math.max(0, dashW / 2 - rad), hh = Math.max(0, dashH / 2 - rad);
        const y0 = Math.max(0, Math.floor(c - dashH / 2 - 1)), y1 = Math.min(S, Math.ceil(c + dashH / 2 + 1));
        for (let k = -1; k <= 1; k++) {
            const dcx = c + k * (dashW + gapW);
            const x0 = Math.max(0, Math.floor(dcx - dashW / 2 - 1)), x1 = Math.min(S, Math.ceil(dcx + dashW / 2 + 1));
            for (let y = y0; y < y1; y++) {
                const qy = Math.max(0, Math.abs(y + 0.5 - c) - hh);
                for (let x = x0; x < x1; x++) {
                    const qx = Math.max(0, Math.abs(x + 0.5 - dcx) - hw);
                    const dist = Math.sqrt(qx * qx + qy * qy) - rad;
                    const t = clamp01(0.5 - dist);
                    if (t <= 0) continue;
                    const o = (y * S + x) * 4;
                    for (let i = 0; i < 3; i++) px[o + i] = Math.round(px[o + i] * (1 - t) + INK[i] * t);
                }
            }
        }
        return px;
    }
    const text = String(limit);
    const D = digits();
    const gs = text.split('').map((ch) => D.glyphs[ch]).filter(Boolean);
    if (!gs.length) return px;
    let pen = 0;
    const placed = gs.map((g) => { const p = { g, x: pen + g.left }; pen += g.adv; return p; });
    const inkL = placed[0].x, inkR = placed[placed.length - 1].x + placed[placed.length - 1].g.w;
    const inkW = inkR - inkL, H = D.height;
    const cond = gs.length >= 3 ? 0.82 : 0.92;
    const k = Math.min((S * 0.44) / H, (2 * (rRed - ring) * 0.80) / (inkW * cond));
    const sx = k * cond, sy = k;
    const ox = c - (inkW * sx) / 2 - inkL * sx, oy = c - (H * sy) / 2;
    const SUB = [0.25, 0.75];
    placed.forEach((p) => {
        const x0 = Math.max(0, Math.floor(ox + p.x * sx)), x1 = Math.min(S, Math.ceil(ox + (p.x + p.g.w) * sx));
        const y0 = Math.max(0, Math.floor(oy)), y1 = Math.min(S, Math.ceil(oy + H * sy));
        for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
                let cov = 0;
                SUB.forEach((qy) => SUB.forEach((qx) => {
                    cov += sampleGlyph(p.g, (x + qx - ox) / sx - p.x - 0.5, (y + qy - oy) / sy - 0.5);
                }));
                const t = cov / (4 * 255);
                if (t <= 0) continue;
                const o = (y * S + x) * 4;
                for (let i = 0; i < 3; i++) px[o + i] = Math.round(px[o + i] * (1 - t) + INK[i] * t);
            }
        }
    });
    return px;
}

/* ---------------- Camera alert icon (beside the sign; on the HUD with the metres left) ---------------- */

function fillShape(px, S, colour, cover) {
    for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
            const t = clamp01(cover(x + 0.5, y + 0.5));
            if (t <= 0) continue;
            const o = (y * S + x) * 4;
            const a0 = px[o + 3] / 255, a = t + a0 * (1 - t);
            for (let i = 0; i < 3; i++) px[o + i] = Math.round((colour[i] * t + px[o + i] * a0 * (1 - t)) / (a || 1));
            px[o + 3] = Math.round(a * 255);
        }
    }
}
const sdRoundRect = (cx, cy, hw, hh, r) => (x, y) => {
    const qx = Math.max(0, Math.abs(x - cx) - (hw - r)), qy = Math.max(0, Math.abs(y - cy) - (hh - r));
    return 0.5 - (Math.sqrt(qx * qx + qy * qy) - r);
};

function drawDigits(px, S, text, cx, cy, height, maxW, colour) {
    const D = digits();
    const gs = String(text).split('').map((ch) => D.glyphs[ch]).filter(Boolean);
    if (!gs.length) return;
    let pen = 0;
    const placed = gs.map((g) => { const p = { g, x: pen + g.left }; pen += g.adv; return p; });
    const inkL = placed[0].x, inkR = placed[placed.length - 1].x + placed[placed.length - 1].g.w, inkW = inkR - inkL;
    const k = Math.min(height / D.height, maxW / inkW);
    const ox = cx - (inkW * k) / 2 - inkL * k, oy = cy - (D.height * k) / 2;
    const SUB = [0.25, 0.75];
    placed.forEach((p) => {
        const x0 = Math.max(0, Math.floor(ox + p.x * k)), x1 = Math.min(S, Math.ceil(ox + (p.x + p.g.w) * k));
        const y0 = Math.max(0, Math.floor(oy)), y1 = Math.min(S, Math.ceil(oy + D.height * k));
        for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
                let cov = 0;
                SUB.forEach((qy) => SUB.forEach((qx) => { cov += sampleGlyph(p.g, (x + qx - ox) / k - p.x - 0.5, (y + qy - oy) / k - 0.5); }));
                const t = cov / (4 * 255);
                if (t <= 0) continue;
                const o = (y * S + x) * 4;
                for (let i = 0; i < 3; i++) px[o + i] = Math.round(px[o + i] * (1 - t) + colour[i] * t);
            }
        }
    });
}

/* metres as shown on the HUD: steps of 10 below 1 km, of 50 above, so the picture is redrawn seldom */
function alertMetres(dist) {
    const d = Number(dist);
    if (!Number.isFinite(d) || d <= 0) return null;
    if (d < 1000) return Math.max(10, Math.round(d / 10) * 10);
    return Math.min(9950, Math.round(d / 50) * 50);
}

let ALERT_ICONS = null;
function alertIcons() {
    if (ALERT_ICONS) return ALERT_ICONS;
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'alert-icons.json'), 'utf8'));
    ALERT_ICONS = { w: raw.w, h: raw.h, encoded: raw.icons || {}, icons: {} };
    return ALERT_ICONS;
}

function getAlertIcon(kind) {
    const data = alertIcons();
    const k = Object.prototype.hasOwnProperty.call(data.encoded, kind) ? kind : 'penalty';
    if (!data.icons[k]) {
        const expected = data.w * data.h * 4;
        const buf = zlib.inflateSync(Buffer.from(data.encoded[k], 'base64'));
        if (buf.length !== expected) throw new Error('alert-icons.json: icon ' + k + ' has wrong size');
        data.icons[k] = buf;
    }
    return { w: data.w, h: data.h, buf: data.icons[k] };
}

function blitIcon(px, S, icon, w, h, dx, dy, dw, dh) {
    if (dw <= 0 || dh <= 0) return;
    const x0 = Math.max(0, Math.floor(dx)), x1 = Math.min(S, Math.ceil(dx + dw));
    const y0 = Math.max(0, Math.floor(dy)), y1 = Math.min(S, Math.ceil(dy + dh));
    const at = (ix, iy, c) => {
        const cx = ix < 0 ? 0 : ix >= w ? w - 1 : ix;
        const cy = iy < 0 ? 0 : iy >= h ? h - 1 : iy;
        const o = (cy * w + cx) * 4;
        if (c === 3) return icon[o + 3] / 255;
        return (icon[o + c] * (icon[o + 3] / 255));
    };
    for (let y = y0; y < y1; y++) {
        const v = ((y + 0.5 - dy) / dh) * h - 0.5;
        const iy0 = Math.floor(v), iy1 = iy0 + 1, fy = v - iy0;
        for (let x = x0; x < x1; x++) {
            const u = ((x + 0.5 - dx) / dw) * w - 0.5;
            const ix0 = Math.floor(u), ix1 = ix0 + 1, fx = u - ix0;
            const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
            const aSrc = at(ix0, iy0, 3) * w00 + at(ix1, iy0, 3) * w10 + at(ix0, iy1, 3) * w01 + at(ix1, iy1, 3) * w11;
            if (aSrc <= 0.001) continue;
            const o = (y * S + x) * 4;
            const aDst = px[o + 3] / 255;
            const aOut = aSrc + aDst * (1 - aSrc);
            for (let c = 0; c < 3; c++) {
                const premulSrc = at(ix0, iy0, c) * w00 + at(ix1, iy0, c) * w10 + at(ix0, iy1, c) * w01 + at(ix1, iy1, c) * w11;
                px[o + c] = Math.min(255, Math.round((premulSrc + px[o + c] * aDst * (1 - aSrc)) / (aOut || 1)));
            }
            px[o + 3] = Math.min(255, Math.round(aOut * 255));
        }
    }
}

/* Official VietMap Live alert icons (`alert-icons.json`); on HUD adds red distance pill when metres is set. */
function drawAlert(S, metres, kind) {
    const px = Buffer.alloc(S * S * 4);
    const icon = getAlertIcon(kind || 'penalty');
    const withText = metres !== null && metres !== undefined;
    if (!withText) {
        blitIcon(px, S, icon.buf, icon.w, icon.h, 0, 0, S, S);
        return px;
    }
    const RED_PILL = [215, 32, 38], WHITE = [255, 255, 255];
    const iconS = Math.round(S * 0.70);
    const ix = Math.round((S - iconS) / 2);
    blitIcon(px, S, icon.buf, icon.w, icon.h, ix, 0, iconS, iconS);
    fillShape(px, S, WHITE, sdRoundRect(S / 2, S * 0.83, S * 0.45, S * 0.165, S * 0.11));
    fillShape(px, S, RED_PILL, sdRoundRect(S / 2, S * 0.83, S * 0.43, S * 0.145, S * 0.095));
    drawDigits(px, S, String(metres), S / 2, S * 0.83, S * 0.23, S * 0.74, WHITE);
    return px;
}

const alertCache = new Map();
function alertPixels(S, metres, kind) {
    const k = kind || 'penalty';
    const key = k + '@' + S + '@' + (metres === null || metres === undefined ? '' : metres);
    if (!alertCache.has(key)) {
        if (alertCache.size > 120) alertCache.clear();
        alertCache.set(key, drawAlert(S, metres, k));
    }
    return alertCache.get(key);
}

const signCache = new Map();
function signPixels(limit, S) {
    const key = limit + '@' + S;
    if (!signCache.has(key)) {
        if (signCache.size > 40) signCache.clear();
        signCache.set(key, drawSign(limit, S, false));
    }
    return signCache.get(key);
}

/* ---------------- Installed App Discovery & RAM Folder ---------------- */

let appCache = null, appScanAt = 0;
let anhCache = null, anhScanAt = 0;

function scanOapApp(re, now) {
    let dirs = [];
    try { dirs = fs.readdirSync(CFG.oap).filter((d) => /^oap_\d+$/.test(d)); } catch (e) { return null; }
    for (let i = 0; i < dirs.length; i++) {
        const rels = ['source/javascript/kit/app-spec.json', 'javascript/kit/app-spec.json'];
        for (let k = 0; k < rels.length; k++) {
            const spec = path.join(CFG.oap, dirs[i], rels[k]);
            const s = readJson(spec);
            if (s && typeof s.id === 'string' && re.test(s.id)) {
                return { id: s.id, root: path.join(CFG.oap, dirs[i]), spec, at: now };
            }
        }
    }
    return null;
}

function findApp(now) {
    if (appCache && fs.existsSync(appCache.spec)) return appCache;
    if (appCache === null && appScanAt && now - appScanAt < 5000 && now >= appScanAt) return null;
    appScanAt = now;
    appCache = scanOapApp(APP, now);
    return appCache;
}

function findAnhApp(now) {
    if (anhCache && fs.existsSync(anhCache.spec)) return anhCache;
    if (anhCache === null && anhScanAt && now - anhScanAt < 10000 && now >= anhScanAt) return null;
    anhScanAt = now;
    anhCache = scanOapApp(ANH_APP, now);
    return anhCache;
}

const appRun = { dir: null, uid: null, gid: null, by: null, error: null, checkedAt: 0, procAt: 0, proc: null };

function appProcess(app, now) {
    if (appRun.proc && appRun.proc.root === app.root && now - appRun.procAt < 30000 && now >= appRun.procAt
        && fs.existsSync(path.join(CFG.proc, String(appRun.proc.pid)))) return appRun.proc;
    appRun.procAt = now;
    let found = null, pids = [];
    try { pids = fs.readdirSync(CFG.proc).filter((d) => /^\d+$/.test(d) && Number(d) !== process.pid); } catch (e) { return null; }
    const inApp = (s) => !!s && (s === app.root || s.indexOf(app.root + '/') >= 0 || s.indexOf(app.root + '\0') >= 0);
    for (let i = 0; i < pids.length; i++) {
        const pid = pids[i];
        const base = path.join(CFG.proc, pid);
        let cmd = null, cwd = null;
        try { cmd = fs.readFileSync(path.join(base, 'cmdline'), 'latin1'); } catch (e) { continue; }
        try { cwd = fs.readlinkSync(path.join(base, 'cwd')); } catch (e) {}
        if (!inApp(cmd) && !inApp(cwd)) continue;
        const st = readText(path.join(base, 'status')) || '';
        const u = /^Uid:\s+(\d+)/m.exec(st), g = /^Gid:\s+(\d+)/m.exec(st);
        if (!u || !g || Number(u[1]) === 0) continue;
        found = { root: app.root, uid: Number(u[1]), gid: Number(g[1]), pid: Number(pid) };
        break;
    }
    appRun.proc = found;
    return found;
}

function ensureAppRunDir(now, onOwnerChanged) {
    const app = findApp(now);
    if (!app) return null;
    if (appRun.dir && now - appRun.checkedAt < 5000 && now >= appRun.checkedAt) return appRun.dir;
    appRun.checkedAt = now;
    const dir = APP_RUN();
    try {
        const proc = appProcess(app, now);
        const data = fs.statSync(path.join(app.root, 'data'));
        const owner = proc ? { uid: proc.uid, gid: proc.gid } : { uid: data.uid, gid: data.gid };
        let st = null;
        try { st = fs.lstatSync(dir); } catch (e) {}
        if (st && !st.isDirectory()) { fs.unlinkSync(dir); st = null; }
        if (!st) fs.mkdirSync(dir, 0o770);
        st = fs.lstatSync(dir);
        if (st.uid !== owner.uid || st.gid !== owner.gid) fs.chownSync(dir, owner.uid, owner.gid);
        if ((st.mode & 0o777) !== 0o770) fs.chmodSync(dir, 0o770);
        const changed = appRun.uid !== owner.uid || appRun.gid !== owner.gid;
        appRun.dir = dir; appRun.uid = owner.uid; appRun.gid = owner.gid; appRun.by = proc ? 'process' : 'data'; appRun.error = null;
        if (changed) {
            log('app RAM dir ' + dir + ': ' + owner.uid + ':' + owner.gid + ' (' + appRun.by + ')');
            if (onOwnerChanged) onOwnerChanged(owner);
        }
    } catch (e) {
        if (appRun.error !== e.message) log('app RAM dir: ' + e.message);
        appRun.dir = null; appRun.error = e.message;
    }
    return appRun.dir;
}

/* ---------------- Camera Decoder (`mgu-sidecam`) Line Builders ---------------- */

function configLine(config) {
    if (!config) return null;
    const out = { op: 'config' };
    const str = ['target', 'klass', 'left', 'right', 'all', 'front'];
    const num = ['w', 'h', 'x', 'y', 'fps', 'exclusive', 'contend', 'persist', 'left_rot', 'right_rot', 'all_rot',
        'left_flip', 'right_flip', 'all_flip', 'left_sar', 'right_sar', 'all_sar', 'pair', 'pair_swap', 'left_round', 'right_round', 'left_rim', 'right_rim', 'front_rot', 'front_flip', 'front_sar', 'front_round'];
    str.forEach((k) => { if (typeof config[k] === 'string' && /^[a-z0-9_,]{1,40}$/i.test(config[k])) out[k] = config[k]; });
    num.forEach((k) => { if (Number.isFinite(config[k])) out[k] = Math.round(config[k]); });
    return JSON.stringify(out);
}

function auxLine(aux) {
    const out = { op: 'aux', side: 'none' };
    if (!aux || (aux.side !== 'left' && aux.side !== 'right')) return JSON.stringify(out);
    out.side = aux.side;
    if (typeof aux.target === 'string' && /^[a-z]{1,12}$/i.test(aux.target)) out.target = aux.target;
    if (typeof aux.crop === 'string' && /^[0-9,]{7,24}$/.test(aux.crop)) out.crop = aux.crop;
    ['w', 'h', 'x', 'y', 'fps', 'rot', 'flip', 'sar', 'round', 'rim'].forEach((k) => { if (Number.isFinite(aux[k])) out[k] = Math.round(aux[k]); });
    return JSON.stringify(out);
}

let labelSeq = null;
function copyLabel(from, bytes, seq) {
    if (seq === labelSeq) return true;
    let fd = -1;
    try {
        fd = fs.openSync(from, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size !== bytes) return false;
        const buf = Buffer.alloc(bytes);
        if (fs.readSync(fd, buf, 0, bytes, 0) !== bytes) return false;
        const to = path.join(CFG.run, 'label.bin');
        fs.writeFileSync(to + '.tmp', buf);
        fs.renameSync(to + '.tmp', to);
        labelSeq = seq;
        return true;
    } catch (e) { return false; } finally { if (fd >= 0) try { fs.closeSync(fd); } catch (e) {} }
}

function arLine(ar, nav, now, dataDir) {
    const out = { op: 'ar', mode: 'off' };
    if (!ar || typeof ar !== 'object') return JSON.stringify(out);
    const n = (k, lo, hi, d) => (Number.isFinite(ar[k]) ? Math.max(lo, Math.min(hi, Math.round(ar[k]))) : d);
    out.height_cm = n('height_cm', 20, 200, 70);
    out.pitch_x10 = n('pitch_x10', -200, 600, 80);
    out.fov = n('fov', 30, 200, 100);
    out.yaw_x10 = n('yaw_x10', -300, 300, 0);
    out.shift_cm = n('shift_cm', -150, 150, 0);
    out.curve = n('curve', 0, 100, 40);
    out.card = ar.card === 0 ? 0 : 1;
    out.white = ar.white === 0 ? 0 : 1;
    out.style = ar.style === 1 ? 1 : 0;
    out.fade = ar.fade === 1 ? 1 : 0;
    if (ar.mode === 'marks') { out.mode = 'marks'; return JSON.stringify(out); }
    if (ar.mode === 'demo') {
        const T = 13000, k = Math.floor(now / T) % 3, t = (now % T) / 1000;
        out.mode = 'route';
        out.kind = k === 2 ? 'roundabout' : 'turn';
        out.angle = k === 0 ? 90 : k === 1 ? -90 : 45;
        out.exit = k === 2 ? 2 : 0;
        out.meters = Math.max(0, Math.round(90 - t * 8.3));
        return JSON.stringify(out);
    }
    if (ar.mode !== 'route' || !nav || !nav.active || !nav.kind) return JSON.stringify(out);
    out.mode = 'route';
    out.kind = nav.kind;
    out.angle = Math.round(Number(nav.angle) || 0);
    out.exit = Math.round(Number(nav.exit) || 0);
    let m = Number.isFinite(nav.meters) ? nav.meters : -1;
    if (m >= 0 && Number.isFinite(ar.speed) && ar.speed > 0 && Number.isFinite(nav.at)) {
        const dt = Math.max(0, Math.min(8000, now - nav.at));
        m = Math.max(0, m - ar.speed / 3.6 * dt / 1000);
    }
    out.meters = m < 0 ? -1 : Math.round(m);
    const l = ar.label;
    if (dataDir && l && typeof l === 'object' && Number.isFinite(l.w) && Number.isFinite(l.h) && Number.isFinite(l.seq) && l.street === nav.street &&
        l.w >= 8 && l.w <= 1920 && l.h >= 8 && l.h <= 96 && copyLabel(path.join(dataDir, 'label.bin'), Math.round(l.w) * Math.round(l.h), l.seq)) {
        out.label = path.join(CFG.run, 'label.bin');
        out.label_w = Math.round(l.w);
        out.label_h = Math.round(l.h);
        out.label_seq = Math.round(l.seq);
    }
    return JSON.stringify(out);
}

/* ---------------- VietMap HUD State (ESP32 USB / BlueZ BLE) ---------------- */

const vmhud = {
    transport: null, connected: false, model: null, at: 0,
    limit: null, next: null, nextDist: null, camType: null, camDist: null, hint: null, alert: null, navAlert: null,
    packets: 0, bleState: 'off', bleAdapter: null, bleError: null, bleDetail: null, usbDev: null,
};

function applyNavPayload(nav, now) {
    if (!nav || typeof nav !== 'object') return;
    const text = typeof nav.nextRoad === 'string' ? nav.nextRoad : '';
    const c = vmHud.classifyNavAlert(text);
    if (!c) {
        vmhud.navAlert = null;
        return;
    }
    const rawDist = Number(nav.dist);
    const dist = Number.isFinite(rawDist) && rawDist > 0 && rawDist < 30000 ? Math.round(rawDist) : null;
    vmhud.navAlert = { kind: c.kind || null, ignored: !!c.ignored, dist, text, at: now };
}

/* ---------------- Waze on Cluster & Geometry ---------------- */

function wocStatus(now) {
    const f = path.join(CFG.wocRun, 'status.json');
    const s = readJson(f);
    if (!s) return { known: false, map: false, hud: false };
    const fresh = now - mtime(f) < CFG.wocStaleMs;
    const pct = Math.min(Number(s.hud_width_pct) || 0, 85);
    let bw = 453, bh = 200;
    if (pct > 0) {
        bw = Math.floor(HUD_W * pct / 100);
        bh = Math.floor((bw * 480 + 544) / 1088);
        if (bh > HUD_H) { bh = HUD_H; bw = Math.floor((bh * 1088 + 240) / 480); }
    }
    const ox = isFinite(Number(s.hud_x)) ? Number(s.hud_x) : 0, oy = isFinite(Number(s.hud_y)) ? Number(s.hud_y) : 0;
    const bx = Math.max(0, Math.min(HUD_W - bw, Math.floor((HUD_W - bw) / 2) + ox));
    const by = Math.max(0, Math.min(HUD_H - bh, Math.floor((HUD_H - bh) / 2) + oy));
    const suspended = s.state === 'starting' && s.reason === 'under an alert on the cluster';
    return {
        known: true, fresh, state: s.state || null, reason: s.reason || null,
        map: fresh && (s.state === 'showing' || suspended) && s.target !== 'hud' && Number(s.cluster) !== 0,
        hud: fresh && Number(s.hud) === 1 && s.hud_state === 'showing',
        guideHold: Number(s.hide_bmw_guidance) === 0 ? 0 : 1,
        hudBox: { x: bx, y: by, w: bw, h: bh },
    };
}

function parseTargetSizes(text) {
    const out = {};
    String(text || '').split(',').forEach((part) => {
        const m = /^([a-z0-9_]+):(\d+)x(\d+)$/i.exec(part.trim());
        if (m) out[m[1]] = { w: Number(m[2]), h: Number(m[3]) };
    });
    return out;
}

function geometry(d, woc, targetSizes) {
    const isOem = !d || d.place !== 'map';
    const s = SIZES[d.size] || SIZES.medium;
    const os = OEM_SIZES[d.size] || OEM_SIZES.medium;

    /* classic 1088x480 map-area sign */
    const map = { size: s.map, y: MAP_TOP, x: d.side === 'left' ? MAP_EDGE_X : MAP_W - MAP_EDGE_X - s.map };
    if (d.mapPos) { map.x = d.mapPos.x; map.y = d.mapPos.y; }
    map.x = Math.max(0, Math.min(MAP_W - s.map, map.x));
    map.y = Math.max(0, Math.min(MAP_H - s.map, map.y));

    /* HUD dimensions & scaled visible viewport (supports 800x480 slot 0x323 and 480x240 F-series slot 0x373) */
    const hudT = (targetSizes && targetSizes.hud && targetSizes.hud.w > 0 && targetSizes.hud.h > 0)
        ? targetSizes.hud : { w: HUD_W, h: HUD_H };
    const hudW = hudT.w, hudH = hudT.h;
    const hudSeen = {
        x: Math.round(HUD_SEEN.x * hudW / HUD_W),
        y: Math.round(HUD_SEEN.y * hudH / HUD_H),
        w: Math.round(HUD_SEEN.w * hudW / HUD_W),
        h: Math.round(HUD_SEEN.h * hudH / HUD_H),
    };

    /* panel (1920x720) sign: OEM bottom-left BMW SLI shelf vs classic map-offset when frontcam is on panel */
    let panel;
    if (isOem) {
        const pSize = os.panel;
        let px = OEM_PANEL_CENTER.cx - Math.round(pSize / 2);
        let py = OEM_PANEL_CENTER.cy - Math.round(pSize / 2);
        if (d.panelPos) { px = d.panelPos.x; py = d.panelPos.y; }
        panel = {
            size: pSize,
            x: Math.max(0, Math.min(PANEL_W - pSize, px)),
            y: Math.max(0, Math.min(PANEL_H - pSize, py)),
        };
    } else {
        panel = {
            size: map.size,
            x: Math.max(0, Math.min(PANEL_W - map.size, PANEL_MAP_X + map.x)),
            y: Math.max(0, Math.min(PANEL_H - map.size, PANEL_MAP_Y + map.y)),
        };
    }

    /* HUD sign: OEM lower-left beside factory speed readout vs classic WOC HUD box corner */
    let hud;
    if (isOem) {
        const hSize = hudW < 600 ? Math.max(32, Math.round(os.hud * hudW / HUD_W)) : os.hud;
        const cx = Math.round(OEM_HUD_CENTER.cx * hudW / HUD_W);
        const cy = Math.round(OEM_HUD_CENTER.cy * hudH / HUD_H);
        let hx = Math.max(hudSeen.x, Math.min(hudSeen.x + hudSeen.w - hSize, cx - Math.round(hSize / 2)));
        let hy = Math.max(hudSeen.y, Math.min(hudSeen.y + hudSeen.h - hSize, cy - Math.round(hSize / 2)));
        if (d.oemHudPos) { hx = d.oemHudPos.x; hy = d.oemHudPos.y; }
        hud = {
            size: hSize,
            x: Math.max(0, Math.min(hudW - hSize, hx)),
            y: Math.max(0, Math.min(hudH - hSize, hy)),
        };
    } else {
        const b = (woc && woc.hudBox) || { x: 173, y: 140, w: 453, h: 200 };
        let x0 = Math.max(b.x, HUD_SEEN.x), y0 = Math.max(b.y, HUD_SEEN.y);
        let x1 = Math.min(b.x + b.w, HUD_SEEN.x + HUD_SEEN.w), y1 = Math.min(b.y + b.h, HUD_SEEN.y + HUD_SEEN.h);
        if (x1 - x0 < s.hud + 16 || y1 - y0 < s.hud + 16) {
            x0 = HUD_SEEN.x; y0 = HUD_SEEN.y; x1 = HUD_SEEN.x + HUD_SEEN.w; y1 = HUD_SEEN.y + HUD_SEEN.h;
        }
        hud = { size: s.hud, y: y0 + 8, x: d.hudSide === 'right' ? x1 - s.hud - 8 : x0 + 8 };
        if (d.hudPos) { hud.x = d.hudPos.x; hud.y = d.hudPos.y; }
        hud.x = Math.max(0, Math.min(hudW - s.hud, hud.x));
        hud.y = Math.max(0, Math.min(hudH - s.hud, hud.y));
    }

    /* Alert icon: horizontally beside the sign, except in OEM lower-left HUD where the factory speed readout sits to the right */
    const beside = (pos, size, total) => {
        const gap = Math.round(size * 0.12);
        const right = pos.x + size + gap, left = pos.x - size - gap;
        const x = pos.x + size / 2 < total / 2 ? (right + size <= total ? right : left) : (left >= 0 ? left : right);
        return { size, y: pos.y, x: Math.max(0, Math.min(total - size, x)) };
    };
    const hudGap = Math.round(hud.size * 0.12);
    const oemLowerLeftHud = isOem && hud.x < Math.round(hudW * 0.28) && hud.y > Math.round(hudH * 0.5)
        && hud.y - hud.size - hudGap >= hudSeen.y;
    const hudAlert = oemLowerLeftHud
        ? { size: hud.size, x: hud.x, y: hud.y - hud.size - hudGap }
        : beside(hud, hud.size, hudW);

    return {
        map, panel, hud,
        mapAlert: beside(map, map.size, MAP_W),
        panelAlert: beside(panel, panel.size, PANEL_W),
        hudAlert,
        hudW, hudH, hudSeen,
    };
}

/* ---------------- cluster-render Sign Overlay Layers & Overspeed Opacity Pulse ---------------- */

const renderer = { installed: false, connected: false, backend: null, error: null, layers: {}, targets: {}, targetSizes: {} };
let cr = null;
const layers = {};
const BLINK = { frameMs: 50, cycleMs: 1000, minOpacity: 0.25 };
const flash = { timer: null, opacity: 1 };

function setSignOpacity(opacity) {
    if (flash.opacity === opacity) return;
    flash.opacity = opacity;
    Object.keys(layers).forEach((t) => {
        const L = layers[t];
        if (L && L.visible && cr) cr.set(L.ref, { opacity });
    });
}

function flashing(on) {
    if (on && !flash.timer) {
        const started = process.hrtime();
        flash.timer = setInterval(() => {
            const elapsed = process.hrtime(started);
            const ms = elapsed[0] * 1000 + elapsed[1] / 1e6;
            const phase = (ms % BLINK.cycleMs) / BLINK.cycleMs;
            const brightness = (1 + Math.cos(2 * Math.PI * phase)) / 2;
            const opacity = BLINK.minOpacity + (1 - BLINK.minOpacity) * brightness;
            if (cr) setSignOpacity(Math.round(opacity * 100) / 100);
        }, BLINK.frameMs);
    } else if (!on && flash.timer) {
        clearInterval(flash.timer);
        flash.timer = null;
        if (cr) setSignOpacity(1);
    }
}

function startRenderer() {
    if (cr) return true;
    if (!fs.existsSync(CFG.crClient)) { renderer.installed = false; renderer.error = 'cluster-render is not installed'; return false; }
    let ClusterRender;
    try { ClusterRender = require(CFG.crClient).ClusterRender; } catch (e) { renderer.error = 'cluster-render client: ' + e.message; return false; }
    renderer.installed = true;
    renderer.error = null;
    cr = new ClusterRender('bimmer-drive-signs', CFG.crSocket || undefined);
    cr.on('ready', () => {
        renderer.connected = true;
        renderer.backend = cr.backend || null;
        renderer.targetSizes = parseTargetSizes(cr.targets);
        log('cluster-render: connected (' + cr.backend + ', ' + cr.targets + ')');
    });
    cr.on('disconnected', () => { renderer.connected = false; log('cluster-render: disconnected'); });
    cr.on('layer', (ref, state, reason) => {
        Object.keys(layers).forEach((t) => { if (layers[t].ref === ref) renderer.layers[t] = { state, reason: reason || null }; });
    });
    cr.on('target', (name, state, holder, reason) => { renderer.targets[name] = { state, holder: holder || null, reason: reason || null }; });
    cr.on('refused', (op, ref, reason) => { renderer.error = 'cluster-render refused ' + op + ': ' + reason; log(renderer.error); });
    cr.connect();
    return true;
}

function applyLayers(want) {
    if (!cr) return;
    ['map', 'panel', 'hud'].forEach((t) => {
        const w = want[t];
        if (!w) return;
        let L = layers[t];
        if (!w.visible || !want.symbol) {
            if (t === 'panel' && L) { cr.drop(L.ref); delete layers.panel; delete renderer.layers.panel; return; }
            if (L && L.visible) { cr.set(L.ref, { visible: false, opacity: 1 }); L.visible = false; }
            return;
        }
        if (!L || L.size !== w.size) {
            if (L) cr.drop(L.ref);
            const z = t === 'hud' ? 10 : 950;
            const opts = { target: t, klass: 'overlay', z, x: w.x, y: w.y, w: w.size, h: w.size, iw: w.size, ih: w.size,
                visible: false, fps: 4, contend: false };
            if (t !== 'panel') opts.guide_hold = w.guide;
            const ref = cr.image(opts);
            if (!ref) { renderer.error = 'cluster-render client refused the ' + t + ' layer'; return; }
            L = layers[t] = { ref, size: w.size, x: w.x, y: w.y, limit: null, visible: false, guide: w.guide };
            renderer.layers[t] = { state: 'made', reason: null };
        }
        if (L.limit !== want.symbol) { cr.pixels(L.ref, null, signPixels(want.symbol, w.size)); L.limit = want.symbol; }
        if (L.x !== w.x || L.y !== w.y) { cr.set(L.ref, { x: w.x, y: w.y }); L.x = w.x; L.y = w.y; }
        if (t !== 'panel' && L.guide !== w.guide) { cr.set(L.ref, { guide_hold: w.guide }); L.guide = w.guide; }
        if (!L.visible) { cr.set(L.ref, { visible: true, opacity: flash.opacity }); L.visible = true; }
    });
    flashing(!!want.warn && (want.map.visible || (want.panel && want.panel.visible) || want.hud.visible));
    applyAlertLayers(want);
}

/* The camera alert: its own layers (they do not blink with the sign) */
const alertLayers = {};
function applyAlertLayers(want) {
    if (!cr) return;
    [['mapAlert', 'map'], ['panelAlert', 'panel'], ['hudAlert', 'hud']].forEach((pair) => {
        const k = pair[0], target = pair[1], w = want[k];
        let L = alertLayers[k];
        if (!w || !w.visible) {
            if (target === 'panel' && L) { cr.drop(L.ref); delete alertLayers[k]; return; }
            if (L && L.visible) { cr.set(L.ref, { visible: false }); L.visible = false; }
            return;
        }
        if (!L || L.size !== w.size) {
            if (L) cr.drop(L.ref);
            const opts = { target, klass: 'overlay', z: target === 'hud' ? 11 : 951, x: w.x, y: w.y, w: w.size, h: w.size,
                iw: w.size, ih: w.size, visible: false, fps: 4, contend: false };
            if (target !== 'panel') opts.guide_hold = w.guide;
            const ref = cr.image(opts);
            if (!ref) { renderer.error = 'cluster-render client refused the ' + k + ' layer'; return; }
            L = alertLayers[k] = { ref, size: w.size, x: w.x, y: w.y, key: null, visible: false, guide: w.guide };
        }
        const key = (w.kind || '') + ':' + (w.metres === null || w.metres === undefined ? '' : w.metres);
        if (L.key !== key) { cr.pixels(L.ref, null, alertPixels(w.size, w.metres, w.kind)); L.key = key; }
        if (L.x !== w.x || L.y !== w.y) { cr.set(L.ref, { x: w.x, y: w.y }); L.x = w.x; L.y = w.y; }
        if (target !== 'panel' && L.guide !== w.guide) { cr.set(L.ref, { guide_hold: w.guide }); L.guide = w.guide; }
        if (!L.visible) { cr.set(L.ref, { visible: true, opacity: 1 }); L.visible = true; }
    });
}

/* ---------------- Optional Diagnostic Probe ---------------- */

const probe = { child: null, startedAt: 0, exits: 0 };
function probeLog() { return path.join(CFG.state, 'probe.log'); }
function manageProbe(want, now) {
    if (want && !probe.child && (now - probe.startedAt > 60000 || now < probe.startedAt)) {
        probe.startedAt = now;
        mkdirp(CFG.state, 0o755);
        try {
            const child = cp.spawn(process.execPath, [path.join(__dirname, 'probe.js'), 'run', probeLog(), path.join(CFG.run, 'probe-tmp')],
                { stdio: 'ignore', env: Object.assign({}, process.env, { VMS_CATALOG: CFG.catalog, VMS_GEN: CFG.gen, VMS_SOMEIP: typeof CFG.someip === 'string' ? CFG.someip : '' }) });
            probe.child = child;
            log('probe: started (pid ' + child.pid + ')');
            child.on('exit', (code) => { if (probe.child === child) probe.child = null; probe.exits++; log('probe: ended (' + code + ')'); });
            child.on('error', () => { if (probe.child === child) probe.child = null; });
        } catch (e) { log('probe: ' + e.message); }
    } else if (!want && probe.child) {
        try { probe.child.kill('SIGTERM'); } catch (e) {}
        probe.child = null;
    }
}

/* ---------------- On-Demand Wakeup for MGU Studio (`anh-dai-dien.service`) ---------------- */

let anhWakeTriedAt = 0;
function checkAnhOnDemand(now) {
    if (now - anhWakeTriedAt < 2500) return;
    const anh = findAnhApp(now);
    if (!anh) return;
    const w = readSmallJson(path.join(anh.root, 'data', 'wake.json'));
    if (!w) return;
    const wakeAt = Number(w.j.at) || w.mtime;
    if (now - wakeAt > 8000 || now < wakeAt - 5000) return;
    const st = readJson(path.join(CFG.anhRun, 'status.json'));
    const maxStale = st && st.starting ? 25000 : 5000;
    if (st && typeof st.at === 'number' && Math.abs(now - st.at) < maxStale) return;
    anhWakeTriedAt = now;
    log('anh-dai-dien: waking on demand (MGU Studio opened)');
    cp.execFile(CFG.systemctl, ['start', CFG.anhUnit], { timeout: 10000 }, (err) => {
        if (err) log('anh-dai-dien wake: ' + err.message);
    });
}

/* ---------------- Unified Control State Parsing ---------------- */

let liveControl = null, liveControlDir = null;

function readControlState(app, now) {
    let c = liveControl, dir = liveControlDir || APP_RUN();
    const fRam = readSmallJson(path.join(APP_RUN(), 'control.json'));
    const fData = app ? readSmallJson(path.join(app.root, 'data', 'control.json')) : null;
    const ts = (x) => (x && x.j ? Date.parse(x.j.at) || x.mtime || 0 : -1);
    const fileBest = fRam && ts(fRam) >= ts(fData) ? { c: fRam.j, dir: APP_RUN(), at: ts(fRam) }
        : fData ? { c: fData.j, dir: path.join(app.root, 'data'), at: ts(fData) } : null;
    const sockAt = c ? Date.parse(c.at) || 0 : -1;
    if (fileBest && fileBest.at > sockAt) {
        c = fileBest.c;
        dir = fileBest.dir;
    }
    const saved = app ? (readJson(path.join(app.root, 'data', 'settings.json')) || {}) : {};
    const signsRaw = (c && c.signs && typeof c.signs === 'object') ? c.signs : {
        mode: saved.signMode, place: saved.signPlace, show: saved.signShow, empty: saved.signEmpty, frontcam: saved.signFrontcam,
        side: saved.signSide, hudSide: saved.signHudSide, size: saved.signSize, source: saved.signSource,
        camera: saved.signCamera, bmwmap: saved.signBmwMap, minLimit: saved.signMinLimit,
        warn: saved.signWarn, probe: saved.signProbe, tlaCountry: saved.tlaCountry,
        panelX: saved.signPanelX, panelY: saved.signPanelY,
        mapX: saved.signMapX, mapY: saved.signMapY,
        oemHudX: saved.signOemHudX, oemHudY: saved.signOemHudY,
        hudX: saved.signHudX, hudY: saved.signHudY,
    };
    const sv = Object.assign({}, SIGN_DEFAULTS);
    Object.keys(SIGN_DEFAULTS).forEach((k) => { if (signsRaw[k] !== undefined && signsRaw[k] !== null) sv[k] = signsRaw[k]; });
    const pos = (x, y) => (Number.isFinite(Number(signsRaw[x])) && signsRaw[x] !== null && Number.isFinite(Number(signsRaw[y])) && signsRaw[y] !== null
        ? { x: Math.round(Number(signsRaw[x])), y: Math.round(Number(signsRaw[y])) } : null);

    const hasExplicitSource = signsRaw.source !== undefined && signsRaw.source !== null;
    const srcMode = ['auto', 'vietmap', 'vietmap_only', 'bmw_only'].indexOf(sv.source) >= 0 ? sv.source : 'auto';
    const allowCam = srcMode === 'vietmap_only' ? false : (hasExplicitSource ? true : sv.camera !== 'off');
    const allowBmwMap = srcMode === 'vietmap_only' ? false : (hasExplicitSource ? true : sv.bmwmap !== 'off');
    const allowVmHud = srcMode !== 'bmw_only';

    const signPlaceVal = sv.place === 'map' ? 'map' : sv.place === 'oem_plus' ? 'oem_plus' : 'oem';
    const signDesired = {
        app: app ? app.id : null,
        on: sv.mode !== 'off',
        place: signPlaceVal,
        show: ['both', 'cluster', 'hud'].indexOf(sv.show) >= 0 ? sv.show : 'both',
        side: sv.side === 'left' ? 'left' : 'right',
        hudSide: sv.hudSide === 'right' ? 'right' : 'left',
        size: SIZES[sv.size] ? sv.size : 'medium',
        source: srcMode,
        vmhud: allowVmHud,
        camera: allowCam,
        probe: sv.probe === 'on',
        bmwMap: allowBmwMap,
        empty: sv.empty === 'hide' ? 'hide' : 'dashes',
        frontcam: sv.frontcam !== 'off',
        minLimit: Number(sv.minLimit) === 5 ? 5 : 10,
        tlaCountry: sv.tlaCountry === 'off' ? 'off' : sv.tlaCountry === 'us' ? 'us' : 'de',
        warn: Object.prototype.hasOwnProperty.call(WARN_MAP, String(sv.warn)) ? WARN_MAP[String(sv.warn)] : 5,
        panelPos: pos('panelX', 'panelY'),
        mapPos: pos('mapX', 'mapY'),
        oemHudPos: pos('oemHudX', 'oemHudY'),
        hudPos: pos('hudX', 'hudY'),
    };

    // Sign placement preview / live drag
    const pv = c && c.preview && typeof c.preview === 'object' ? c.preview : null;
    const pvFresh = !!(pv && pv.at && now - Date.parse(pv.at) < 4000 && now >= Date.parse(pv.at) - 2000);
    const pvDrag = pvFresh && pv.drag && (pv.drag.t === 'panel' || pv.drag.t === 'map' || pv.drag.t === 'hud') && Number.isFinite(pv.drag.x) && Number.isFinite(pv.drag.y)
        ? { t: pv.drag.t, x: Math.round(pv.drag.x), y: Math.round(pv.drag.y) } : null;

    // VietMap Center Screen Mirror desired state
    const vmcRaw = (c && c.vmc && typeof c.vmc === 'object') ? c.vmc : { mode: saved.vmcMode, view: saved.vmcView };
    const vmcDesired = {
        on: vmcRaw.mode === 'on',
        view: wocMirror.VIEWS[vmcRaw.view] ? vmcRaw.view : 'fit',
    };

    // Camera view & heartbeat freshness
    let view = 'none', why = '';
    const config = c && c.config && typeof c.config === 'object' ? c.config : null;
    const ar = c && c.ar && typeof c.ar === 'object' ? c.ar : null;
    const aux = c && c.aux && typeof c.aux === 'object' ? c.aux : null;
    const appSpeed = c && Number.isFinite(c.speed) && c.speed >= 0 && c.speed < 400 && c.at && (now - Date.parse(c.at) < 3000) ? c.speed : null;

    if (!app) why = 'the app is not installed';
    else if (!c) why = 'the app has not started yet';
    else {
        const wantView = VIEWS.indexOf(c.view) >= 0 ? c.view : 'none';
        if (wantView !== 'none') {
            const age = now - (Date.parse(c.at) || 0);
            if (age >= -1500 && age <= CFG.staleMs) view = wantView;
            else why = 'the app stopped confirming the view';
        }
    }

    return { view, why, config, ar, aux, dir, signDesired, pvFresh, pvDrag, vmcDesired, appSpeed, snapPath: c && typeof c.snap === 'string' ? c.snap : '' };
}

/* ---------------- Main Service Loop ---------------- */

const camState = signsCam.createState({ holdKm: CFG.camHoldKm });
let lastSignSummary = { shown: [], why: '', limit: null, symbol: null };

function ownSpeed(now) {
    const s = signsCam.speed(camState, now);
    if (s !== null) return s;
    return camState.speed !== null && camState.speed <= 3 && now - camState.speedAt < 60000 && now >= camState.speedAt ? camState.speed : null;
}

function tlLabel(color) {
    const c = Number(color);
    if (c === 1) return 'Đèn ĐỎ';
    if (c === 2) return 'Đèn VÀNG';
    if (c === 3) return 'Đèn XANH';
    if (c === 4) return 'Đèn ĐỎ-VÀNG';
    return 'Đèn giao thông';
}

function tlAlertKind(color) {
    const c = Number(color);
    if (c === 1) return 'tl_red';
    if (c === 2) return 'tl_yellow';
    if (c === 3) return 'tl_green';
    if (c === 4) return 'tl_red_yellow';
    return 'traffic_light';
}

function decideSigns(ctrl, nativeState, nativeFresh, now) {
    const d = Object.assign({}, ctrl.signDesired);
    if (d.place !== 'map' && d.place !== 'oem_plus') d.place = 'oem';
    const place = d.place;
    const isOemNative = place === 'oem' || place === 'oem_plus';
    camState.minLimit = d.minLimit;
    if (ctrl.pvDrag) {
        if (ctrl.pvDrag.t === 'panel') d.panelPos = { x: ctrl.pvDrag.x, y: ctrl.pvDrag.y };
        else if (ctrl.pvDrag.t === 'map') d.mapPos = { x: ctrl.pvDrag.x, y: ctrl.pvDrag.y };
        else if (ctrl.pvDrag.t === 'hud') d[isOemNative ? 'oemHudPos' : 'hudPos'] = { x: ctrl.pvDrag.x, y: ctrl.pvDrag.y };
    }
    const woc = wocStatus(now);
    const frontCamShown = !!(nativeFresh && nativeState && Number(nativeState.shown) === 1 && nativeState.view === 'front' && (!nativeState.layer || nativeState.layer === 'shown'));
    const frontTarget = frontCamShown ? (nativeState.target === 'panel' ? 'panel' : 'map') : null;
    const frontOn = d.on && d.frontcam && frontCamShown;
    const clusterSurface = woc.map || frontOn;
    const vmhudAllowed = d.vmhud !== false;
    const vmhudFresh = !!(vmhudAllowed && vmhud.at && now - vmhud.at < (vmhud.connected ? 60000 : CFG.vmhudStaleMs));
    const vmhudLimit = vmhudFresh && vmhud.limit ? vmhud.limit : 0;
    const placing = ctrl.pvFresh;

    const camLimit = d.on && d.camera ? signsCam.current(camState, now, log) : 0;
    const mapLimit = d.on && d.bmwMap ? signsCam.mapCurrent(camState, now, d.camera) : 0;

    const preferVmHud = d.source === 'vietmap' || d.source === 'vietmap_only';
    const source = preferVmHud
        ? (vmhudLimit ? 'vmhud' : camLimit ? 'camera' : mapLimit ? 'bmwmap' : placing ? 'preview' : null)
        : (camLimit ? 'camera' : vmhudLimit ? 'vmhud' : mapLimit ? 'bmwmap' : placing ? 'preview' : null);
    const limit = preferVmHud
        ? (vmhudLimit || camLimit || mapLimit || (placing ? PREVIEW_LIMIT : null))
        : (camLimit || vmhudLimit || mapLimit || (placing ? PREVIEW_LIMIT : null));
    const symbol = limit || (d.on && d.empty !== 'hide' && !placing ? '---' : null);
    const g = geometry(d, woc, renderer.targetSizes);
    const wantMap = d.on && d.show !== 'hud', wantHud = d.on && d.show !== 'cluster';
    const showOk = renderer.installed !== false && !!symbol;
    const spd = ownSpeed(now) !== null ? ownSpeed(now) : ctrl.appSpeed;
    const over = !!limit && !placing && d.warn !== null && spd !== null && spd > limit + d.warn;
    const onPanel = !isOemNative && frontOn && frontTarget === 'panel';
    const guideHold = woc.known && woc.guideHold === 0 ? 0 : 1;

    /* Native OEM mode (`oem` / `oem_plus`) NEVER opens the fullscreen `panel` (`0x203`) layer for signs,
       so right-dial TPMS stays intact, cluster lag is zero, and HUD (`0x323`) is unlocked.
       Speed limits are injected directly over SOME/IP `0xb51d` and camera alerts via `0xfb35`. */
    const map = Object.assign({
        visible: isOemNative
            ? (showOk && wantMap && frontOn && frontTarget !== 'panel')
            : (showOk && wantMap && clusterSurface && !onPanel),
        guide: guideHold,
    }, g.map);
    const panel = Object.assign({ visible: !isOemNative && showOk && wantMap && onPanel, guide: 1 }, g.panel);
    const hud = Object.assign({ visible: !isOemNative && showOk && wantHud && woc.hud, guide: guideHold }, g.hud);

    /* camera & road alerts (VietMap HUD cmd 0x01 refined by cmd 0x40) */
    const freshNav = (vmhud.navAlert && now - vmhud.navAlert.at <= VMHUD_NAV_ALERT_STALE_MS && now >= vmhud.navAlert.at - 2000) ? vmhud.navAlert : null;
    const alert = d.on && vmhudFresh && vmhud.connected && !placing ? vmHud.mergeAlerts(vmhud.alert, freshNav) : null;
    const alertOk = renderer.installed !== false && !!alert;
    const alertKind = alert ? vmHud.alertKind(alert) : null;
    const mapAlert = Object.assign({
        visible: place === 'oem'
            ? (alertOk && wantMap && frontOn && frontTarget !== 'panel')
            : (alertOk && wantMap && clusterSurface && !onPanel),
        guide: guideHold,
        metres: null,
        kind: alertKind,
    }, g.mapAlert);
    const panelAlert = Object.assign({ visible: !isOemNative && alertOk && wantMap && onPanel, guide: 1, metres: null, kind: alertKind }, g.panelAlert);
    const hudAlert = Object.assign({
        visible: place === 'oem' ? false : (alertOk && wantHud && woc.hud),
        guide: guideHold,
        metres: alert && alert.dist ? alertMetres(alert.dist) : null,
        kind: alertKind,
    }, g.hudAlert);

    const vmSliLimit = (isOemNative && d.on && !placing && source === 'vmhud' && vmhudLimit) ? vmhudLimit : null;
    const tlFresh = (isOemNative && d.on && !placing && d.tlaCountry !== 'off'
        && camState.tl && camState.tl.active && camState.tl.at
        && now >= camState.tl.at - 2000 && (now - camState.tl.at) < 2500) ? camState.tl : null;
    const oemInject = {
        active: isOemNative && d.on,
        sliLimit: vmSliLimit,
        sliNext: vmSliLimit && vmhudFresh && vmhud.next ? vmhud.next : null,
        sliNextDist: vmSliLimit && vmhudFresh && vmhud.nextDist ? vmhud.nextDist : null,
        alert: (isOemNative && d.on && !placing && alert) ? {
            kind: alertKind || 'camera',
            label: vmHud.alertHint(alert) || 'Camera phía trước',
            dist: alert.dist || null,
            speed: alert.speed || null,
        } : (tlFresh ? {
            kind: tlAlertKind(tlFresh.color),
            label: tlLabel(tlFresh.color),
            dist: tlFresh.dist,
            speed: null,
        } : null),
        speedKmh: spd,
        country: d.tlaCountry === 'off' ? null : (d.tlaCountry === 'us' ? 'us' : 'de'),
    };

    let why = '';
    if (!d.on) why = 'off in the app';
    else if (placing && !limit) why = '';
    else if (placing && !isOemNative) why = !renderer.installed ? 'cluster-render is not installed'
        : (!woc.known && !frontCamShown) ? 'Waze on cluster is not installed'
            : (!(wantMap && clusterSurface) && !(wantHud && woc.hud)) ? 'Waze on cluster shows no map there' : '';
    else if (!isOemNative && !renderer.installed) why = 'cluster-render is not installed';
    else if (!isOemNative && limit && !woc.known && !frontCamShown) why = 'Waze on cluster is not installed';
    else if (!isOemNative && limit && !(wantMap && clusterSurface) && !(wantHud && woc.hud)) why = 'Waze on cluster shows no map there';
    else if (!limit && !vmhudAllowed) why = 'no sign on this road';
    else if (!limit && (!vmhud.at || !vmhud.connected)) why = d.bmwMap && camState.map.ready ? 'no sign on this road' : 'no hud yet';
    else if (!limit && !vmhudFresh) why = d.bmwMap && camState.map.ready ? 'no sign on this road' : 'the hud stopped sending';
    else if (!limit) why = 'no sign in VietMap';

    return {
        d, woc, frontCamShown, frontTarget, placing, speed: spd, over, source, limit, symbol, map, panel, hud, why,
        alert, mapAlert, panelAlert, hudAlert, oemInject,
        hudW: g.hudW, hudH: g.hudH, hudSeen: g.hudSeen,
    };
}

function ensureCompatSymlink() {
    if (!CFG.compatSignRun || CFG.compatSignRun === CFG.run) return;
    try {
        let st = null;
        try { st = fs.lstatSync(CFG.compatSignRun); } catch (e) {}
        if (st && st.isDirectory() && !st.isSymbolicLink()) {
            try { fs.unlinkSync(path.join(CFG.compatSignRun, 'status.json')); } catch (e) {}
            try { fs.rmdirSync(CFG.compatSignRun); st = null; } catch (e) {}
        }
        if (!st) fs.symlinkSync(CFG.run, CFG.compatSignRun);
    } catch (e) {}
}

function systemStopping() {
    const r = cp.spawnSync(CFG.systemctl, ['is-system-running'], { timeout: 3000, encoding: 'utf8' });
    return /stopping/.test(String(r.stdout || ''));
}

function run() {
    mkdirp(CFG.run, 0o755);
    mkdirp(CFG.state, 0o755);
    ensureCompatSymlink();
    log('bimmer-drive ' + VERSION + ' (node ' + process.version + ')');

    let child = null, out = '', startedAt = 0, delay = 0, restartTimer = null, quitting = false;
    let native = null, nativeAt = 0, note = 'starting the decoder', lastSnap = null;
    let sentConfig = null, sentView = null, sentViewAt = 0, sentAr = null, sentArAt = 0, sentAux = null, sentAuxAt = 0, lastSnapReq = '';
    let pictures = null, picturesAt = 0, fps = 0;
    let ctlServer = null, ctlBoundOwner = '';
    let adasGuardConfirmed = false;
    let navGuardConfirmed = false;

    const mirror = wocMirror.createMirror({
        run: CFG.run, grabber: CFG.grabber, systemctl: CFG.systemctl, wocDir: CFG.wocDir, wayland: CFG.wayland, log,
    });

    const someipHub = CFG.camera ? signsCam.start(camState, {
        run: CFG.run, catalog: CFG.catalog, gen: CFG.gen, someip: CFG.someip, log,
        onNav: () => { try { coordinate(Date.now()); } catch (e) {} },
    }) : null;
    const oem = someipHub ? oemBridge.createOemBridge({ someipHub, run: CFG.run, catalog: CFG.catalog, log }) : null;

    function sendSidecam(line) {
        if (!child) return false;
        try { child.stdin.write(line + '\n'); return true; } catch (e) { return false; }
    }

    function openControlSocket(owner) {
        if (!appRun.dir) return;
        const ownerKey = (owner ? owner.uid + ':' + owner.gid : '') + '@' + CTL_SOCK();
        if (ctlServer && ctlBoundOwner === ownerKey && fs.existsSync(CTL_SOCK())) return;
        if (ctlServer) { try { ctlServer.close(); } catch (e) {} ctlServer = null; }
        try { fs.unlinkSync(CTL_SOCK()); } catch (e) {}
        const srv = net.createServer((conn) => {
            let buf = '';
            conn.on('data', (chunk) => {
                buf += chunk.toString('utf8');
                if (buf.length > 131072) buf = '';
                let nl;
                while ((nl = buf.indexOf('\n')) >= 0) {
                    const line = buf.slice(0, nl);
                    buf = buf.slice(nl + 1);
                    if (!line) continue;
                    let j = null;
                    try { j = JSON.parse(line); } catch (e) { continue; }
                    if (!j || typeof j !== 'object') continue;
                    liveControl = j;
                    liveControlDir = APP_RUN();
                    try { coordinate(Date.now()); } catch (e) { log('ctl tick: ' + e.message); }
                }
            });
            conn.on('error', () => {});
        });
        srv.on('error', (e) => log('ctl.sock: ' + e.message));
        srv.listen(CTL_SOCK(), () => {
            try {
                if (owner) fs.chownSync(CTL_SOCK(), owner.uid, owner.gid);
                fs.chmodSync(CTL_SOCK(), 0o660);
                ctlBoundOwner = ownerKey;
            } catch (e) { log('ctl.sock perm: ' + e.message); }
        });
        ctlServer = srv;
    }

    function startSidecam() {
        restartTimer = null;
        if (quitting || child) return;
        if (!fs.existsSync(CFG.bin)) {
            note = 'mgu-sidecam is missing (' + CFG.bin + ')';
            log(note);
            restartTimer = setTimeout(startSidecam, RESTART_MAX_MS);
            return;
        }
        startedAt = Date.now();
        sentConfig = null; sentView = null; sentAr = null; sentAux = null; native = null; pictures = null; fps = 0;
        if (!/\.js$/.test(CFG.bin)) {
            const pr = cp.spawnSync(CFG.bin, ['--version'], { timeout: 10000, encoding: 'utf8' });
            if (pr.error || pr.status !== 0) {
                const said = String((pr.stderr || '') + (pr.error ? pr.error.message : '')).split('\n').filter(Boolean)[0] || 'exit ' + pr.status;
                note = 'mgu-sidecam cannot start: ' + said.slice(0, 200);
                log(note);
                restartTimer = setTimeout(startSidecam, RESTART_MAX_MS);
                return;
            }
            if (!startSidecam.said) { startSidecam.said = true; log('mgu-sidecam ' + String(pr.stdout).trim()); }
        }
        let c;
        try {
            c = /\.js$/.test(CFG.bin) ? cp.spawn(process.execPath, [CFG.bin].concat(CFG.args), { stdio: ['pipe', 'pipe', 'inherit'] })
                : cp.spawn(CFG.bin, CFG.args, { stdio: ['pipe', 'pipe', 'inherit'] });
        } catch (e) { ended('spawn: ' + e.message); return; }
        child = c;
        log('mgu-sidecam started (pid ' + c.pid + ')');
        c.on('error', (e) => { if (child === c) ended('error: ' + e.message); });
        c.on('close', (code, sig) => { if (child === c) ended('exit ' + code + (sig ? ' ' + sig : '')); });
        c.stdin.on('error', () => {});
        c.stdout.on('data', (d) => {
            out += d;
            if (out.length > 262144 && out.indexOf('\n') < 0) out = '';
            for (let n; (n = out.indexOf('\n')) >= 0; out = out.slice(n + 1)) {
                let j = null;
                try { j = JSON.parse(out.slice(0, n)); } catch (e) { continue; }
                if (!j) continue;
                const t = Date.now();
                if (j.ev === 'status') {
                    native = j;
                    nativeAt = t;
                    if (typeof j.pictures === 'number') {
                        if (pictures !== null && t - picturesAt >= 900) {
                            fps = Math.max(0, Math.round((j.pictures - pictures) * 1000 / (t - picturesAt)));
                            pictures = j.pictures; picturesAt = t;
                        } else if (pictures === null) { pictures = j.pictures; picturesAt = t; }
                    }
                    try { coordinate(t); } catch (e) { log('status coordinate: ' + e.message); }
                } else if (j.ev === 'snap') {
                    lastSnap = { at: new Date(t).toISOString(), ok: !!j.ok, w: j.w || 0, h: j.h || 0, path: j.path || '' };
                }
            }
        });
    }

    function ended(why) {
        const now = Date.now();
        child = null; out = ''; native = null;
        delay = now - startedAt < YOUNG_MS ? Math.min(RESTART_MAX_MS, (delay || RESTART_MS / 2) * 2) : RESTART_MS;
        note = 'decoder ended (' + why + '), again in ' + Math.round(delay / 1000) + ' s';
        log('mgu-sidecam ended (' + why + '): again in ' + delay + ' ms');
        if (!quitting) restartTimer = setTimeout(startSidecam, delay);
    }

    let lastWriteAt = 0, lastStatusKey = '';

    function coordinate(now) {
        if (!cr) startRenderer();
        const app = findApp(now);
        ensureAppRunDir(now, (owner) => openControlSocket(owner));
        if (appRun.dir && !ctlServer) openControlSocket({ uid: appRun.uid, gid: appRun.gid });
        checkAnhOnDemand(now);

        const ctrl = readControlState(app, now);
        const navInfo = someipHub ? someipHub.navState(now) : { wanted: false, state: 'not started', ifaces: [], proxies: [], note: '', raw: '', last: null, age: -1 };
        if (someipHub) someipHub.setNavWanted(!!(ctrl.ar && ctrl.ar.nav), now);

        if (child) {
            const cl = configLine(ctrl.config);
            if (cl && cl !== sentConfig && sendSidecam(cl)) sentConfig = cl;
            const al = arLine(ctrl.view === 'front' ? ctrl.ar : null, navInfo.last, now, ctrl.dir || null);
            if (al !== sentAr && now - sentArAt >= 180 && sendSidecam(al)) { sentAr = al; sentArAt = now; }
            const xl = auxLine(ctrl.view === 'front' ? ctrl.aux : null);
            if (xl !== sentAux || (ctrl.view === 'front' && ctrl.aux && now - sentAuxAt >= 1000)) {
                if (sendSidecam(xl)) { sentAux = xl; sentAuxAt = now; }
            }
            if (ctrl.view !== sentView || (ctrl.view !== 'none' && now - sentViewAt >= 1000)) {
                if (sendSidecam(JSON.stringify({ op: 'view', side: ctrl.view }))) {
                    if (ctrl.view !== sentView) log('camera view -> ' + ctrl.view);
                    sentView = ctrl.view; sentViewAt = now;
                }
            }
            if (ctrl.snapPath && ctrl.snapPath !== lastSnapReq) {
                lastSnapReq = ctrl.snapPath;
                sendSidecam(JSON.stringify({ op: 'snap', path: ctrl.snapPath }));
            }
        }

        const vmc = mirror.update(ctrl.vmcDesired.on, ctrl.vmcDesired.view, now);
        const nativeFresh = !!(child && native && now - nativeAt < 3000);
        const s = decideSigns(ctrl, nativeFresh ? native : null, nativeFresh, now);
        if (CFG.camera) manageProbe(s.d.probe, now);
        applyLayers({ symbol: s.symbol, map: s.map, panel: s.panel, hud: s.hud, warn: s.over, mapAlert: s.mapAlert, panelAlert: s.panelAlert, hudAlert: s.hudAlert });

        const extNavActive = !!(navInfo && navInfo.last && navInfo.last.active);
        if (oem) oem.update(Object.assign({}, s.oemInject, { extNavActive }), now);
        const oemSt = oem ? oem.status() : null;
        if (oemSt && oemSt.adasUp && !adasGuardConfirmed) {
            adasGuardConfirmed = true;
            try {
                const gsPath = path.join(CFG.state, 'adas-guard.state');
                if (fs.existsSync(gsPath) && String(readText(gsPath) || '').trim() !== '0') {
                    writeAtomic(gsPath, '0\n', 0o644);
                }
            } catch (e) {}
        }
        if (oemSt && oemSt.pmgUp && !navGuardConfirmed) {
            navGuardConfirmed = true;
            try {
                const ngsPath = path.join(CFG.state, 'nav-guard.state');
                if (fs.existsSync(ngsPath) && String(readText(ngsPath) || '').trim() !== '0') {
                    writeAtomic(ngsPath, '0\n', 0o644);
                }
            } catch (e) {}
        }

        const shown = [];
        if (s.map.visible || s.panel.visible) shown.push('map');
        if (s.hud.visible) shown.push('hud');
        if (s.oemInject && s.oemInject.active && (s.oemInject.sliLimit || s.oemInject.alert)) shown.push('oem');
        lastSignSummary = { shown, why: s.why, limit: s.limit, symbol: shown.length ? s.symbol : null };

        const statusKey = JSON.stringify([
            sentView, fps, nativeFresh ? native.shown : 0, nativeFresh ? native.layer : '', nativeFresh ? native.aux_shown : 0,
            lastSignSummary, s.over, s.source, s.d.place, vmhud.connected, vmhud.limit, s.hudAlert.metres,
            s.panelAlert.kind, s.panelAlert.visible, s.mapAlert.kind, s.mapAlert.visible, s.hudAlert.visible,
            vmhud.bleState, vmhud.bleDetail, vmhud.usbDev,
            vmc.on, vmc.running, vmc.error, navInfo.state, navInfo.last,
            oemSt ? [oemSt.adasUp, oemSt.sliLimit, oemSt.pmgUp, oemSt.alertKind, oemSt.alertDist, oemSt.adasError, oemSt.pmgError, oemSt.country, oemSt.countryError] : null,
            camState.tl ? [camState.tl.active, camState.tl.color, camState.tl.dist] : null,
        ]);
        if (statusKey !== lastStatusKey || now - lastWriteAt >= 950) {
            lastStatusKey = statusKey;
            lastWriteAt = now;
            writeUnifiedStatus(app, s, vmc, navInfo, nativeFresh ? native : null, oemSt, now);
        }
        return s;
    }

    function writeUnifiedStatus(app, s, vmc, navInfo, nativeObj, oemSt, now) {
        const st = {
            at: new Date(now).toISOString(),
            version: VERSION,
            tool: VERSION,
            app: app ? app.id : null,
            view: sentView || 'none',
            fps,
            note: child ? '' : note,
            native: nativeObj,
            snap: lastSnap,
            nav: navInfo,
            vmc,
            oem: oemSt,
            settings: s.d,
            vmhud: {
                transport: vmhud.transport,
                connected: vmhud.connected,
                model: vmhud.model,
                at: vmhud.at ? new Date(vmhud.at).toISOString() : null,
                ago_ms: vmhud.at ? now - vmhud.at : null,
                limit: vmhud.limit,
                alert: s.alert,
                nav_alert: vmhud.navAlert,
                alert_shown: [(s.mapAlert.visible || s.panelAlert.visible) ? 'map' : null, s.hudAlert.visible ? 'hud' : null].filter(Boolean),
                next: vmhud.next,
                next_dist: vmhud.nextDist,
                cam_type: vmhud.camType,
                cam_dist: vmhud.camDist,
                hint: vmHud.alertHint(s.alert),
                packets: vmhud.packets,
                bleState: vmhud.bleState,
                bleAdapter: vmhud.bleAdapter,
                bleError: vmhud.bleError,
                bleDetail: vmhud.bleDetail,
                usbDev: vmhud.usbDev,
            },
            limit: s.limit,
            symbol: lastSignSummary.symbol,
            shown: lastSignSummary.shown,
            cluster_target: s.panel.visible ? 'panel' : s.map.visible ? 'map' : null,
            why: s.why,
            waze: { known: s.woc.known, fresh: s.woc.fresh, state: s.woc.state || null, map: s.woc.map, hud: s.woc.hud, hudBox: s.woc.hudBox || null },
            xinhan: { known: !!nativeObj, fresh: !!nativeObj, front: s.frontCamShown, target: s.frontTarget },
            placing: s.placing,
            geometry: {
                place: s.d.place,
                panel: { x: s.panel.x, y: s.panel.y, size: s.panel.size, w: PANEL_W, h: PANEL_H, placed: !!s.d.panelPos },
                map: { x: s.map.x, y: s.map.y, size: s.map.size, w: MAP_W, h: MAP_H, placed: !!s.d.mapPos },
                hud: { x: s.hud.x, y: s.hud.y, size: s.hud.size, w: s.hudW, h: s.hudH, placed: !!(s.d.place !== 'map' ? s.d.oemHudPos : s.d.hudPos), seen: s.hudSeen },
            },
            renderer: {
                installed: renderer.installed, connected: renderer.connected, backend: renderer.backend, error: renderer.error,
                layers: renderer.layers, targets: renderer.targets,
            },
            source: s.source,
            speed: s.speed,
            over: s.over,
            speed_own: ownSpeed(now) !== null,
            probe: { on: s.d.probe, running: !!probe.child, bytes: (() => { try { return fs.statSync(probeLog()).size; } catch (e) { return 0; } })() },
            camera: {
                on: s.d.camera, ready: camState.ready, error: camState.error, up: camState.up, limit: camState.limit, low: camState.low || 0,
                at: camState.at ? new Date(camState.at).toISOString() : null, km: Math.round(camState.km * 10) / 10, seen: camState.signs,
                events: camState.events, last_event: camState.lastEventAt ? new Date(camState.lastEventAt).toISOString() : null,
            },
            bmwmap: {
                on: s.d.bmwMap, ready: camState.map.ready, error: camState.map.error, up: camState.up.map, cls: camState.map.cls,
                limit: signsCam.mapCurrent(camState, now, s.d.camera), read: camState.map.limit, low: camState.map.low || 0,
                unit: camState.map.unit, match: camState.map.match, next: camState.map.next, next_limit: camState.map.nextLimit || 0,
                ago_ms: camState.map.at ? now - camState.map.at : null, events: camState.map.events, periodic: camState.map.periodic,
            },
            tl: camState.tl ? {
                ready: !!camState.tl.ready, up: camState.up.tl, active: !!camState.tl.active, id: camState.tl.id,
                dist: camState.tl.dist, color: camState.tl.color, status: camState.tl.status, arrow: camState.tl.arrow,
                quality: camState.tl.quality, ago_ms: camState.tl.at ? now - camState.tl.at : null,
                events: camState.tl.events || 0, error: camState.tl.error || null,
            } : null,
        };
        try { writeAtomic(STATUS_FILE(), JSON.stringify(st) + '\n', 0o644); } catch (e) {}
    }

    function onVmHudEvent(transport, ev) {
        const now = Date.now();
        vmhud.at = now;
        vmhud.transport = transport;
        vmhud.packets++;
        if (ev.kind === 'handshake') {
            vmhud.connected = true;
            vmhud.model = ev.model || 'H1N';
            log('vm-hud (' + transport + '): connected ' + vmhud.model);
        } else if (ev.kind === 'camera') {
            vmhud.connected = true;
            const newLimit = ev.limit ? ev.limit : null;
            if (vmhud.limit !== newLimit) log('vm-hud (' + transport + '): sign -> ' + (newLimit || 'none'));
            vmhud.limit = newLimit;
            vmhud.next = ev.next || null;
            vmhud.nextDist = ev.nextDist !== undefined ? ev.nextDist : null;
            vmhud.camType = ev.camType !== undefined ? ev.camType : null;
            vmhud.camDist = ev.camDist !== undefined ? ev.camDist : null;
            vmhud.hint = ev.hint || null;
        } else if (ev.kind === 'nav' && ev.nav) {
            vmhud.connected = true;
            applyNavPayload(ev.nav, now);
        }
        try { coordinate(now); } catch (e) { log('vmhud tick: ' + e.message); }
    }

    let bluezHud = null;
    let serialBridge = null;
    const vmHudRawFilter = vmHud.createRawFilter();
    if (CFG.vmHud) {
        bluezHud = dbusBluezHud.createBluezHud({
            socketPath: CFG.dbusSock,
            sysBtDir: CFG.vmhudSysBt,
            log,
            onState: (st) => {
                if (st.bleState !== undefined) vmhud.bleState = st.bleState;
                if (st.bleAdapter !== undefined) vmhud.bleAdapter = st.bleAdapter;
                if (st.bleError !== undefined) vmhud.bleError = st.bleError;
                if (st.bleDetail !== undefined) vmhud.bleDetail = st.bleDetail;
                try { coordinate(Date.now()); } catch (e) {}
            },
            onUpdate: (ev) => onVmHudEvent('ble', ev),
        });
        serialBridge = vmHud.createSerialBridge({
            device: CFG.vmhudSerial,
            devDir: CFG.vmhudDevDir,
            sysTtyDir: CFG.vmhudSysTty,
            log,
            onState: (st) => {
                if (st.usbDev !== undefined) vmhud.usbDev = st.usbDev;
                if (!st.usbDev && vmhud.transport === 'usb') {
                    vmhud.connected = false;
                    vmhud.limit = null;
                    vmhud.alert = null;
                    vmhud.navAlert = null;
                }
                try { coordinate(Date.now()); } catch (e) {}
            },
            onFrame: (ev) => onVmHudEvent('usb', ev),
            onRaw: (msg) => {
                const now = Date.now();
                if (msg && msg.dir === 'rx' && typeof msg.hex === 'string' && msg.hex.length >= 64 && msg.hex.length <= 600
                    && msg.hex.slice(0, 8).toLowerCase() === 'a55a37c3' && msg.hex.slice(24, 26).toLowerCase() === '40'
                    && /^[0-9a-fA-F]+$/.test(msg.hex)) {
                    const nav = vmHud.parseNavFrame(Buffer.from(msg.hex, 'hex'));
                    if (nav) {
                        vmhud.at = now;
                        vmhud.transport = 'usb';
                        vmhud.connected = true;
                        applyNavPayload(nav, now);
                        try { coordinate(now); } catch (e) {}
                    }
                }
                appendVmHudRaw(vmHudRawFilter(msg, now));
            },
            onJson: (msg) => {
                const now = Date.now();
                /* camAgeMs (bridge firmware): ms since VietMap last sent a sign; -1 = never. A sign the
                   phone stopped sending (app closed, phone out of range) must not stay on the cluster. */
                const age = Number(msg.camAgeMs);
                const stale = msg.camAgeMs !== undefined && (!Number.isFinite(age) || age < 0 || age > VMHUD_SIGN_STALE_MS);
                const connected = msg.connected !== false;
                const lim = (!connected || stale) ? NaN : Number(msg.limit);
                vmhud.at = now;
                vmhud.transport = 'usb';
                vmhud.connected = connected;
                vmhud.model = typeof msg.model === 'string' ? msg.model.slice(0, 20) : (vmhud.model || 'H1N');
                vmhud.limit = Number.isInteger(lim) && lim >= 5 && lim <= 199 ? lim : null;
                if (!connected) {
                    vmhud.navAlert = null;
                } else if (msg.nav && typeof msg.nav === 'object') {
                    const navAge = Number(msg.nav.ageMs);
                    if (msg.nav.ageMs !== undefined && Number.isFinite(navAge) && navAge >= 0 && navAge <= VMHUD_NAV_ALERT_STALE_MS) {
                        applyNavPayload({ dir: msg.nav.dir, dist: msg.nav.dist, nextRoad: msg.nav.next, currentRoad: msg.nav.road }, now - navAge);
                    } else if (vmhud.navAlert && now - vmhud.navAlert.at > VMHUD_NAV_ALERT_STALE_MS) {
                        vmhud.navAlert = null;
                    }
                }
                /* bridge v2+: the tuples as VietMap sent them; the sign is the type-0 one, anything else near is an alert */
                const split = vmHud.splitCams(msg.cams);
                const prevAlert = vmhud.alert;
                if (split.known && !stale && connected) {
                    if (split.limit) vmhud.limit = split.limit;
                    vmhud.alert = split.alert;
                } else {
                    vmhud.alert = null;
                }
                if ((prevAlert ? prevAlert.type : null) !== (vmhud.alert ? vmhud.alert.type : null)) {
                    log('vm-hud (usb): camera ' + (vmhud.alert ? 'type ' + vmhud.alert.type + ' in ' + vmhud.alert.dist + ' m' + (vmhud.alert.speed ? ', ' + vmhud.alert.speed + ' km/h' : '') : 'passed'));
                }
                const nxt = (!connected || stale) ? NaN : Number(msg.next);
                vmhud.next = Number.isInteger(nxt) && nxt >= 5 && nxt <= 199 ? nxt : null;
                vmhud.camDist = Number.isFinite(Number(msg.dist)) ? Number(msg.dist) : null;
                vmhud.camType = Number.isFinite(Number(msg.camType)) ? Number(msg.camType) : null;
                const freshNav = (vmhud.navAlert && now - vmhud.navAlert.at <= VMHUD_NAV_ALERT_STALE_MS && now >= vmhud.navAlert.at - 2000) ? vmhud.navAlert : null;
                vmhud.hint = vmHud.alertHint(vmHud.mergeAlerts(vmhud.alert, freshNav));
                vmhud.packets++;
                try { coordinate(now); } catch (e) {}
            },
        });
    }

    startSidecam();
    const timer = setInterval(() => { try { coordinate(Date.now()); } catch (e) { log('tick: ' + e.message); } }, CFG.pollMs);
    coordinate(Date.now());

    const quit = (sig) => {
        if (quitting) return;
        quitting = true;
        log('stopping (' + (sig || 'quit') + ')');
        clearInterval(timer);
        if (restartTimer) clearTimeout(restartTimer);
        flashing(false);
        manageProbe(false, Date.now());
        if (bluezHud) bluezHud.stop();
        if (serialBridge) serialBridge.stop();
        if (oem) oem.stop();
        if (someipHub) someipHub.stop();
        mirror.shutdown(systemStopping());
        if (ctlServer) { try { ctlServer.close(); } catch (e) {} }
        if (child) { try { child.stdin.end(); } catch (e) {} }
        if (cr) { try { cr.close(); } catch (e) {} }
        try { fs.unlinkSync(STATUS_FILE()); } catch (e) {}
        setTimeout(() => process.exit(0), 250);
    };
    process.on('SIGTERM', () => quit('SIGTERM'));
    process.on('SIGINT', () => quit('SIGINT'));
    return { stop: () => quit('stop'), coordinate };
}

function deactivate() {
    const mirror = wocMirror.createMirror({ run: CFG.run, systemctl: CFG.systemctl, wocDir: CFG.wocDir });
    const hadWoc = mirror.deactivate();
    try { fs.unlinkSync(path.join(CFG.run, 'sli')); } catch (e) {}
    try { fs.unlinkSync('/run/bimmer-drive-adas.env'); } catch (e) {}
    try { fs.unlinkSync('/run/bimmer-drive-nav.env'); } catch (e) {}
    try {
        const iconsDir = path.join(CFG.run, 'icons');
        if (fs.existsSync(iconsDir)) {
            fs.readdirSync(iconsDir).forEach((f) => {
                try { fs.unlinkSync(path.join(iconsDir, f)); } catch (e) {}
            });
            try { fs.rmdirSync(iconsDir); } catch (e) {}
        }
    } catch (e) {}
    process.stdout.write(JSON.stringify({ status: 'deactivated (woc=' + hadWoc + ')' }) + '\n');
}

if (require.main === module) {
    const cmd = process.argv[2] || 'run';
    if (cmd === 'run') run();
    else if (cmd === 'deactivate') deactivate();
    else if (cmd === 'status') process.stdout.write((readText(STATUS_FILE()) || '{}\n'));
    else if (cmd === 'sign') {
        const raw = process.argv[3] || '60', n = raw === '---' ? '---' : Number(raw), S = Number(process.argv[4] || 128);
        fs.writeFileSync('sign-' + raw + '.rgba', drawSign(n, S, false));
        process.stdout.write('sign-' + raw + '.rgba: ' + S + 'x' + S + ' RGBA\n');
    } else {
        process.stderr.write('usage: node bimmer-drive.js run|deactivate|status|sign <limit> <size>\n');
        process.exit(2);
    }
}

module.exports = {
    VERSION, CFG, SIZES, OEM_SIZES, OEM_PANEL_CENTER, OEM_HUD_CENTER, BLINK, drawSign, drawAlert, alertMetres, configLine, auxLine, arLine, geometry, wocStatus,
    vmhud, decideSigns, tlLabel, tlAlertKind, camState, readControlState, run, deactivate,
    _reset: () => {
        appCache = null; appScanAt = 0; anhCache = null; anhScanAt = 0;
        appRun.dir = null; appRun.checkedAt = 0; appRun.proc = null; appRun.procAt = 0;
        liveControl = null; liveControlDir = null; labelSeq = null;
        renderer.targetSizes = {};
        if (camState.tl) {
            Object.assign(camState.tl, { ready: false, active: false, id: null, dist: null, color: null, status: null, arrow: null, quality: null, at: 0, events: 0, error: null });
        }
        Object.assign(vmhud, {
            transport: null, connected: false, model: null, at: 0,
            limit: null, next: null, nextDist: null, camType: null, camDist: null, hint: null, alert: null, navAlert: null,
            packets: 0, bleState: 'off', bleAdapter: null, bleError: null, bleDetail: null, usbDev: null,
        });
    },
};
