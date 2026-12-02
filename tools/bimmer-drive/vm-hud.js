'use strict';
/**
 * vm-hud.js - VietMap Live Hardware HUD (`HUD(BLE)` / H1N / H2AS / H1AS) Protocol & USB Serial Bridge.
 *
 * Extracted from `vn.vietmap.live` (`P7/a.java`, `R7/d.java`, `V7/c.java`, `Da/c.java`):
 *   - Advertised BLE LocalName: `vietmap-HUD_V3(BLE)`. Measured with VietMap Live 3.4.5 (Android):
 *       the app lists a device only when its name has "vietmap" in it, and connects over BLE GATT
 *       (FFF0/FFF1/FFF2) only for `...HUD_V3(BLE)`; any other listed name is connected over classic
 *       Bluetooth SPP, and names such as `HUD(BLE)` are not listed at all.
 *   - GATT Service: `0000fff0-0000-1000-8000-00805f9b34fb`
 *   - Notify Characteristic (HUD -> Phone): `0000fff1-0000-1000-8000-00805f9b34fb`
 *   - Write Characteristic  (Phone -> HUD): `0000fff2-0000-1000-8000-00805f9b34fb`
 *   - Framing:
 *       `A5 5A 37 C3` + uint32BE(body.length + 12) + uint32BE(ts) + body([cmd, ...]) + 8 trailer bytes
 *       `A5 5A 37 C5` + payload(uint32BE(payloadLen) + [cmd, ...]) + uint16BE(crc16_modbus(payload))
 *
 * Node 8.16 (ES2017) compatible, zero external dependencies.
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const SERVICE_UUID = '0000fff0-0000-1000-8000-00805f9b34fb';
const NOTIFY_UUID = '0000fff1-0000-1000-8000-00805f9b34fb';
const WRITE_UUID = '0000fff2-0000-1000-8000-00805f9b34fb';
const ADV_NAME = 'vietmap-HUD_V3(BLE)';
const HUD_INFO_STR = 'MODEL:H1N,HW:1.0,FW:1.0,PROTOCOL:2.2.2,OBDV:1_1,SID:0';

const USB_BRIDGE_VIDS = {
    '303a': 'ESP32',
    '10c4': 'CP210x',
    '1a86': 'CH34x',
    '0403': 'FTDI',
    '2341': 'Arduino',
};

function readUsbVendor(devName, sysTtyDir) {
    const base = sysTtyDir || '/sys/class/tty';
    const devPath = path.join(base, devName, 'device');
    try {
        let cur = fs.realpathSync(devPath);
        for (let i = 0; i < 4; i++) {
            cur = path.dirname(cur);
            const vPath = path.join(cur, 'idVendor');
            if (fs.existsSync(vPath)) {
                const raw = fs.readFileSync(vPath, 'utf8').trim().toLowerCase();
                if (raw) return raw;
            }
        }
    } catch (e) {}
    const fallbacks = [
        path.join(devPath, '..', 'idVendor'),
        path.join(devPath, '..', '..', 'idVendor'),
    ];
    for (let i = 0; i < fallbacks.length; i++) {
        try {
            if (fs.existsSync(fallbacks[i])) {
                const raw = fs.readFileSync(fallbacks[i], 'utf8').trim().toLowerCase();
                if (raw) return raw;
            }
        } catch (e) {}
    }
    return null;
}

/**
 * Map a VietMap HUD alert ({ type, dist, speed, kind? }) to one of the 35 baked VietMap Live
 * icon variants (cameras, residential area, no passing, rest area, stop lane, parking, turns,
 * tolls, railway, tunnel).
 * Note: H1N PROTOCOL:2.2.2 cmd 0x01 only emits type = 1 for alerts; cmd 0x40 carries the exact
 * UTF-8 alert text so `mergeAlerts` refines the kind whenever `cmd 0x40` arrives.
 */
