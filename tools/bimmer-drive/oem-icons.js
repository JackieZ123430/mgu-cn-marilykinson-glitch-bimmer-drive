'use strict';
/**
 * oem-icons.js - Crisp 120x120 RGBA PNG Icon Generator for OEM HUD & Cluster.
 *
 * Materializes all 35 VietMap Live alert icons (from alert-icons.json) and crisp
 * BMW-style Red / Yellow / Green traffic light icons into /run/bimmer-drive/icons/
 * (dir 0755, files 0644) for NavController (`libbimmer-icon.so`) to serve via
 * NavigationUtils::resolveResource (`BMDRV_<name>`).
 *
 * Node 8.16 (ES2017) compatible, zero external dependencies.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ICON_SIZE = 120;
const CORE_ICONS = [
    'penalty',
    'speed',
    'traffic',
    'checkpoint',
    'ai',
    'tl_red',
    'tl_yellow',
    'tl_green',
    'tl_red_yellow',
    'traffic_light',
];

const TL_KINDS = {
    tl_red: 1,
    tl_yellow: 1,
    tl_green: 1,
    tl_red_yellow: 1,
    traffic_light: 1,
};

const KIND_ALIASES = {
    camera: 'speed',
    speed_cam: 'speed',
    mobile_cam: 'speed',
    avg_speed: 'speed',
    redlight: 'traffic',
    residential: 'res_in',
    school: 'res_in',
    residential_out: 'res_out',
    no_overtake: 'no_pass_in',
    no_overtake_out: 'no_pass_out',
    restricted: 'no_entry',
    no_turn: 'no_left',
    crossing: 'railway',
    roadwork: 'penalty',
    bump: 'penalty',
};

let cachedAlertDb = null;
function loadAlertDb(jsonPath) {
    if (!jsonPath && cachedAlertDb) return cachedAlertDb;
    const p = jsonPath || path.join(__dirname, 'alert-icons.json');
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const db = {
        w: Number(raw.w) || ICON_SIZE,
        h: Number(raw.h) || ICON_SIZE,
        encoded: raw.icons || {},
    };
    if (!jsonPath) cachedAlertDb = db;
    return db;
}

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        t[n] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) {
        c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function makePngChunk(type, data) {
    const d = data || Buffer.alloc(0);
    const out = Buffer.alloc(12 + d.length);
    out.writeUInt32BE(d.length >>> 0, 0);
    out.write(type, 4, 4, 'ascii');
    if (d.length > 0) d.copy(out, 8);
    const crc = crc32(out.slice(4, 8 + d.length));
    out.writeUInt32BE(crc, 8 + d.length);
    return out;
}

function encodePngRgba(rgba, w, h) {
    const width = Number(w) || ICON_SIZE;
    const height = Number(h) || ICON_SIZE;
    const stride = width * 4;
    if (!Buffer.isBuffer(rgba) || rgba.length < stride * height) {
        throw new Error('encodePngRgba: invalid RGBA buffer length');
    }

    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        const dstOff = y * (stride + 1);
        raw[dstOff] = 0; /* filter = None */
        rgba.copy(raw, dstOff + 1, y * stride, (y + 1) * stride);
    }

    const sig = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width >>> 0, 0);
    ihdr.writeUInt32BE(height >>> 0, 4);
    ihdr[8] = 8;  /* bitDepth */
    ihdr[9] = 6;  /* colorType = RGBA */
    ihdr[10] = 0; /* compression */
    ihdr[11] = 0; /* filter */
    ihdr[12] = 0; /* interlace */

    const idat = zlib.deflateSync(raw, { level: 6 });
    return Buffer.concat([
        sig,
        makePngChunk('IHDR', ihdr),
        makePngChunk('IDAT', idat),
        makePngChunk('IEND', null),
    ]);
}

function clamp01(v) {
    return v < 0 ? 0 : (v > 1 ? 1 : v);
}