const ALERT_LABELS = {
    penalty: 'Camera phạt nguội',
    traffic: 'Camera giám sát',
    speed: 'Camera tốc độ',
    checkpoint: 'Kiểm tra tốc độ',
    ai: 'Camera AI',
    res_in: 'Vào khu dân cư',
    res_out: 'Ra khu dân cư',
    no_pass_in: 'Đường cấm vượt',
    no_pass_out: 'Hết cấm vượt',
    rest_area: 'Trạm dừng nghỉ',
    stop_lane: 'Làn dừng khẩn cấp',
    no_park_stop: 'Cấm dừng - Cấm đỗ',
    no_park_odd: 'Cấm đỗ ngày lẻ',
    no_park_even: 'Cấm đỗ ngày chẵn',
    no_park: 'Cấm đỗ',
    no_entry: 'Cấm đi thẳng',
    no_entry_no_left: 'Cấm đi thẳng, rẽ trái',
    no_entry_no_right: 'Cấm đi thẳng, rẽ phải',
    no_left: 'Cấm rẽ trái',
    no_left_no_right: 'Cấm rẽ trái, rẽ phải',
    no_left_uturn: 'Cấm rẽ trái và quay đầu',
    no_right: 'Cấm rẽ phải',
    no_right_uturn: 'Cấm rẽ phải và quay đầu',
    no_uturn_left: 'Cấm quay đầu trái',
    no_uturn_right: 'Cấm quay đầu phải',
    only_left: 'Chỉ được rẽ trái',
    only_right: 'Chỉ được rẽ phải',
    only_straight: 'Chỉ được đi thẳng',
    only_straight_left: 'Chỉ đi thẳng và rẽ trái',
    only_straight_right: 'Chỉ đi thẳng và rẽ phải',
    only_left_right: 'Chỉ rẽ trái và rẽ phải',
    toll_etc: 'Trạm thu phí ETC',
    toll: 'Trạm thu phí',
    railway: 'Giao cắt đường sắt',
    tunnel: 'Đường hầm',
};
const ALERT_KINDS = Object.keys(ALERT_LABELS);

/* Longest/most-specific patterns first so compound signs always win over single ones. */
const NAV_ALERT_RULES = [
    ['penalty', ['camera phạt nguội', 'penaly camera', 'penalty camera']],
    ['traffic', ['camera giao thông', 'camera giám sát', 'vượt đèn đỏ', 'traffic control camera']],
    ['checkpoint', ['k. tra tốc độ', 'kiểm tra tốc độ', 'speed limit checkpoint']],
    ['speed', ['camera tốc độ', 'camera bắn tốc độ', 'camera theo dõi tốc độ', 'speed limit camera']],
    ['ai', ['camera ai']],
    ['res_out', ['ra k. dân cư', 'ra khu dân cư', 'ra khỏi khu dân cư', 'out of residential']],
    ['res_in', ['vào k. dân cư', 'vào khu dân cư', 'k. dân cư', 'khu dân cư', 'in residential']],
    ['no_pass_out', ['ra đ. cấm vượt', 'ra khỏi đường cấm vượt', 'hết cấm vượt', 'hết khu vực cấm vượt', 'out of no passing']],
    ['no_pass_in', ['cấm vượt', 'in no passing']],
    ['rest_area', ['trạm dừng', 'rest area']],
    ['stop_lane', ['làn dừng khẩn cấp', 'stop lane']],
    ['no_park_stop', ['cấm dừng - cấm đỗ', 'cấm dừng']],
    ['no_park_odd', ['cấm đỗ ngày lẻ']],
    ['no_park_even', ['cấm đỗ ngày chẵn']],
    ['no_park', ['cấm đỗ']],
    ['no_entry_no_left', ['cấm đi thẳng, rẽ trái', 'no entry, no left']],
    ['no_entry_no_right', ['cấm đi thẳng, rẽ phải', 'no entry, no right']],
    ['no_entry', ['cấm đi thẳng', 'no entry']],
    ['no_left_no_right', ['cấm rẽ trái, rẽ phải', 'no left turn, no right']],
    ['no_left_uturn', ['cấm rẽ trái và quay đầu', 'no left turn, u-turn']],
    ['no_left', ['cấm rẽ trái', 'no left turn']],
    ['no_right_uturn', ['cấm rẽ phải và quay đầu', 'no right turn, u-turn']],
    ['no_right', ['cấm rẽ phải', 'no right turn']],
    ['no_uturn_left', ['cấm quay đầu trái', 'no u-turn, left']],
    ['no_uturn_right', ['cấm quay đầu phải', 'no u-turn, right']],
    ['only_left_right', ['chỉ được rẽ trái và rẽ phải', 'left and right turn only']],
    ['only_straight_left', ['chỉ được đi thẳng và rẽ trái', 'straight and left turn only']],
    ['only_straight_right', ['chỉ được đi thẳng và rẽ phải', 'straight and right turn only']],
    ['only_straight', ['chỉ được đi thẳng', 'straight ahead only']],
    ['only_left', ['chỉ được rẽ trái', 'left turn only']],
    ['only_right', ['chỉ được rẽ phải', 'right turn only']],
    ['toll_etc', ['trạm thu phí etc', 'etc toll', 'thu phí tự động']],
    ['toll', ['trạm thu phí', 'thu phí', 'toll fee', 'toll']],
    ['railway', ['đường sắt', 'railway']],
    ['tunnel', ['đường hầm', 'vào hầm', 'tunnel']],
];

function classifyNavAlert(text) {
    if (typeof text !== 'string') return null;
    const norm = text.trim().toLowerCase();
    if (!norm) return null;
    for (let i = 0; i < NAV_ALERT_RULES.length; i++) {
        const rule = NAV_ALERT_RULES[i];
        const kind = rule[0];
        const keys = rule[1];
        for (let k = 0; k < keys.length; k++) {
            if (norm.indexOf(keys[k]) >= 0) {
                return { kind, label: ALERT_LABELS[kind], ignored: false };
            }
        }
    }
    return null;
}

/**
 * Parse a complete C3 cmd 0x40 frame (sendCustomNavigationInformationWithDirection) without embedded image.
 * Layout in body (after byte[12] == 0x40, excluding 8 trailer bytes):
 *   dir(1) + imgLen(4 BE) + imgTypeOrBytes(imgLen) + dist(4 BE) + nextLen(1) + nextRoad + curLen(1) + curRoad ...
 */
function parseNavFrame(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 32) return null;
    if (buf[0] !== 0xA5 || buf[1] !== 0x5A || buf[2] !== 0x37 || buf[3] !== 0xC3) return null;
    const lenField = buf.readUInt32BE(4);
    if (lenField < 13 || buf.length !== lenField + 8) return null;
    if (buf[12] !== 0x40) return null;
    const body = buf.slice(13, buf.length - 8);
    if (body.length < 11) return null;
    const dir = body[0];
    const imgLen = body.readUInt32BE(1);
    if (imgLen > 1) return null;
    const off = 5 + imgLen;
    if (off + 5 > body.length) return null;
    const dist = body.readUInt32BE(off);
    const nlen = body[off + 4];
    const nextStart = off + 5;
    if (nextStart + nlen + 1 > body.length) return null;
    const nextRoad = body.slice(nextStart, nextStart + nlen).toString('utf8');
    const clenOff = nextStart + nlen;
    const clen = body[clenOff];
    const curStart = clenOff + 1;
    if (curStart + clen > body.length) return null;
    const currentRoad = body.slice(curStart, curStart + clen).toString('utf8');
    return { dir, dist, nextRoad, currentRoad };
}

function mergeAlerts(camAlert, navAlert) {
    if (navAlert && navAlert.ignored) {
        if (camAlert && !camAlert.speed && navAlert.dist > 0 && Math.abs(camAlert.dist - navAlert.dist) <= 120) {
            return null;
        }
        return camAlert || null;
    }
    if (navAlert && navAlert.kind) {
        const navDist = Number.isFinite(navAlert.dist) && navAlert.dist > 0 && navAlert.dist < 30000
            ? Math.round(navAlert.dist) : null;
        let dist = navDist;
        if (camAlert && Number.isInteger(camAlert.dist) && camAlert.dist > 0) {
            if (!navDist || Math.abs(camAlert.dist - navDist) <= 150) dist = camAlert.dist;
        } else if (!dist && camAlert && Number.isInteger(camAlert.dist)) {
            dist = camAlert.dist;
        }
        const speed = camAlert && camAlert.speed && navAlert.kind === 'speed' ? camAlert.speed : null;
        return {
            type: camAlert && Number.isInteger(camAlert.type) ? camAlert.type : 1,
            dist: dist !== undefined ? dist : null,
            speed,
            kind: navAlert.kind,
        };
    }
    return camAlert || null;
}

function alertKind(alert) {
    if (!alert) return null;
    if (typeof alert.kind === 'string' && Object.prototype.hasOwnProperty.call(ALERT_LABELS, alert.kind)) {
        return alert.kind;
    }
    if (!Number.isInteger(alert.type)) return null;
    if (alert.speed) return 'speed';
    return 'penalty';
}