function blendPixel(buf, idx, r, g, b, a) {
    const srcA = clamp01(a);
    if (srcA <= 0) return;
    const dstA = buf[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) return;
    const inv = dstA * (1 - srcA);
    buf[idx] = Math.min(255, Math.round((r * srcA + buf[idx] * inv) / outA));
    buf[idx + 1] = Math.min(255, Math.round((g * srcA + buf[idx + 1] * inv) / outA));
    buf[idx + 2] = Math.min(255, Math.round((b * srcA + buf[idx + 2] * inv) / outA));
    buf[idx + 3] = Math.min(255, Math.round(outA * 255));
}

/* Signed distance to rounded rectangle centered at (cx, cy) with half-extents (hx, hy) and corner radius rad. */
function sdRoundedBox(x, y, cx, cy, hx, hy, rad) {
    const dx = Math.abs(x - cx) - (hx - rad);
    const dy = Math.abs(y - cy) - (hy - rad);
    const ox = dx > 0 ? dx : 0;
    const oy = dy > 0 ? dy : 0;
    const inDist = Math.min(Math.max(dx, dy), 0);
    return Math.sqrt(ox * ox + oy * oy) + inDist - rad;
}

function drawTrafficLightIcon(kind, size) {
    const S = Number(size) || ICON_SIZE;
    const scale = S / ICON_SIZE;
    const buf = Buffer.alloc(S * S * 4);
    const k = typeof kind === 'string' ? kind.trim().toLowerCase() : 'traffic_light';

    const redLit = k === 'tl_red' || k === 'tl_red_yellow' || k === 'traffic_light';
    const yellowLit = k === 'tl_yellow' || k === 'tl_red_yellow';
    const greenLit = k === 'tl_green';

    const lamps = [
        { cy: 28 * scale, lit: redLit, rgb: [255, 36, 36], dim: [51, 32, 36] },
        { cy: 60 * scale, lit: yellowLit, rgb: [255, 196, 0], dim: [51, 46, 28] },
        { cy: 92 * scale, lit: greenLit, rgb: [18, 232, 90], dim: [28, 51, 36] },
    ];

    const cx = 60 * scale;
    const cy = 60 * scale;
    const hx = 29 * scale;
    const hy = 55 * scale;
    const rad = 22 * scale;
    const borderW = 3 * scale;
    const lampR = 13 * scale;
    const glowR = 19 * scale;

    for (let py = 0; py < S; py++) {
        const y = py + 0.5;
        for (let px = 0; px < S; px++) {
            const x = px + 0.5;
            const idx = (py * S + px) * 4;

            /* Rounded housing fill + crisp light-silver border */
            const dBox = sdRoundedBox(x, y, cx, cy, hx, hy, rad);
            const covOuter = clamp01(0.5 - dBox);
            if (covOuter > 0) {
                const covInner = clamp01(0.5 - (dBox + borderW));
                if (covInner > 0) {
                    blendPixel(buf, idx, 26, 30, 36, (245 / 255) * covInner);
                }
                const borderCov = covOuter - covInner;
                if (borderCov > 0) {
                    blendPixel(buf, idx, 220, 226, 234, borderCov);
                }
            }

            /* 3 Traffic light lamps + subtle glow when lit */
            for (let li = 0; li < lamps.length; li++) {
                const lamp = lamps[li];
                const ddx = x - cx;
                const ddy = y - lamp.cy;
                const dist = Math.sqrt(ddx * ddx + ddy * ddy);

                if (lamp.lit && dist < glowR && dist >= lampR - 0.5) {
                    const t = clamp01((glowR - dist) / (glowR - lampR + 0.5));
                    blendPixel(buf, idx, lamp.rgb[0], lamp.rgb[1], lamp.rgb[2], t * t * 0.42);
                }

                const covLamp = clamp01(0.5 + lampR - dist);
                if (covLamp > 0) {
                    if (lamp.lit) {
                        /* Gentle top-left specular highlight */
                        const hxOff = x - (cx - 4 * scale);
                        const hyOff = y - (lamp.cy - 4 * scale);
                        const hDist = Math.sqrt(hxOff * hxOff + hyOff * hyOff);
                        const hi = clamp01(1 - hDist / (lampR * 0.85)) * 0.35;
                        const rr = Math.round(lamp.rgb[0] + (255 - lamp.rgb[0]) * hi);
                        const gg = Math.round(lamp.rgb[1] + (255 - lamp.rgb[1]) * hi);
                        const bb = Math.round(lamp.rgb[2] + (255 - lamp.rgb[2]) * hi);
                        blendPixel(buf, idx, rr, gg, bb, covLamp);
                    } else {
                        blendPixel(buf, idx, lamp.dim[0], lamp.dim[1], lamp.dim[2], covLamp);
                    }
                }
            }
        }
    }
    return buf;
}