/**
 * Human-readable Vietnamese alert label for status/UI reporting. No alert -> null.
 */
function alertHint(alert) {
    if (!alert) return null;
    if (typeof alert.kind === 'string' && Object.prototype.hasOwnProperty.call(ALERT_LABELS, alert.kind)) {
        if (alert.kind === 'speed' && alert.speed) return ALERT_LABELS.speed + ' ' + alert.speed;
        return ALERT_LABELS[alert.kind];
    }
    if (!Number.isInteger(alert.type)) return null;
    if (alert.speed) return 'Camera tốc độ ' + alert.speed;
    if (alert.type === 1) return 'Camera giám sát';
    return 'Cảnh báo loại ' + alert.type;
}

/** the old table of guessed type names is gone: the type of the tuple that carries the sign says nothing about a camera */
function camTypeHint() {
    return null;
}

function crc16Modbus(buf) {
    let crc = 0xFFFF;
    for (let i = 0; i < buf.length; i++) {
        crc ^= (buf[i] & 0xFF);
        for (let b = 0; b < 8; b++) {
            if (crc & 1) crc = (crc >>> 1) ^ 0xA001;
            else crc = crc >>> 1;
        }
    }
    return crc & 0xFFFF;
}

function buildC3Frame(cmd, bodyBuf, unixSec) {
    const body = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.alloc(0);
    const lenField = body.length + 13;
    const total = lenField + 8;
    const frame = Buffer.alloc(total);
    frame[0] = 0xA5;
    frame[1] = 0x5A;
    frame[2] = 0x37;
    frame[3] = 0xC3;
    frame.writeUInt32BE(lenField >>> 0, 4);
    const sec = unixSec !== undefined ? (Number(unixSec) >>> 0) : (Math.floor(Date.now() / 1000) >>> 0);
    frame.writeUInt32BE(sec, 8);
    frame[12] = cmd & 0xFF;
    if (body.length) body.copy(frame, 13);
    return frame;
}

function buildC5Frame(cmd, bodyBuf) {
    const body = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.alloc(0);
    const payloadLen = 5 + body.length;
    const payload = Buffer.alloc(payloadLen);
    payload.writeUInt32BE(payloadLen >>> 0, 0);
    payload[4] = cmd & 0xFF;
    if (body.length) body.copy(payload, 5);
    const crc = crc16Modbus(payload);
    const frame = Buffer.alloc(4 + payloadLen + 2);
    frame[0] = 0xA5;
    frame[1] = 0x5A;
    frame[2] = 0x37;
    frame[3] = 0xC5;
    payload.copy(frame, 4);
    frame.writeUInt16BE(crc, 4 + payloadLen);
    return frame;
}

function chunkBuffer(buf, mtuPayload) {
    const size = Math.max(20, Number(mtuPayload) || 20);
    const out = [];
    for (let off = 0; off < buf.length; off += size) {
        out.push(buf.slice(off, Math.min(off + size, buf.length)));
    }
    return out;
}

function createProtocol(opts) {
    const o = opts || {};
    const onUpdate = typeof o.onUpdate === 'function' ? o.onUpdate : () => {};
    const onTx = typeof o.onTx === 'function' ? o.onTx : () => {};
    const log = typeof o.log === 'function' ? o.log : () => {};
    const model = o.model || 'H1N';
    const mtuPayload = Number(o.mtuPayload) || 20;
    const subscribeDelayMs = o.subscribeDelayMs !== undefined ? Number(o.subscribeDelayMs) : 250;

    let rx = Buffer.alloc(0);
    let subscribed = false;
    let subTimer = null;

    function txFrame(frame, label) {
        onTx(chunkBuffer(frame, mtuPayload), label);
    }

    function sendHudInfo() {
        const str = 'MODEL:' + model + ',HW:1.0,FW:1.0,PROTOCOL:2.2.2,OBDV:1_1,SID:0';
        txFrame(buildC3Frame(0x0E, Buffer.from(str, 'utf8')), 'HUDInfo');
    }

    function handleCameraTuples(tuples) {
        if (!tuples.length) return;
        const valid = tuples.filter((t) => t.speed >= 5 && t.speed <= 199);
        if (!valid.length) {
            onUpdate({ kind: 'camera', limit: 0, camType: tuples[0].camType, camDist: tuples[0].dist, next: null, nextDist: null, hint: null });
            return;
        }
        let chosen = valid.find((t) => t.dist === 0);
        if (!chosen) {
            chosen = valid.slice().sort((a, b) => a.dist - b.dist)[0];
        }
        let nextItem = null;
        for (let i = 0; i < valid.length; i++) {
            const t = valid[i];
            if (t !== chosen && t.dist > 0 && t.speed !== chosen.speed) {
                if (!nextItem || t.dist < nextItem.dist) nextItem = t;
            }
        }
        onUpdate({
            kind: 'camera',
            limit: chosen.speed,
            camType: chosen.camType,
            camDist: chosen.dist,
            next: nextItem ? nextItem.speed : null,
            nextDist: nextItem ? nextItem.dist : null,
            hint: camTypeHint(chosen.camType),
        });
    }

    function handleC5(payload) {
        const cmd = payload[4];
        const body = payload.slice(5);
        if (cmd === 0x01 && body.length >= 4) {
            const camType = body[0];
            const dist = body.readUInt16BE(1);
            const speed = body[3];
            handleCameraTuples([{ camType, dist, speed }]);
            return;
        }
        onUpdate({ kind: 'cmd', cmd, bytes: body.length });
    }

    function handleC3(frame) {
        if (frame.length < 21) return;
        const cmd = frame[12];
        const body = frame.slice(13, frame.length - 8);
        if (cmd === 0x01) {
            const tuples = [];
            for (let off = 0; off + 3 < body.length; off += 4) {
                tuples.push({
                    camType: body[off],
                    dist: body.readUInt16BE(off + 1),
                    speed: body[off + 3],
                });
            }
            handleCameraTuples(tuples);
            return;
        }
        if (cmd === 0x0E) {
            sendHudInfo();
            onUpdate({ kind: 'handshake', connected: true, model });
            return;
        }
        if (cmd === 0x50) {
            txFrame(buildC3Frame(0x50, Buffer.from([0x64])), 'SpeedRate');
            onUpdate({ kind: 'heartbeat' });
            return;
        }
        if (cmd === 0x51) {
            txFrame(buildC3Frame(0x51, Buffer.from([0x03])), 'HUDLight');
            onUpdate({ kind: 'heartbeat' });
            return;
        }
        if (cmd === 0x53) {
            txFrame(buildC3Frame(0x53, Buffer.from([0x01, 0x00, 0x07])), 'BuzzerSwitch');
            onUpdate({ kind: 'heartbeat' });
            return;
        }
        if (cmd === 0x40) {
            const nav = parseNavFrame(frame);
            if (nav) onUpdate({ kind: 'nav', nav });
            else onUpdate({ kind: 'heartbeat' });
            return;
        }
        if (cmd === 0x08) {
            onUpdate({ kind: 'heartbeat' });
            return;
        }
        onUpdate({ kind: 'cmd', cmd, bytes: body.length });
    }

    function feed(chunk) {
        if (!chunk || !chunk.length) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        rx = rx.length ? Buffer.concat([rx, buf]) : buf;
        if (rx.length > 32768) rx = rx.slice(-16384);

        while (rx.length >= 4) {
            let syncIdx = -1;
            for (let i = 0; i <= rx.length - 4; i++) {
                if (rx[i] === 0xA5 && rx[i + 1] === 0x5A && rx[i + 2] === 0x37 && (rx[i + 3] === 0xC3 || rx[i + 3] === 0xC5)) {
                    syncIdx = i;
                    break;
                }
            }
            if (syncIdx < 0) {
                if (rx.length > 3) rx = rx.slice(rx.length - 3);
                return;
            }
            if (syncIdx > 0) rx = rx.slice(syncIdx);
            if (rx.length < 8) return;

            const kind = rx[3];
            if (kind === 0xC5) {
                const payloadLen = rx.readUInt32BE(4);
                if (payloadLen < 5 || payloadLen > 8192) {
                    rx = rx.slice(1);
                    continue;
                }
                const total = 4 + payloadLen + 2;
                if (rx.length < total) return;
                const payload = rx.slice(4, 4 + payloadLen);
                rx = rx.slice(total);
                handleC5(payload);
            } else {
                const lenField = rx.readUInt32BE(4);
                if (lenField < 13 || lenField > 16384) {
                    rx = rx.slice(1);
                    continue;
                }
                const total = lenField + 8;
                if (rx.length < total) return;
                const frame = rx.slice(0, total);
                rx = rx.slice(total);
                handleC3(frame);
            }
        }
    }

    function onSubscribe() {
        subscribed = true;
        if (subTimer) { clearTimeout(subTimer); subTimer = null; }
        if (subscribeDelayMs <= 0) {
            sendHudInfo();
            return;
        }
        subTimer = setTimeout(() => {
            subTimer = null;
            if (subscribed) {
                log('vm-hud: sending post-subscribe HUDInfo');
                sendHudInfo();
            }
        }, subscribeDelayMs);
    }

    function reset() {
        subscribed = false;
        if (subTimer) { clearTimeout(subTimer); subTimer = null; }
        rx = Buffer.alloc(0);
    }

    return { feed, onSubscribe, reset, sendHudInfo };
}