function canonicalIconName(kind, jsonPath) {
    const k = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
    if (!k) return 'penalty';
    if (Object.prototype.hasOwnProperty.call(TL_KINDS, k)) return k;
    const db = loadAlertDb(jsonPath);
    if (Object.prototype.hasOwnProperty.call(db.encoded, k)) return k;
    if (Object.prototype.hasOwnProperty.call(KIND_ALIASES, k)) {
        const mapped = KIND_ALIASES[k];
        if (Object.prototype.hasOwnProperty.call(db.encoded, mapped)) return mapped;
    }
    return 'penalty';
}

function buildIconPng(kind, jsonPath) {
    const name = canonicalIconName(kind, jsonPath);
    if (Object.prototype.hasOwnProperty.call(TL_KINDS, name)) {
        return encodePngRgba(drawTrafficLightIcon(name, ICON_SIZE), ICON_SIZE, ICON_SIZE);
    }
    const db = loadAlertDb(jsonPath);
    const b64 = db.encoded[name] || db.encoded.penalty;
    const rgba = zlib.inflateSync(Buffer.from(b64, 'base64'));
    const expected = db.w * db.h * 4;
    if (rgba.length !== expected) {
        throw new Error('alert-icons.json: icon ' + name + ' has wrong size');
    }
    return encodePngRgba(rgba, db.w, db.h);
}

function ensureDir0755(dir) {
    const parent = path.dirname(dir);
    if (parent && parent !== '/' && parent !== '.' && !fs.existsSync(parent)) {
        fs.mkdirSync(parent, { mode: 0o755 });
        try { fs.chmodSync(parent, 0o755); } catch (e) {}
    }
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { mode: 0o755 });
    }
    try { fs.chmodSync(dir, 0o755); } catch (e) {}
}

const writtenByDir = {};

function ensureIconFile(dir, kind, jsonPath) {
    const name = canonicalIconName(kind, jsonPath);
    const filePath = path.join(dir, name + '.png');
    if (writtenByDir[dir] && writtenByDir[dir][name] && fs.existsSync(filePath)) {
        return { name, filePath };
    }
    ensureDir0755(dir);
    const png = buildIconPng(name, jsonPath);
    const tmp = filePath + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, png, { mode: 0o644 });
    try { fs.chmodSync(tmp, 0o644); } catch (e) {}
    fs.renameSync(tmp, filePath);
    if (!writtenByDir[dir]) writtenByDir[dir] = {};
    writtenByDir[dir][name] = true;
    return { name, filePath };
}

function ensureCoreIcons(dir, jsonPath) {
    ensureDir0755(dir);
    for (let i = 0; i < CORE_ICONS.length; i++) {
        ensureIconFile(dir, CORE_ICONS[i], jsonPath);
    }
    return dir;
}

module.exports = {
    ICON_SIZE,
    CORE_ICONS,
    TL_KINDS,
    encodePngRgba,
    drawTrafficLightIcon,
    canonicalIconName,
    buildIconPng,
    ensureIconFile,
    ensureCoreIcons,
};