/**
 * Keeps the bridge's raw byte log ({"t":"raw",...} lines) small enough to leave on in the car:
 *   - events (connect / disconnect / rename) are always kept;
 *   - of what the phone sends ("rx"), only whole C3 frames, never the picture frames (cmd 0x40)
 *     nor their continuation chunks;
 *   - a frame whose command and body equal the last one kept for that command is dropped, but
 *     written again after `repeatMs` so a drive log still shows it was being sent;
 *   - what the bridge answers ("tx") is dropped (it is always the same few frames).
 * Returns a function (msg, now) -> line to append, or null.
 */
function createRawFilter(opts) {
    const o = opts || {};
    const repeatMs = Number(o.repeatMs) || 30000;
    const last = {};
    return function rawLine(msg, now) {
        if (!msg || msg.t !== 'raw') return null;
        const t = new Date(now).toISOString();
        if (msg.evt) return t + ' evt ' + String(msg.evt).slice(0, 24) + (msg.name ? ' ' + String(msg.name).slice(0, 24) : '');
        if (msg.dir !== 'rx' || typeof msg.hex !== 'string') return null;
        const hex = msg.hex.toLowerCase();
        if (hex.length < 42 || hex.length > 600 || hex.indexOf('a55a37c3') !== 0 || !/^[0-9a-f]+$/.test(hex)) return null;
        const cmd = hex.slice(24, 26);
        if (cmd === '40') return null;
        const body = hex.slice(26, hex.length - 16);
        const prev = last[cmd];
        if (prev && prev.body === body && (now - prev.at) < repeatMs) return null;
        last[cmd] = { body, at: now };
        return t + ' rx ' + cmd + ' ' + body;
    };
}

/**
 * The bridge's "cams": [[type, distance m, speed km/h], ...], the tuples of VietMap's camera frame
 * (cmd 0x01) as sent. Seen with VietMap Live 3.4.5: [[1, 34464, 0], [0, 100, 50]] on a 50 road with no
 * camera ahead - 34464 is 100000 cut to 16 bits, the app's "nothing ahead".
 *   - limit: the speed of the type-0 tuple (nearest one when several);
 *   - alert: the nearest tuple of any other type with a real distance (a camera ahead).
 * Confirmed while driving (2026-11-29): the alert tuple counts down every second from ~400 m to a few metres,
 * then goes back to 34464; the sign tuple stays [0, 100, limit]. Only type 1 with speed 0 was seen (see alertHint):
 * every alert is drawn as the same camera plate.
 */
const CAM_NONE_DIST = 100000 & 0xFFFF;
function splitCams(cams) {
    const out = { known: false, limit: null, alert: null };
    if (!Array.isArray(cams)) return out;
    out.known = true;
    let limDist = Infinity, alDist = Infinity;
    for (let i = 0; i < cams.length && i < 8; i++) {
        const c = cams[i];
        if (!Array.isArray(c) || c.length < 3) continue;
        const type = Number(c[0]), dist = Number(c[1]), speed = Number(c[2]);
        if (!Number.isInteger(type) || !Number.isInteger(dist) || !Number.isInteger(speed)) continue;
        if (dist < 0 || dist === CAM_NONE_DIST || dist >= 30000) continue;
        if (type === 0) {
            if (speed >= 5 && speed <= 199 && dist < limDist) { limDist = dist; out.limit = speed; }
        } else if (dist > 0 && dist < alDist) {
            alDist = dist;
            out.alert = { type, dist, speed: speed >= 5 && speed <= 199 ? speed : null };
        }
    }
    return out;
}

function createSerialBridge(opts) {
    const o = opts || {};
    const devDir = o.devDir || '/dev';
    const sysTtyDir = o.sysTtyDir || '/sys/class/tty';
    const overrideDev = o.device || '';
    const scanMs = Number(o.scanMs) || 5000;
    const log = typeof o.log === 'function' ? o.log : () => {};
    const onJson = typeof o.onJson === 'function' ? o.onJson : () => {};
    const onState = typeof o.onState === 'function' ? o.onState : () => {};
    const onFrame = typeof o.onFrame === 'function' ? o.onFrame : () => {};
    const onRaw = typeof o.onRaw === 'function' ? o.onRaw : null;

    const proto = createProtocol({ onUpdate: onFrame, log });
    let timer = null;
    let stream = null;
    let activeDev = null;
    let lineBuf = '';
    let stopped = false;

    function listCandidates() {
        if (overrideDev) return fs.existsSync(overrideDev) ? [overrideDev] : [];
        let names = [];
        try { names = fs.readdirSync(devDir); } catch (e) { return []; }
        return names
            .filter((n) => {
                if (!/^tty(ACM|USB)\d+$/.test(n)) return false;
                const vid = readUsbVendor(n, sysTtyDir);
                return !!(vid && Object.prototype.hasOwnProperty.call(USB_BRIDGE_VIDS, vid));
            })
            .sort()
            .map((n) => path.join(devDir, n));
    }

    function closeStream() {
        if (stream) {
            try { stream.destroy(); } catch (e) {}
            stream = null;
        }
        if (activeDev) {
            activeDev = null;
            lineBuf = '';
            proto.reset();
            onState({ usbDev: null });
        }
    }

    function openDevice(devPath) {
        if (stopped || stream) return;
        if (devPath.indexOf('/dev/') === 0) {
            try {
                cp.spawnSync('stty', ['-F', devPath, '115200', 'raw', '-echo'], { timeout: 1500 });
            } catch (e) {}
        }
        let s;
        try {
            s = fs.createReadStream(devPath);
        } catch (e) {
            return;
        }
        stream = s;
        activeDev = devPath;
        lineBuf = '';
        onState({ usbDev: devPath });
        log('vm-hud serial: opened ' + devPath);

        s.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (!lineBuf && buf.length && buf[0] === 0xA5) {
                proto.feed(buf);
                return;
            }
            lineBuf += buf.toString('utf8');
            if (lineBuf.length > 16384) lineBuf = lineBuf.slice(-4096);
            let nl;
            while ((nl = lineBuf.indexOf('\n')) >= 0) {
                const line = lineBuf.slice(0, nl).trim();
                lineBuf = lineBuf.slice(nl + 1);
                if (!line || line[0] !== '{') continue;
                let msg = null;
                try { msg = JSON.parse(line); } catch (e) { continue; }
                if (msg && msg.t === 'vmhud') {
                    onJson(msg, devPath);
                } else if (msg && msg.t === 'raw' && onRaw) {
                    try { onRaw(msg, devPath); } catch (e) {}
                }
            }
        });
        s.on('error', () => { closeStream(); });
        s.on('close', () => { closeStream(); });
    }

    function scan() {
        if (stopped || stream) return;
        const cands = listCandidates();
        if (cands.length) openDevice(cands[0]);
    }

    scan();
    timer = setInterval(scan, scanMs);

    return {
        scan,
        stop: () => {
            stopped = true;
            if (timer) { clearInterval(timer); timer = null; }
            closeStream();
        },
        device: () => activeDev,
    };
}

module.exports = {
    SERVICE_UUID,
    NOTIFY_UUID,
    WRITE_UUID,
    ADV_NAME,
    ALERT_KINDS,
    ALERT_LABELS,
    createRawFilter,
    parseNavFrame,
    classifyNavAlert,
    mergeAlerts,
    splitCams,
    alertHint,
    alertKind,
    CAM_NONE_DIST,
    HUD_INFO_STR,
    USB_BRIDGE_VIDS,
    camTypeHint,
    readUsbVendor,
    crc16Modbus,
    buildC3Frame,
    buildC5Frame,
    chunkBuffer,
    createProtocol,
    createSerialBridge,
};
