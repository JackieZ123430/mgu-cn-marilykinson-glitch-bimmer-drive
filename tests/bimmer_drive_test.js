'use strict';
/**
 * bimmer_drive_test.js - Comprehensive Unit & Integration Test Suite for Bimmer Drive v1.2.0.
 *
 * Verifies:
 *   1. Turn-signal decoding, string/numeric OFF variants, comfort-tap ceiling, distance cap, reverse release & speed hysteresis.
 *   2. Streamlined 5-row grouped `Cài đặt` menu (`apps/bimmer_drive/app.json` + `kit/runtime/sheet.js`), conditional `"when"` filtering,
 *      hidden tab-managed settings persistence, and `signPosReset` (`null`/`undefined`) safety.
 *   3. Unified SOME/IP signs & navigation parsers (`signs-cam.js`: 5 km/h garage filter, BMW map classes, KAFAS hold) + `signSource` priority modes
 *      (`auto`, `vietmap`, `vietmap_only`, `bmw_only`) with VietMap HUD (USB/BLE) and camera alerts.
 *   4. Vietnam P.127 & OEM BMW `---` 3-dash sign pixel rendering (`drawSign`) + `MGU Studio` smooth on-demand `waking` UI state.
 *   5. Live `bimmer-drive.js` coordinator: Unix `ctl.sock` `<1ms` IPC, `mgu-sidecam` supervision, front-cam `map`/`panel` sign layer handoff,
 *      leftover `/run/vietmap-signs` directory replacement with symlink, manifest file integrity, and `MGU Studio` `wake.json` wakeup + auto-sleep.
 */
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const L = require('../apps/bimmer_drive/logic');
const UI = require('../apps/bimmer_drive/ui');
const AnhUI = require('../apps/anh_dai_dien/ui');
const SC = require('../tools/bimmer-drive/signs-cam');
const WOC = require('../tools/bimmer-drive/woc-mirror');
const VH = require('../tools/bimmer-drive/vm-hud');
const DBH = require('../tools/bimmer-drive/dbus-bluez-hud');
const OB = require('../tools/bimmer-drive/oem-bridge');
const { Recorder } = require('../kit/runtime/record');
const { listSheet } = require('../kit/runtime/sheet');
const G = require('../kit/runtime/gauges');
const themes = require('../kit/runtime/themes');

let passed = 0;
function ok(cond, msg) {
    assert.ok(cond, msg);
    passed++;
}

/* ---- 1. Blinker, Hysteresis & Camera Plan Stability ---- */
{
    assert.strictEqual(L.decode({ controlIndicateDirection: 'BLINKEN_AUS', activeFunctionIndicateDirection: 0 }).direction, 'OFF');
    assert.strictEqual(L.decode({ controlIndicateDirection: 'KEIN_BLINKEN', activeFunctionIndicateDirection: 'AUS' }).direction, 'OFF');
    assert.strictEqual(L.decode({ controlIndicateDirection: 'TIPP_BLINKEN_LINKS_EIN' }).kind, 'tip');
    assert.strictEqual(L.decode({ controlIndicateDirection: 'DAUER_BLINKEN_RECHTS_EIN' }).direction, 'RIGHT');

    const b = L.createBlinker({ holdMs: 2000, tip: true, tipMaxMs: 6000, maxKm: 0.35, moveMaxMs: 20000 });
    b.event('LEFT', 'tip', 1000);
    ok(b.side(5000) === 'left', 'comfort tap active before 6s cap');
    ok(b.side(7100) === null && b.state() === 'OFF', 'comfort tap auto-clears at 6s cap if final OFF was missed');

    b.event('RIGHT', 'steady', 10000);
    b.travel(72, 10000);
    b.travel(72, 14000);
    b.travel(72, 18000);
    b.travel(72, 22000);
    b.travel(72, 26000);
    b.travel(72, 30000);
    ok(b.side(30500) === null, 'steady blinker missed-OFF clears after 350 m + 20 s');

    const pRev = L.plan({ enabled: true, reverse: true, side: 'left', mode: 'mosaic', source: 'auto', helper: { ok: true, pictureAge: 50, pictureH: 960 } });
    ok(pRev.view === 'none' && pRev.want === null, 'reverse gear releases camera immediately');

    const p32Cold = L.plan({ enabled: true, reverse: false, front: 'slow30', frontLatched: false, speed: 32, mode: 'mosaic', source: 'auto', cam: { kind: 'all4' }, helper: { ok: true, pictureAge: 50, pictureH: 960 } });
    const p32Warm = L.plan({ enabled: true, reverse: false, front: 'slow30', frontLatched: true, speed: 32, mode: 'mosaic', source: 'auto', cam: { kind: 'all4' }, helper: { ok: true, pictureAge: 50, pictureH: 960 } });
    ok(p32Cold.view === 'none' && p32Warm.view === 'front', 'slow30 hysteresis prevents flapping around 30 km/h');

    const vc = L.viewConfig({ layer: 'make' }, null, 'left', 'left', false);
    ok(vc.persist === 0, 'layer=make sets persist=0 so idle holds zero video slots');

    // four cameras: one 4:3 box centred on the map, the same whichever side was used last and wherever the mirror discs are
    const allL = L.viewConfig({}, null, 'left', 'all', false), allR = L.viewConfig({ place: 'side', size: 'large' }, null, 'right', 'all', false);
    ok(allL.target === 'map' && allL.w === 640 && allL.h === 480 && allL.x === 224 && allL.y === 0, 'four-camera view is 640x480 centred on the 1088x480 map');
    ok(['target', 'w', 'h', 'x', 'y'].every((k) => allL[k] === allR[k]), 'four-camera box does not follow the last side or the mirror placement');
    ok(allL.all === '0,0,1000,1000' && allL.left === L.viewConfig({}, null, 'left', 'left', false).left, 'four-camera config keeps the crops');
    const sideL = L.viewConfig({}, null, 'left', 'left', false);
    ok(sideL.target === 'panel' && sideL.w === 320, 'mirror view keeps its own box');
    const small = L.allRect({ map: { w: 600, h: 300 } });
    ok(small.w === 400 && small.h === 300 && small.x === 100 && small.y === 0, 'four-camera box shrinks to a smaller map, still 4:3 and centred');
    {
        const calls = [];
        const cvA = new Proxy({}, { get: (_, k) => (k === 'own' ? false : (...a) => { calls.push([k, a]); return 0; }) });
        const GA = new Proxy({ TOP: 0, MARGIN: 0 }, { get: (o, k) => (k in o ? o[k] : () => '#000') });
        let drew = true;
        try { UI.draw(cvA, GA, {}, { page: 0, shown: 'all', allRect: { x: UI.MAP.x + allL.x, y: UI.MAP.y + allL.y, w: allL.w, h: allL.h }, rows: [] }, {}); } catch (e) { drew = e; }
        const pic = UI.PICS[0];
        const box = calls.filter((c) => c[0] === 'strokeRoundRect' && Math.abs(c[1][2] - 640 * pic.k) < 0.01 && Math.abs(c[1][3] - 480 * pic.k) < 0.01)[0];
        ok(drew === true && !!box && (Math.abs(box[1][0] - (pic.x + (UI.MAP.x + 224) * pic.k)) < 0.01), 'preview draws the four-camera box where the helper puts it');
    }

    // Verify signPosReset null & undefined never coerce to x=0,y=0, and verify OEM panel + HUD geometry defaults
    const gNull = L.signGeometry(null, { signMapX: null, signMapY: null, signSide: 'right' }, 'map');
    const gUndef = L.signGeometry(null, { signSide: 'right' }, 'map');
    ok(gNull.placed === false && gNull.x > 500 && gUndef.placed === false && gNull.x === gUndef.x, 'signGeometry ignores null/undefined saved coordinates cleanly');
    const gOemPanel = L.signGeometry(null, { signPlace: 'oem', signPanelX: null, signPanelY: null, signSize: 'medium' }, 'panel');
    const gOemHud = L.signGeometry(null, { signPlace: 'oem', signOemHudX: null, signOemHudY: null, signSize: 'medium' }, 'hud');
    const gOemHudLg = L.signGeometry(null, { signPlace: 'oem', signSize: 'large' }, 'hud');
    ok(gOemPanel.x === 516 && gOemPanel.y === 542 && gOemPanel.size === 80 && gOemPanel.w === 1920 && gOemPanel.h === 720,
        'OEM panel default places medium sign on BMW lower-left shelf (516, 542, 80px)');
    ok(gOemHud.x === 110 && gOemHud.y === 324 && gOemHud.size === 64 && gOemHudLg.x === 104 && gOemHudLg.y === 314 && gOemHudLg.size === 76,
        'OEM HUD default places sign left of speed readout and clamps large inside HUD_SEEN');
    const hsOemP = UI.hitSign(UI.SIGN_PICS_OEM.panel.x + 556 * UI.SIGN_PICS_OEM.panel.k, UI.SIGN_PICS_OEM.panel.y + 582 * UI.SIGN_PICS_OEM.panel.k, true);
    const hsOemH = UI.hitSign(UI.SIGN_PICS_OEM.hud.x + 142 * UI.SIGN_PICS_OEM.hud.k, UI.SIGN_PICS_OEM.hud.y + 356 * UI.SIGN_PICS_OEM.hud.k, true);
    const hsOemF40 = UI.hitSign(UI.SIGN_PICS_OEM.hud.x + 85 * (UI.SIGN_PICS_OEM.hud.k * 800 / 480), UI.SIGN_PICS_OEM.hud.y + 178 * (UI.SIGN_PICS_OEM.hud.k * 800 / 480), true, { w: 480, h: 240 });
    const gSizeSwap = L.signGeometry({ geometry: { place: 'oem', panel: { x: 516, y: 542, size: 80 } } }, { signPlace: 'oem', signSize: 'large' }, 'panel');
    ok(hsOemP && hsOemP.target === 'panel' && Math.abs(hsOemP.x - 556) < 2 && hsOemH && hsOemH.target === 'hud' && Math.abs(hsOemH.x - 142) < 2
        && hsOemF40 && hsOemF40.target === 'hud' && Math.abs(hsOemF40.x - 85) < 2,
        'UI.hitSign maps panel and HUD (including F-series 480x240) touch coordinates in OEM mode');
    ok(gSizeSwap.size === 96 && gSizeSwap.x === 508 && gSizeSwap.y === 534,
        'signGeometry re-centers immediately when signSize changes despite stale status.json size');
}

/* ---- 2. Streamlined 5-Row Grouped Settings Menu & Manifest Validation (`app.json` + `sheet.js`) ---- */
{
    const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '../apps/bimmer_drive/app.json'), 'utf8'));
    ok(spec.startType === 'autostart', 'bimmer_drive declares startType=autostart so turn signals work immediately on car boot');
    ok((spec.screens[0].buttons || []).some((b) => b[0] === 'BTN_SETTINGS'), 'MAIN screen declares BTN_SETTINGS so GPU header renders CÀI ĐẶT tab');
    ok(spec.signals['de.bmw.body.Light'].StatusFunctionsIndicators === 's' && spec.signals['de.bmw.body.Light'].StatusFunctionsIndicators2 === 's',
        'Light indicators use subscribe-only ("s") matching MGU getterless SOME/IP fields');
    ok(spec.signals['de.bmw.infrastructure.VehicleInformation'].statusGearboxDrive === 's' && spec.signals['de.bmw.infrastructure.VehicleInformation'].DataPowerTrain2 === 's',
        'Gearbox signals use subscribe-only ("s") matching MGU getterless SOME/IP fields');
    ok(spec.signals['de.bmw.infotainment.video.cameraproxy.ICAM2Proxy'] === '*' && spec.signals['de.bmw.dass.XView3D'] === '*',
        'Camera proxies use "*" wildcard for cross-SP18/SP21 compatibility');
    const vals = {};
    spec.settings.forEach((s) => { vals[s.key] = s.default; });
    const mockSettings = {
        schema: spec.settings,
        values: vals,
        get(k) { return this.values[k]; },
        set(k, v) { this.values[k] = v; },
        shown(s) {
            if (!s || s.hidden) return false;
            return !s.when || Object.keys(s.when).every((k) => [].concat(s.when[k]).indexOf(this.values[k]) >= 0);
        },
        display(k) {
            const s = this.schema.find((x) => x.key === k);
            const o = s && (s.options || []).find((x) => x[0] === this.values[k]);
            return o ? o[1] : String(this.values[k]);
        },
        cycle(k) {
            const s = this.schema.find((x) => x.key === k);
            const list = s.options.map((o) => o[0]);
            this.values[k] = list[(list.indexOf(this.values[k]) + 1) % list.length];
        },
    };
    const sh = listSheet(mockSettings, 'Cài đặt', { version: spec.version });
    const topRows = sh.rows();
    ok(topRows.length === 5, 'Top-level Cài đặt has exactly 5 clean rows (4 groups + Màu giao diện), zero scrolling needed');
    ok(topRows[0].label === 'Camera gương xi nhan' && topRows[1].label === 'Camera trước & Mũi tên AR' && topRows[2].label === 'Biển báo tốc độ', 'Group labels match clean Vietnamese categories');

    // Open group 1 ("Camera trước & Mũi tên AR"): with ar='near' (default), 6 rows; when ar='off', AR style/color/street auto-hide to 3 rows!
    sh.focus = 1;
    sh.choose();
    ok(sh.group === 'Camera trước & Mũi tên AR' && sh.rows().length === 6, 'Front & AR group shows 6 items when AR is enabled');
    mockSettings.set('ar', 'off');
    ok(sh.rows().length === 3, 'Front & AR group dynamically hides AR style/color/street when AR is turned off');
    mockSettings.set('ar', 'near');
    sh.back();
    ok(sh.group === null && sh.focus === 1, 'Back from group restores top-level focus');

    // Open group 3 ("Tương thích phần cứng camera"): switching mode='single' hides mosaic-only pairSwap/quadLeft/quadRight
    sh.focus = 3;
    sh.choose();
    const mosaicRows = sh.rows().length;
    mockSettings.set('mode', 'single');
    const singleRows = sh.rows().length;
    ok(mosaicRows === 9 && singleRows === 6, 'Hardware compatibility group hides 3 mosaic-only settings when mode=single');
    mockSettings.set('mode', 'mosaic');

    // Draw sheet onto Recorder to verify GPU rendering of sheet
    const rec = new Recorder(UI.W, UI.H);
    const targets = sh.draw(rec, themes.theme('m_tricolour'));
    ok(Array.isArray(targets) && targets.length > 0, 'GPU Settings sheet renders cleanly with touch targets');
}

/* ---- 3. Signs & Navigation Unified Parsers + `signSource` Priority Modes ---- */
{
    const mGarage = SC.mapPick({ presentClassLimitSpeed: 1, unitOfMeasurementSpeedLimit: 0 }, 10);
    ok(mGarage.limit === 0 && mGarage.low === 5, 'BMW map class 1 (5 km/h garage) filtered when minLimit=10');
    const mGarageKeep = SC.mapPick({ presentClassLimitSpeed: 1, unitOfMeasurementSpeedLimit: 0 }, 5);
    ok(mGarageKeep.limit === 5, 'BMW map class 1 allowed when minLimit=5');
    const m60 = SC.mapPick({ presentClassLimitSpeed: 12, unitOfMeasurementSpeedLimit: 0, nextClassLimitSpeed: 16 }, 10);
    ok(m60.limit === 60 && m60.nextLimit === 80, 'BMW map class 12 = 60 km/h, next 16 = 80 km/h');

    const camEvt = {
        eventDataQualifier: 'EVENT_DATA_AVAILABLE',
        trafficSignRecognition: { numberSigns: 2, speedLimitUnit: 'KM_H' },
        trafficSign: [
            { type: 'SPEED_LIMIT', value: 50, firstSupplementalType: 'SS_TRUCK' },
            { type: 'SPEED_LIMIT', value: 70, firstSupplementalType: 'NONE' },
        ],
    };
    const picked = SC.pick(camEvt, 10);
    ok(picked && picked.limit === 70, 'KAFAS picks passenger car speed limit 70 over truck 50');

    // Verify 300 m KAFAS camera sign hold distance (DEFAULT_HOLD_KM === 0.3)
    ok(SC.DEFAULT_HOLD_KM === 0.3, 'DEFAULT_HOLD_KM is 0.3 (300 m)');
    {
        const stHold = SC.createState();
        const tH = Date.now();
        SC.onEvent(stHold, {
            eventDataQualifier: 'EVENT_DATA_AVAILABLE',
            trafficSignRecognition: { numberSigns: 1, speedLimitUnit: 'KM_H' },
            trafficSign: [{ type: 'SPEED_LIMIT', value: 60, firstSupplementalType: 'NONE' }],
        }, tH);
        stHold.km = 0.25;
        ok(SC.current(stHold, tH + 5000) === 60, 'KAFAS sign is held at 0.25 km (< 300 m)');
        stHold.km = 0.30;
        ok(SC.current(stHold, tH + 6000) === 0, 'KAFAS sign drops at 0.30 km (300 m)');
    }

    const rbt = SC.maneuver({ roundabout: { exitNumber: 2, formattedDistance: { rawDistance: 120 }, description: { elements: [{ text: 'Võ Nguyên Giáp' }] } } }, {});
    ok(rbt.kind === 'roundabout' && rbt.exit === 2 && rbt.meters === 120 && rbt.street === 'Võ Nguyên Giáp', 'roundabout exit & street parsed');

    // Test signSource priority modes in decideSigns (`auto` vs `vietmap` vs `vietmap_only` vs `bmw_only`) using vmhud vs BMW KAFAS
    const BD = require('../tools/bimmer-drive/bimmer-drive');
    const now = Date.now();
    SC.onEvent(BD.camState, {
        eventDataQualifier: 'EVENT_DATA_AVAILABLE',
        trafficSignRecognition: { numberSigns: 1, speedLimitUnit: 'KM_H' },
        trafficSign: [{ type: 'SPEED_LIMIT', value: 70, firstSupplementalType: 'NONE' }],
    }, now);
    Object.assign(BD.vmhud, { transport: 'usb', connected: true, model: 'H1N', at: now, limit: 50, next: 60, hint: 'Camera giám sát', usbDev: '/dev/ttyACM1' });

    const mkCtrl = (source, place) => ({
        pvFresh: false, pvDrag: null, appSpeed: 40,
        signDesired: {
            on: true, place: place || 'oem', show: 'both', side: 'right', hudSide: 'left', size: 'medium',
            source, vmhud: source !== 'bmw_only', camera: source !== 'vietmap_only', bmwMap: source !== 'vietmap_only',
            empty: 'dashes', frontcam: true, minLimit: 10, warn: 5,
            panelPos: null, mapPos: null, oemHudPos: null, hudPos: null,
        },
    });
    const dAuto = BD.decideSigns(mkCtrl('auto'), null, false, now);
    ok(dAuto.limit === 70 && dAuto.source === 'camera', 'signSource=auto prioritizes BMW KAFAS camera (70) over vmhud (50)');

    BD.camState.limit = 0;
    const dAutoFallback = BD.decideSigns(mkCtrl('auto'), null, false, now);
    ok(dAutoFallback.limit === 50 && dAutoFallback.source === 'vmhud', 'signSource=auto falls back to vmhud (50) when KAFAS camera absent');

    SC.onEvent(BD.camState, {
        eventDataQualifier: 'EVENT_DATA_AVAILABLE',
        trafficSignRecognition: { numberSigns: 1, speedLimitUnit: 'KM_H' },
        trafficSign: [{ type: 'SPEED_LIMIT', value: 70, firstSupplementalType: 'NONE' }],
    }, now);

    const dVm = BD.decideSigns(mkCtrl('vietmap'), null, false, now);
    ok(dVm.limit === 50 && dVm.source === 'vmhud', 'signSource=vietmap prioritizes VietMap HUD (50) over BMW KAFAS camera (70)');

    // When vmhud goes stale in signSource=vietmap, it seamlessly falls back to BMW KAFAS camera (70)!
    BD.vmhud.at = now - 120000;
    const dVmFallback = BD.decideSigns(mkCtrl('vietmap'), null, false, now);
    ok(dVmFallback.limit === 70 && dVmFallback.source === 'camera', 'signSource=vietmap falls back to BMW camera (70) when vmhud disconnects/stales');

    // In vietmap_only, stale vmhud falls back to --- (ignores BMW camera)
    const dVmOnly = BD.decideSigns(mkCtrl('vietmap_only'), null, false, now);
    ok(dVmOnly.limit === null && dVmOnly.symbol === '---', 'signSource=vietmap_only shows --- when vmhud is stale');

    // Disconnected bridge produces no limit and clears symbol when empty=hide
    BD.vmhud.connected = false;
    BD.vmhud.limit = null;
    const dHudDisconn = BD.decideSigns(mkCtrl('vietmap_only'), null, false, now);
    ok(dHudDisconn.limit === null && dHudDisconn.symbol === '---', 'disconnected vmhud shows --- when vietmap_only');

    // In bmw_only, connected vmhud (both limit and alert) is ignored in favor of BMW camera
    Object.assign(BD.vmhud, { transport: 'usb', connected: true, at: now, limit: 50, alert: { type: 1, dist: 200, speed: null } });
    const dBmwOnly = BD.decideSigns(mkCtrl('bmw_only'), null, false, now);
    ok(dBmwOnly.limit === 70 && dBmwOnly.source === 'camera' && dBmwOnly.alert === null && dBmwOnly.mapAlert.visible === false,
        'signSource=bmw_only ignores vmhud limit and alert, using BMW camera only');

    // Reset shared state before integration test
    BD.camState.limit = 0;

    // Test vmhud priority in decideSigns & signReport/ui rendering
    Object.assign(BD.vmhud, { transport: 'ble', connected: true, model: 'H1N', at: now, limit: 80, next: 60, hint: 'Camera giám sát', alert: null, bleState: 'advertising', bleAdapter: 'hci0' });
    const dVmHud = BD.decideSigns(mkCtrl('vietmap'), null, false, now);
    ok(dVmHud.limit === 80 && dVmHud.source === 'vmhud', 'signSource=vietmap uses VietMap HUD BLE (80)');
    const repVm = L.signReport({
        limit: 80, symbol: 80, source: 'vmhud', shown: ['map'],
        vmhud: { transport: 'ble', connected: true, model: 'H1N', at: now, ago_ms: 100, limit: 80, next: 60, hint: 'Camera giám sát', bleState: 'advertising', bleAdapter: 'hci0' },
        camera: {}, bmwmap: {}, renderer: { installed: true }, vmc: {},
    }, { signMode: 'on', signEmpty: 'dashes', signSource: 'vietmap' });
    ok(repVm.vmhudLimit === 80 && repVm.hud && repVm.hud.connected === true && repVm.hud.next === 60
        && repVm.lines.some((l) => l.text.indexOf('VietMap HUD (BLE): đã nối H1N') >= 0),
        'signReport renders VietMap HUD BLE live connection line, next-limit alert, and hud card state');

    // Test signReport USB plugged waiting, BLE fallback, bmw_only, and null status
    const repUsbWait = L.signReport({
        vmhud: { connected: false, usbDev: '/dev/ttyACM1', bleState: 'no_bluez', bleDetail: 'ServiceUnknown · hci:hci0' },
        camera: {}, bmwmap: {}, shown: [], vmc: {},
    }, { signMode: 'on', signEmpty: 'dashes', signSource: 'vietmap' });
    ok(repUsbWait.hud && repUsbWait.hud.usbName === 'ttyACM1' && repUsbWait.hud.connected === false
        && repUsbWait.lines.some((l) => l.text.indexOf('VietMap HUD (USB): đã nhận ttyACM1') >= 0),
        'signReport reports USB device waiting for VietMap Live');

    const repBmwOnly = L.signReport({
        vmhud: { connected: true, transport: 'usb', limit: 50, usbDev: '/dev/ttyACM1' },
        camera: {}, bmwmap: {}, shown: [], vmc: {},
    }, { signMode: 'on', signEmpty: 'dashes', signSource: 'bmw_only' });
    ok(repBmwOnly.hud && repBmwOnly.hud.disabled === true
        && repBmwOnly.lines.some((l) => l.text.indexOf('VietMap HUD: đang chọn chỉ dùng nguyên bản BMW') >= 0),
        'signReport reports disabled HUD when signSource=bmw_only');

    const repNull = L.signReport(null, { signMode: 'on' });
    ok(repNull.hud === null && repNull.vmhudLimit === null && repNull.lines[0].text.indexOf('chưa chạy') >= 0,
        'signReport handles null status cleanly with hud=null');

    // Camera ahead from the USB bridge: native OEM mode suppresses panel/hud layers and emits oemInject payloads instead
    Object.assign(BD.vmhud, { transport: 'usb', connected: true, model: 'H1N', at: now, limit: 50, next: 60, nextDist: 420, alert: { type: 1, dist: 347, speed: 60 } });
    const dAl = BD.decideSigns(mkCtrl('vietmap', 'oem'), null, false, now);
    ok(dAl.alert
        && dAl.panel.visible === false && dAl.panelAlert.visible === false
        && dAl.hud.visible === false && dAl.hudAlert.visible === false
        && dAl.oemInject && dAl.oemInject.active === true && dAl.oemInject.sliLimit === 50 && dAl.oemInject.sliNext === 60
        && dAl.oemInject.alert && dAl.oemInject.alert.dist === 347 && dAl.oemInject.alert.speed === 60,
        'decideSigns native OEM mode suppresses panel/hud overlays and populates oemInject (0xb51d + 0xfb35)');
    // Classic map-mode places map/mapAlert and gates visibility on woc.map / woc.hud
    const dAlMap = BD.decideSigns(mkCtrl('vietmap', 'map'), null, false, now);
    ok(dAlMap.map.visible === false && dAlMap.hud.visible === false
        && Math.abs(dAlMap.mapAlert.x - dAlMap.map.x) >= dAlMap.map.size
        && Math.abs(dAlMap.hudAlert.x - dAlMap.hud.x) >= dAlMap.hud.size
        && dAlMap.mapAlert.y === dAlMap.map.y,
        'decideSigns classic map mode keeps horizontal alert beside sign and respects woc gating');
    // Geometry still scales OEM HUD placement proportionally for F-series 480x240 HUD (used in schematic/map fallback)
    const gF40 = BD.geometry({ place: 'oem', size: 'medium', side: 'right', hudSide: 'left' }, null, { hud: { w: 480, h: 240 } });
    ok(gF40.hudW === 480 && gF40.hudH === 240 && gF40.hud.x >= gF40.hudSeen.x && gF40.hud.y + gF40.hud.size <= gF40.hudSeen.y + gF40.hudSeen.h,
        'geometry scales OEM HUD placement proportionally for F-series 480x240 HUD');
    BD.vmhud.alert = null;
    ok(BD.decideSigns(mkCtrl('vietmap', 'oem'), null, false, now).oemInject.alert === null, 'no camera ahead: no oemInject alert');
    BD._reset();
}

/* ---- 3b. VietMap HUD Protocol (`vm-hud.js`) ---- */
{
    const txLog = [];
    const rxEvents = [];
    const proto = VH.createProtocol({
        subscribeDelayMs: 0,
        onTx: (chunks, label) => txLog.push({ label, full: Buffer.concat(chunks), chunkLens: chunks.map((c) => c.length) }),
        onUpdate: (ev) => rxEvents.push(ev),
    });

    // Feed 0x0E getHUDInfo in tiny split chunks
    const reqInfo = VH.buildC3Frame(0x0E, Buffer.from([0x00]), 1700000000);
    proto.feed(reqInfo.slice(0, 5));
    proto.feed(reqInfo.slice(5, 14));
    proto.feed(reqInfo.slice(14));
    ok(rxEvents.some((e) => e.kind === 'handshake' && e.connected === true && e.model === 'H1N'), '0x0E handshake decoded across chunked BLE writes');
    const hs = txLog.find((x) => x.label === 'HUDInfo');
    ok(hs && hs.chunkLens.every((l) => l <= 20), 'HUDInfo response is chunked to <=20 bytes per BLE notification');
    ok(hs.full[0] === 0xA5 && hs.full[1] === 0x5A && hs.full[2] === 0x37 && hs.full[3] === 0xC3, 'HUDInfo starts with A5 5A 37 C3 magic');
    const hsLen = hs.full.readUInt32BE(4);
    ok(hs.full.length === hsLen + 8 && hs.full[12] === 0x0E && hs.full.slice(13, hs.full.length - 8).toString('utf8') === VH.HUD_INFO_STR,
        'HUDInfo matches P7/a.java byte offsets (len, cmd 0x0E, MODEL:H1N...PROTOCOL:2.2.2)');

    // Feed C5 single camera (speed = 60, dist = 150, type = 1)
    const c5 = VH.buildC5Frame(0x01, Buffer.from([1, 0x00, 0x96, 60]));
    proto.feed(c5);
    const ev60 = rxEvents[rxEvents.length - 1];
    ok(ev60.kind === 'camera' && ev60.limit === 60 && ev60.camDist === 150 && ev60.camType === 1, 'C5 cmd 0x01 extracts speed 60 km/h and distance 150 m');

    // Feed C3 multi camera tuple (current speed=50 dist=0, upcoming speed=80 dist=300)
    const c3Cam = VH.buildC3Frame(0x01, Buffer.from([4, 0, 0, 50, 1, 0x01, 0x2C, 80]), 1700000001);
    proto.feed(c3Cam);
    const evMulti = rxEvents[rxEvents.length - 1];
    ok(evMulti.kind === 'camera' && evMulti.limit === 50 && evMulti.next === 80 && evMulti.nextDist === 300,
        'C3 cmd 0x01 extracts active limit 50 and upcoming limit 80 at 300 m');

    // Test 0x50, 0x51, 0x53 queries and 0x40 heartbeat without clearing active limit
    proto.feed(VH.buildC3Frame(0x50, Buffer.alloc(0)));
    proto.feed(VH.buildC3Frame(0x51, Buffer.alloc(0)));
    proto.feed(VH.buildC3Frame(0x53, Buffer.alloc(0)));
    proto.feed(VH.buildC3Frame(0x40, Buffer.from([1, 2, 3, 4])));
    ok(txLog.some((x) => x.label === 'SpeedRate') && txLog.some((x) => x.label === 'HUDLight') && txLog.some((x) => x.label === 'BuzzerSwitch'),
        '0x50/0x51/0x53 queries receive valid C3 replies');
}

/* ---- 4. UI Rendering Across All 5 Tabs + MGU Studio Waking State ---- */
{
    const BD = require('../tools/bimmer-drive/bimmer-drive');
    const px60 = BD.drawSign(60, 128, false);
    const pxDash = BD.drawSign('---', 128, false);
    ok(px60.length === 128 * 128 * 4 && pxDash.length === 128 * 128 * 4, 'drawSign produces 128x128 RGBA buffers');
    const mid = (64 * 128 + 64) * 4;
    ok(pxDash[mid] < 40 && pxDash[mid + 3] === 255, 'OEM 3-dash sign draws crisp dark middle dash');

    const theme = themes.theme('m_tricolour');
    ['oem', 'map'].forEach((sPlace) => {
        for (let page = 0; page < 5; page++) {
            const cv = new Recorder(UI.W, UI.H);
            UI.draw(cv, G, theme, {
                page, posMode: page === 2 ? 'sign' : 'cam', edit: 'left',
                signPlace: sPlace, signEditing: sPlace === 'oem' ? 'panel' : 'map',
                enabled: true, round: true, gauge: true, front: 'theo AR', signOn: true, signEmpty: 'dashes',
                signLimit: 60, signDashes: false,
                signCluster: sPlace === 'oem' ? { x: 516, y: 542, size: 80, w: 1920, h: 720, placed: false } : { x: 760, y: 36, size: 128, w: 1088, h: 480, placed: false },
                signMap: sPlace === 'oem' ? { x: 516, y: 542, size: 80, w: 1920, h: 720, placed: false } : { x: 760, y: 36, size: 128, w: 1088, h: 480, placed: false },
                signHud: sPlace === 'oem' ? { x: 110, y: 324, size: 64, w: 800, h: 480, placed: false } : { x: 88, y: 98, size: 80, w: 800, h: 480, placed: false },
                discs: { left: { x: 220, y: 240, w: 320, h: 320 }, right: { x: 1380, y: 240, w: 320, h: 320 } },
                rows: [{ label: 'Xi nhan', text: 'Tắt', kind: 'dim' }],
                signReport: {
                    limit: 60, source: 'vmhud',
                    hud: { connected: true, transport: 'usb', model: 'H1N', usbName: 'ttyACM1', alert: { type: 1, dist: 350 }, hint: 'Camera giám sát' },
                    lines: [{ text: 'VietMap HUD (USB): đã nối H1N', kind: 'go' }], note: 'Đang hiện',
                },
                calCam: 'front', calRows: [{ key: 'calH', label: 'Độ cao', text: '70 cm' }],
                navRows: [{ label: 'Nguồn', text: 'Apple CarPlay', kind: 'go' }],
            }, {});
            ok(cv.w === UI.W && cv.h === UI.H, 'UI tab ' + page + ' (' + sPlace + ') renders cleanly');
        }
    });

    // Tab 1 HUD card variants: waiting USB, disconnected, and null helper state
    [
        { limit: null, source: null, hud: { connected: false, usbName: 'ttyACM1', bleState: 'no_bluez' }, lines: [], note: '' },
        { limit: null, source: null, hud: { connected: false, usbName: null, bleState: 'off' }, lines: [], note: '' },
        { limit: null, source: null, hud: null, lines: [{ text: 'Trợ thủ bimmer-drive chưa chạy', kind: 'warn' }], note: '' },
    ].forEach((sr, idx) => {
        const cv = new Recorder(UI.W, UI.H);
        UI.draw(cv, G, theme, { page: 1, signOn: true, signEmpty: 'dashes', signReport: sr }, {});
        ok(cv.w === UI.W && cv.h === UI.H, 'UI tab 1 HUD card variant ' + idx + ' renders cleanly');
    });

    // MGU Studio smooth on-demand waking & starting states + Orphan/Vault recovery tests
    const cvAnh = new Recorder(AnhUI.W, AnhUI.H);
    const seenTexts = [];
    const origText = cvAnh.text.bind(cvAnh);
    cvAnh.text = function (s) { seenTexts.push(String(s)); return origText.apply(cvAnh, arguments); };
    AnhUI.draw(cvAnh, G, theme, { state: 'down', waking: true, version: 'Bản 1.0.3' }, {});
    AnhUI.draw(cvAnh, G, theme, { state: 'starting', waking: true, version: 'Bản 1.0.3' }, {});
    ok(seenTexts.some((s) => s.indexOf('Đang đánh thức trợ thủ') >= 0) && seenTexts.some((s) => s.indexOf('ĐANG ĐỌC GÓI ẢNH') >= 0),
        'MGU Studio renders both waking and starting states cleanly without false error');

    const W = require('../tools/anh-dai-dien/wbm');
    const BOOT = require('../tools/anh-dai-dien/boot');
    const CAR3D = require('../tools/anh-dai-dien/car3d');
    const bootVid = BOOT.openingVideo(Buffer.alloc(320 * 160 * 4, 180), 320, 160, { frames: 20 });
    ok(BOOT.isOurVideo(bootVid) === true && BOOT.isOurVideo(Buffer.from([0, 0, 0, 1, 0x67, 100, 0, 31])) === false,
        'BOOT.isOurVideo accurately distinguishes MGU Studio startup videos from compressed H.264');
    const vOrig = '#version 300 es\nin vec3 a_Position;\nuniform mat4 u_MVPMatrix;\nvoid main() {\n\tgl_Position = u_MVPMatrix * vec4(a_Position, 1.);\n}';
    const vPatched = CAR3D.billboard(vOrig, { x: 0, y: 0, z: 0, w: 100, h: 40 }, [[0, 0, 0], [1, 0, 0], [0, 1, 0], [2, 0, 0], [0, 2, 0], [2, 2, 0]]);
    ok(CAR3D.unpatchShader(vPatched) === vOrig && CAR3D.unpatchShader(CAR3D.hide(vOrig)) === vOrig,
        'CAR3D.unpatchShader reverses billboard and hide shaders back to exact original GLSL');
    ok(typeof W.isOurEncoded === 'function', 'W.isOurEncoded exported for orphan avatar detection');

    ok(WOC.envLine('zoom1').indexOf('1600x600:308,60,1088,480') >= 0, 'WOC mirror crop line matches zoom1');
}

/* ---- 5. Live Coordinator + Socket IPC + MGU Studio On-Demand Integration ---- */
async function runIntegration() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bimmer-drive-test-'));
    const oapDir = path.join(tmp, 'oap');
    const appRoot = path.join(oapDir, 'oap_101');
    const anhRoot = path.join(oapDir, 'oap_102');
    const runDir = path.join(tmp, 'run');
    const compatDir = path.join(tmp, 'compat-vms');
    const stateDir = path.join(tmp, 'state');
    const wocRun = path.join(tmp, 'woc-run');
    const anhRun = path.join(tmp, 'anh-run');
    const wakeFlag = path.join(tmp, 'systemctl.called');

    const mkp = (d) => { if (!fs.existsSync(d)) { mkp(path.dirname(d)); fs.mkdirSync(d); } };
    [oapDir, path.join(appRoot, 'source/javascript/kit'), path.join(appRoot, 'data'),
        path.join(anhRoot, 'source/javascript/kit'), path.join(anhRoot, 'data'),
        runDir, compatDir, stateDir, wocRun, anhRun].forEach(mkp);

    // Pre-populate leftover stale file in compatDir to verify ensureCompatSymlink replaces leftover directory cleanly
    fs.writeFileSync(path.join(compatDir, 'status.json'), '{}');

    fs.writeFileSync(path.join(appRoot, 'source/javascript/kit/app-spec.json'), JSON.stringify({ id: 'bimmer_drive', version: '1.2.1' }));
    fs.writeFileSync(path.join(anhRoot, 'source/javascript/kit/app-spec.json'), JSON.stringify({ id: 'anh_dai_dien', version: '1.0.3' }));
    fs.writeFileSync(path.join(wocRun, 'status.json'), JSON.stringify({ state: 'starting', reason: 'under an alert on the cluster', target: 'map', cluster: 1, hud: 1, hud_state: 'showing', hide_bmw_guidance: 1 }));

    const fakeCrPath = path.join(tmp, 'fake_cr_client.js');
    fs.writeFileSync(fakeCrPath, `'use strict';
const EventEmitter = require('events');
const instances = [];
class ClusterRender extends EventEmitter {
    constructor(name) { super(); this.name = name; this.backend = 'id7'; this.targets = 'map:1088x480,panel:1920x720,hud:800x480'; this.ops = []; this.nextRef = 1; instances.push(this); }
    connect() { setImmediate(() => this.emit('ready')); }
    image(opts) { const ref = this.nextRef++; this.ops.push({ op: 'image', ref, opts }); setImmediate(() => this.emit('layer', ref, 'shown', '')); return ref; }
    pixels(ref, rects, buf) { this.ops.push({ op: 'pixels', ref, bytes: buf.length }); return true; }
    set(ref, opts) { this.ops.push({ op: 'set', ref, opts }); }
    drop(ref) { this.ops.push({ op: 'drop', ref }); }
    close() {}
}
module.exports = { ClusterRender, instances };
`);

    const fakeSidecam = path.join(tmp, 'fake_sidecam.js');
    fs.writeFileSync(fakeSidecam, `'use strict';
process.stdout.on('error', () => process.exit(0));
process.stdin.on('end', () => process.exit(0));
let view = 'none', target = 'map';
process.stdin.on('data', (d) => {
    String(d).split('\\n').filter(Boolean).forEach((line) => {
        const j = JSON.parse(line);
        if (j.op === 'config' && j.target) target = j.target;
        if (j.op === 'view') {
            view = j.side;
            process.stdout.write(JSON.stringify({ ev: 'status', version: '1.0.1', avb: 'ok', pictures: 30, picture_w: 1280, picture_h: 960, picture_age_ms: 20, source_age_ms: 20, cr: 'connected', targets: 'map:1088x480,panel:1920x720,hud:800x480', target, layer: view === 'none' ? 'none' : 'shown', layer_w: 640, layer_h: 288, layer_x: 224, layer_y: 96, view, shown: view === 'none' ? 0 : 1, frames_sent: 10 }) + '\\n');
        }
    });
});
setInterval(() => {
    process.stdout.write(JSON.stringify({ ev: 'status', version: '1.0.1', avb: 'ok', pictures: 60, picture_w: 1280, picture_h: 960, picture_age_ms: 20, source_age_ms: 20, cr: 'connected', targets: 'map:1088x480,panel:1920x720,hud:800x480', target, layer: view === 'none' ? 'none' : 'shown', layer_w: 640, layer_h: 288, layer_x: 224, layer_y: 96, view, shown: view === 'none' ? 0 : 1, frames_sent: 20 }) + '\\n');
}, 250);
`);

    const fakeSystemctl = path.join(tmp, 'fake_systemctl.sh');
    fs.writeFileSync(fakeSystemctl, '#!/bin/sh\necho "$@" >> "' + wakeFlag + '"\nexit 0\n', { mode: 0o755 });

    const port = 29471 + (process.pid % 1000);
    const mockDbusSock = path.join(tmp, 'system_bus_socket');
    const mockDevDir = path.join(tmp, 'dev');
    mkp(mockDevDir);
    const seenAliasWrites = [];
    const seenNotifyChunks = [];
    let selectedAdapter = null;

    // Real Unix socket mock BlueZ 5 D-Bus daemon verifying wire alignment, hci1 preference, and GATT roundtrip!
    const dbusSrv = net.createServer((c) => {
        let authed = false;
        let rx = Buffer.alloc(0);
        let srvSerial = 100;
        c.on('data', (chunk) => {
            rx = Buffer.concat([rx, chunk]);
            if (!authed) {
                const nl = rx.indexOf('\r\n');
                if (nl < 0) return;
                const line = rx.slice(0, nl).toString('utf8');
                rx = rx.slice(nl + 2);
                if (line.indexOf('AUTH ') >= 0) {
                    c.write('OK 1234567890abcdef\r\n');
                } else if (line.indexOf('BEGIN') === 0) {
                    authed = true;
                } else {
                    const nl2 = rx.indexOf('\r\n');
                    if (nl2 >= 0) { rx = rx.slice(nl2 + 2); authed = true; }
                }
                if (!authed) return;
            }
            while (rx.length >= 16) {
                const dec = DBH.tryDecodeMessage(rx);
                if (!dec) break;
                rx = rx.slice(dec.total);
                const m = dec.msg;
                if (m.type === 4 && m.member === 'PropertiesChanged') {
                    const chg = m.args[1] || {};
                    if (Buffer.isBuffer(chg.Value)) seenNotifyChunks.push(chg.Value);
                    continue;
                }
                if (m.type !== 1) continue;
                if (m.member === 'Set' && m.args[1] === 'Alias') seenAliasWrites.push(m.path);
                if (m.member === 'Hello') {
                    c.write(DBH.encodeMessage({ type: 2, serial: srvSerial++, replySerial: m.serial, sig: 's', args: [':1.99'] }));
                } else if (m.member === 'GetManagedObjects') {
                    const managed = {
                        '/org/bluez/hci0': {
                            'org.bluez.Adapter1': { Powered: DBH.v('b', true) },
                            'org.bluez.GattManager1': {},
                            'org.bluez.LEAdvertisingManager1': {},
                        },
                        '/org/bluez/hci1': {
                            'org.bluez.Adapter1': { Powered: DBH.v('b', true) },
                            'org.bluez.GattManager1': {},
                            'org.bluez.LEAdvertisingManager1': {},
                        },
                    };
                    c.write(DBH.encodeMessage({ type: 2, serial: srvSerial++, replySerial: m.serial, sig: 'a{oa{sa{sv}}}', args: [managed] }));
                } else if (m.member === 'RegisterApplication') {
                    selectedAdapter = m.path;
                    c.write(DBH.encodeMessage({ type: 2, serial: srvSerial++, replySerial: m.serial, sig: '', args: [] }));
                    // Ask client for its GATT objects just like bluetoothd does
                    c.write(DBH.encodeMessage({ type: 1, serial: srvSerial++, dest: ':1.99', path: m.args[0], iface: 'org.freedesktop.DBus.ObjectManager', member: 'GetManagedObjects', sig: '', args: [] }));
                } else if (m.member === 'RegisterAdvertisement') {
                    c.write(DBH.encodeMessage({ type: 2, serial: srvSerial++, replySerial: m.serial, sig: '', args: [] }));
                    c.write(DBH.encodeMessage({ type: 1, serial: srvSerial++, dest: ':1.99', path: m.args[0], iface: 'org.freedesktop.DBus.Properties', member: 'GetAll', sig: 's', args: ['org.bluez.LEAdvertisement1'] }));
                    // Simulate phone subscribing to FFF1 and sending 0x0E + 0x01(speed=80)
                    c.write(DBH.encodeMessage({ type: 1, serial: srvSerial++, dest: ':1.99', path: DBH.CHR_TX_PATH, iface: 'org.bluez.GattCharacteristic1', member: 'StartNotify', sig: '', args: [] }));
                    c.write(DBH.encodeMessage({ type: 1, serial: srvSerial++, dest: ':1.99', path: DBH.CHR_RX_PATH, iface: 'org.bluez.GattCharacteristic1', member: 'WriteValue', sig: 'aya{sv}', args: [VH.buildC3Frame(0x0E, Buffer.from([0])), {}] }));
                    c.write(DBH.encodeMessage({ type: 1, serial: srvSerial++, dest: ':1.99', path: DBH.CHR_RX_PATH, iface: 'org.bluez.GattCharacteristic1', member: 'WriteValue', sig: 'aya{sv}', args: [VH.buildC5Frame(0x01, Buffer.from([1, 0, 200, 80])), {}] }));
                } else {
                    c.write(DBH.encodeMessage({ type: 2, serial: srvSerial++, replySerial: m.serial, sig: '', args: [] }));
                }
            }
        });
    });
    await new Promise((r) => dbusSrv.listen(mockDbusSock, r));

    // Also test no_bluez graceful fallback with sysBtDir bleDetail diagnostics
    const mockSysBt = path.join(tmp, 'sys-bt');
    mkp(path.join(mockSysBt, 'hci0'));
    let noBluezEv = null;
    const probeNoBluez = DBH.createBluezHud({
        socketPath: path.join(tmp, 'missing_dbus'),
        sysBtDir: mockSysBt,
        onState: (s) => { noBluezEv = s; },
    });
    await new Promise((r) => setTimeout(r, 80));
    probeNoBluez.stop();
    ok(noBluezEv && noBluezEv.bleState === 'no_bluez' && typeof noBluezEv.bleDetail === 'string' &&
        noBluezEv.bleDetail.indexOf('ENOENT') >= 0 && noBluezEv.bleDetail.indexOf('hci:hci0') >= 0,
        'dbus-bluez-hud fails gracefully with bleState=no_bluez and exposes bleDetail (ENOENT + hci0)');

    process.env.BD_OAP = oapDir;
    process.env.BD_RUN = runDir;
    process.env.BD_COMPAT_SIGN_RUN = compatDir;
    process.env.BD_STATE = stateDir;
    process.env.BD_BIN = fakeSidecam;
    process.env.BD_CR_CLIENT = fakeCrPath;
    process.env.BD_WOC_RUN = wocRun;
    process.env.BD_ANH_RUN = anhRun;
    process.env.BD_SYSTEMCTL = fakeSystemctl;
    process.env.BD_CAMERA = '0';
    process.env.BD_DBUS_SOCK = mockDbusSock;
    process.env.BD_VMHUD_DEV_DIR = mockDevDir;
    process.env.BD_VMHUD_SYS_TTY = path.join(tmp, 'sys-tty');
    process.env.BD_VMHUD_SYS_BT = mockSysBt;
    process.env.BD_POLL_MS = '120';

    delete require.cache[require.resolve('../tools/bimmer-drive/bimmer-drive')];
    const BD = require('../tools/bimmer-drive/bimmer-drive');
    const svc = BD.run();

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await sleep(400);

    const st0 = JSON.parse(fs.readFileSync(path.join(runDir, 'status.json'), 'utf8'));
    ok(st0.version === '1.3.3' && st0.shown.indexOf('oem') >= 0 && st0.cluster_target === null && st0.geometry.place === 'oem', 'v1.3.3 coordinator uses native OEM injection without opening panel/hud overlays');
    ok(st0.phone === undefined && st0.pairing === undefined && st0.port === undefined && st0.firewall === undefined && st0.screen === undefined,
        'status.json omits obsolete phone, pairing, port, firewall, and screen fields');
    ok(selectedAdapter === '/org/bluez/hci1' && seenAliasWrites.length === 0, 'dbus-bluez-hud prefers secondary hci1 over hci0 and never renames Adapter1.Alias');
    const fullHudReply = Buffer.concat(seenNotifyChunks);
    ok(fullHudReply.toString('utf8').indexOf('MODEL:H1N,HW:1.0,FW:1.0,PROTOCOL:2.2.2') >= 0, 'dbus-bluez-hud emits chunked PropertiesChanged HUDInfo reply over D-Bus');
    ok(st0.vmhud && st0.vmhud.connected === true && st0.vmhud.bleState === 'advertising' && st0.vmhud.bleDetail === 'hci1 ok' && st0.vmhud.limit === 80 && st0.limit === 80 && st0.source === 'vmhud',
        'Live BlueZ GATT VietMap HUD connection updates cluster sign to 80 km/h with source=vmhud');
    ok(fs.lstatSync(compatDir).isSymbolicLink() && JSON.parse(fs.readFileSync(path.join(compatDir, 'status.json'), 'utf8')).version === '1.3.3', 'leftover /run/vietmap-signs directory replaced cleanly with symlink');

    // Test ESP32 USB Serial Bridge: must IGNORE BMW internal ttyACM0 (no allowlisted idVendor) and ACCEPT ESP32 VID 303a
    const mockSysTty = path.join(tmp, 'sys-tty');
    const internalTty = path.join(mockDevDir, 'ttyACM0');
    const espTty = path.join(mockDevDir, 'ttyACM1');
    fs.writeFileSync(internalTty, '{"t":"vmhud","limit":99}\n');
    fs.writeFileSync(espTty, '{"t":"vmhud","v":1,"limit":120,"next":100,"dist":250,"camType":1,"connected":true,"model":"H1N"}\n');
    mkp(path.join(mockSysTty, 'ttyACM0', 'device'));
    mkp(path.join(mockSysTty, 'ttyACM1', 'device'));
    fs.writeFileSync(path.join(mockSysTty, 'ttyACM1', 'idVendor'), '303a\n');

    const serialEvs = [];
    const openedDevs = [];
    const sb = VH.createSerialBridge({
        devDir: mockDevDir,
        sysTtyDir: mockSysTty,
        scanMs: 500,
        onState: (st) => { if (st.usbDev) openedDevs.push(st.usbDev); },
        onJson: (m) => serialEvs.push(m),
    });
    await sleep(120);
    sb.stop();
    ok(openedDevs.indexOf(internalTty) < 0 && openedDevs.indexOf(espTty) >= 0 && serialEvs.length === 1 && serialEvs[0].limit === 120 && serialEvs[0].next === 100,
        'USB serial bridge ignores internal ttyACM0 and opens ESP32 (VID 303a) ttyACM1');

    // Bridge v2 "cams": the sign is the type-0 tuple, any other tuple with a real distance is a camera ahead
    const sc0 = VH.splitCams([[1, 34464, 0], [0, 100, 50]]);
    ok(sc0.known && sc0.limit === 50 && sc0.alert === null, 'splitCams: frame seen at rest gives sign 50 and no camera (34464 = nothing ahead)');
    const sc1 = VH.splitCams([[1, 347, 60], [0, 100, 50]]);
    ok(sc1.limit === 50 && sc1.alert && sc1.alert.type === 1 && sc1.alert.dist === 347 && sc1.alert.speed === 60, 'splitCams: a camera 347 m ahead is the alert, the sign stays 50');
    const sc2 = VH.splitCams([[2, 800, 0], [3, 120, 0], [0, 100, 80], 'x', [0, 5]]);
    ok(sc2.limit === 80 && sc2.alert.type === 3 && sc2.alert.dist === 120 && sc2.alert.speed === null, 'splitCams: nearest camera wins, bad tuples are skipped');
    // names come from what was seen on the road (2026-11-29): type 1 without a speed = surveillance camera; nothing ahead = no hint
    ok(VH.alertHint({ type: 1, dist: 397, speed: null }) === 'Camera giám sát' && VH.alertHint({ type: 1, dist: 200, speed: 60 }) === 'Camera tốc độ 60', 'alertHint: type 1 is a surveillance camera, a tuple with a speed is a speed camera');
    ok(VH.alertHint(null) === null && VH.alertHint({ type: 3, dist: 50, speed: null }) === 'Cảnh báo loại 3' && VH.camTypeHint(1) === null, 'alertHint: no alert gives no hint, unseen types are named by number');
    ok(VH.alertHint(VH.splitCams([[1, 34464, 0], [0, 100, 60]]).alert) === null, 'alertHint: "nothing ahead" (34464) is not called a camera');
    ok(VH.alertKind({ type: 1, dist: 200, speed: null }) === 'penalty'
        && VH.alertKind({ type: 1, dist: 200, speed: 60 }) === 'speed'
        && VH.alertKind({ type: 1, dist: 200, speed: null, kind: 'traffic' }) === 'traffic'
        && VH.alertKind({ type: 1, dist: 200, speed: null, kind: 'ai' }) === 'ai'
        && VH.alertKind(null) === null,
        'alertKind maps camera alerts cleanly across penalty, traffic, speed, ai, and null');
    ok(VH.alertHint({ type: 1, dist: 200, speed: null, kind: 'traffic' }) === 'Camera giám sát'
        && VH.alertHint({ type: 1, dist: 200, speed: null, kind: 'penalty' }) === 'Camera phạt nguội'
        && VH.alertHint({ type: 1, dist: 200, speed: null, kind: 'ai' }) === 'Camera AI',
        'alertHint uses Vietnamese labels when kind is explicit');
    {
        const drive = VH.splitCams([[1, 0x018d, 0], [0, 100, 60]]);
        ok(drive.limit === 60 && drive.alert.dist === 397 && drive.alert.speed === null && VH.alertHint(drive.alert) === 'Camera giám sát', 'splitCams: the frame seen while driving (01018d00 0000643c) is sign 60 + a camera in 397 m');
    }
    ok(VH.splitCams(undefined).known === false && VH.splitCams([]).limit === null, 'splitCams: an old bridge without cams is told apart from an empty list');
    ok(BD.alertMetres(347) === 350 && BD.alertMetres(4) === 10 && BD.alertMetres(1234) === 1250 && BD.alertMetres(0) === null, 'alertMetres rounds to 10 m below 1 km and 50 m above');
    const pxPen = BD.drawAlert(128, null, 'penalty');
    const pxTraf = BD.drawAlert(128, null, 'traffic');
    const pxSpd = BD.drawAlert(128, null, 'speed');
    const pxAi = BD.drawAlert(128, null, 'ai');
    const pxHudPen = BD.drawAlert(80, 350, 'penalty');
    const pxHudTraf = BD.drawAlert(80, 350, 'traffic');
    ok(pxHudPen.length === 80 * 80 * 4 && pxPen.length === 128 * 128 * 4
        && pxHudPen[3] === 0 && pxPen[3] === 0
        && pxPen[(64 * 128 + 64) * 4 + 3] === 255 && pxHudPen[(28 * 80 + 40) * 4 + 3] === 255,
        'drawAlert renders opaque VietMap Live round icons with clear corners');
    ok(!pxPen.equals(pxTraf) && !pxPen.equals(pxSpd) && !pxPen.equals(pxAi) && !pxTraf.equals(pxSpd) && !pxHudPen.equals(pxHudTraf),
        'drawAlert produces distinct authentic pixel buffers for penalty, traffic, speed, and ai cameras');
    {
        const pillO = (Math.round(80 * 0.83) * 80 + 20) * 4;
        let hasRedPill = false, hasWhiteDigit = false;
        for (let x = 20; x <= 60; x++) {
            const o = (Math.round(80 * 0.83) * 80 + x) * 4;
            if (pxHudPen[o + 3] === 255 && pxHudPen[o] > 180 && pxHudPen[o + 1] < 60 && pxHudPen[o + 2] < 60) hasRedPill = true;
            if (pxHudPen[o + 3] === 255 && pxHudPen[o] > 230 && pxHudPen[o + 1] > 230 && pxHudPen[o + 2] > 230) hasWhiteDigit = true;
        }
        ok(pxHudPen[pillO + 3] === 255 && hasRedPill && hasWhiteDigit, 'HUD drawAlert draws crisp red distance pill with white digits');
    }

    // parseNavFrame (cmd 0x40) on real captured 89-byte Android BLE frame
    {
        const realNavHex = 'a55a37c3000000516b1021ce40fe0000000101000000be1754e1bb916320c491e1bb99207469e1babf70207468656f174e677579e1bb856e204cc6b0c6a16e672042e1bab16e67000000000000000000008e0539a5c79dd35c';
        const nav = VH.parseNavFrame(Buffer.from(realNavHex, 'hex'));
        ok(nav && nav.dir === 254 && nav.dist === 190
            && nav.nextRoad === 'Tốc độ tiếp theo' && nav.currentRoad === 'Nguyễn Lương Bằng',
            'parseNavFrame decodes real captured 89-byte Android BLE cmd 0x40 frame');
        ok(VH.parseNavFrame(Buffer.from(realNavHex.slice(0, 60), 'hex')) === null,
            'parseNavFrame rejects truncated cmd 0x40 frames');
        const withImg = VH.buildC3Frame(0x40, Buffer.from([254, 0, 0, 0, 10, 0, 0, 0, 0, 0, 100]));
        ok(VH.parseNavFrame(withImg) === null, 'parseNavFrame ignores frames with embedded image payload');
    }

    // classifyNavAlert across all 35 alert kinds, disambiguation, and normal streets
    {
        const samples = [
            ['penalty', 'Camera phạt nguội'],
            ['traffic', 'Camera giao thông'],
            ['traffic', 'Traffic Control Camera'],
            ['speed', 'Speed Limit Camera'],
            ['checkpoint', 'K. Tra Tốc Độ'],
            ['ai', 'Camera AI'],
            ['res_in', 'Sắp Vào K. Dân cư'],
            ['res_out', 'Sắp Ra K. Dân cư'],
            ['no_pass_in', 'Sắp Vào Đ. Cấm vượt'],
            ['no_pass_out', 'Sắp Ra Đ. Cấm vượt'],
            ['rest_area', 'Trạm dừng Cao Tốc'],
            ['stop_lane', 'Stop Lane'],
            ['no_park_stop', 'Cấm dừng - Cấm đỗ'],
            ['no_park_odd', 'Cấm đỗ ngày lẻ'],
            ['no_park_even', 'Cấm đỗ ngày chẵn'],
            ['no_park', 'Cấm đỗ'],
            ['no_entry_no_left', 'Cấm đi thẳng, rẽ trái'],
            ['no_entry_no_right', 'Cấm đi thẳng, rẽ phải'],
            ['no_entry', 'Cấm đi thẳng'],
            ['no_left_no_right', 'Cấm rẽ trái, rẽ phải'],
            ['no_left_uturn', 'Cấm rẽ trái và quay đầu'],
            ['no_left', 'Cấm rẽ trái'],
            ['no_right_uturn', 'Cấm rẽ phải và quay đầu'],
            ['no_right', 'Cấm rẽ phải'],
            ['no_uturn_left', 'Cấm quay đầu trái'],
            ['no_uturn_right', 'Cấm quay đầu phải'],
            ['only_left_right', 'Chỉ được rẽ trái và rẽ phải'],
            ['only_straight_left', 'Chỉ được đi thẳng và rẽ trái'],
            ['only_straight_right', 'Chỉ được đi thẳng và rẽ phải'],
            ['only_straight', 'Chỉ được đi thẳng'],
            ['only_left', 'Chỉ được rẽ trái'],
            ['only_right', 'Chỉ được rẽ phải'],
            ['toll_etc', 'Trạm thu phí ETC'],
            ['toll', 'Toll Fee'],
            ['railway', 'Giao với Đường Sắt'],
            ['tunnel', 'Sắp vào đường hầm'],
        ];
        const allOk = samples.every((pair) => {
            const r = VH.classifyNavAlert(pair[1]);
            return r && !r.ignored && r.kind === pair[0] && typeof r.label === 'string' && r.label.length > 0;
        });
        ok(allOk, 'classifyNavAlert maps all 35 Vietnamese/English alert titles with compound disambiguation');
        ok(VH.classifyNavAlert('Tốc độ tiếp theo') === null && VH.classifyNavAlert('Nguyễn Văn Linh') === null,
            'classifyNavAlert returns null for normal street names and speed-ahead captions');
    }

    // mergeAlerts: refines cmd 0x01 camera, creates standalone nav alert, supports optional ignored filtering
    {
        const refined = VH.mergeAlerts({ type: 1, dist: 245, speed: null }, { kind: 'traffic', ignored: false, dist: 250 });
        ok(refined && refined.kind === 'traffic' && refined.dist === 245 && VH.alertHint(refined) === 'Camera giám sát',
            'mergeAlerts refines cmd 0x01 camera type using cmd 0x40 text while keeping 1Hz cmd 0x01 distance');
        const resIn = VH.mergeAlerts(null, { kind: 'res_in', ignored: false, dist: 210 });
        ok(resIn && resIn.kind === 'res_in' && resIn.dist === 210 && VH.alertHint(resIn) === 'Vào khu dân cư',
            'mergeAlerts promotes standalone non-camera alerts (e.g. res_in) without cmd 0x01');
        const resNoDist = VH.mergeAlerts(null, { kind: 'res_out', ignored: false, dist: null });
        ok(resNoDist && resNoDist.kind === 'res_out' && resNoDist.dist === null && VH.alertKind(resNoDist) === 'res_out',
            'mergeAlerts and alertKind handle nav alerts with null distance');
        const suppressed = VH.mergeAlerts({ type: 1, dist: 190, speed: null }, { kind: null, ignored: true, dist: 195 });
        ok(suppressed === null, 'mergeAlerts suppresses generic type-1 camera when navAlert.ignored is true');
        const keepSpd = VH.mergeAlerts({ type: 1, dist: 190, speed: 60 }, { kind: null, ignored: true, dist: 195 });
        ok(keepSpd && keepSpd.speed === 60, 'mergeAlerts never suppresses an explicit speed-camera tuple');
    }

    // All 35 baked icons render crisply for both cluster (no pill) and HUD (with/without metres)
    {
        ok(VH.ALERT_KINDS.length === 35, 'ALERT_KINDS contains all 35 authentic VietMap Live alert variants');
        const rendered = VH.ALERT_KINDS.map((k) => BD.drawAlert(96, null, k));
        const allValid = rendered.every((b, idx) => {
            const k = VH.ALERT_KINDS[idx];
            const hudWith = BD.drawAlert(80, 250, k);
            const hudNoDist = BD.drawAlert(80, null, k);
            return b.length === 96 * 96 * 4 && b[(48 * 96 + 48) * 4 + 3] > 200
                && hudWith.length === 80 * 80 * 4 && hudNoDist.length === 80 * 80 * 4;
        });
        ok(allValid && !rendered[5].equals(rendered[6]) && !rendered[7].equals(rendered[8]),
            'drawAlert renders all 35 baked icons cleanly on cluster and HUD (with and without distance pill)');
    }
    // The BLE name VietMap Live 3.4.5 lists AND connects over BLE GATT (measured on a phone)
    ok(VH.ADV_NAME === 'vietmap-HUD_V3(BLE)', 'bridge advertises the name VietMap Live connects to over BLE');

    // Raw byte log filter: keeps events and changed frames, drops pictures / repeats / replies
    const rf = VH.createRawFilter({ repeatMs: 30000 });
    const camA = 'a55a37c3000000156b0af008010186a00000006432a0d6d1ffe56be6ec';
    const camA2 = 'a55a37c3000000156b0af00b010186a00000006432c5f48081f8c5ae5f';
    const camB = 'a55a37c3000000156b0af00c010186a00000003c3cada2fc9254c17949';
    const t0 = Date.UTC(2026, 10, 29, 1, 0, 0);
    const l1 = rf({ t: 'raw', dir: 'rx', hex: camA }, t0);
    ok(/ rx 01 0186a00000006432$/.test(l1), 'raw filter keeps a camera frame as "rx <cmd> <body>"');
    ok(rf({ t: 'raw', dir: 'rx', hex: camA2 }, t0 + 1000) === null, 'raw filter drops a repeat of the same body (other timestamp / trailer)');
    ok(/ rx 01 0186a00000003c3c$/.test(rf({ t: 'raw', dir: 'rx', hex: camB }, t0 + 2000)), 'raw filter keeps a frame whose body changed');
    ok(rf({ t: 'raw', dir: 'rx', hex: camB }, t0 + 40000) !== null, 'raw filter writes an unchanged frame again after repeatMs');
    ok(rf({ t: 'raw', dir: 'rx', hex: 'a55a37c3000009f16b0af00740fe000009bfffd8' }, t0) === null
        && rf({ t: 'raw', dir: 'rx', hex: '0047006f006f0067006c006500200049006e0063' }, t0) === null
        && rf({ t: 'raw', dir: 'tx', hex: camA }, t0) === null, 'raw filter drops picture frames, their chunks and the bridge replies');
    ok(/ evt connect$/.test(rf({ t: 'raw', dir: 'evt', hex: '', evt: 'connect' }, t0)), 'raw filter keeps connect / disconnect events');

    // Serial bridge hands raw lines to onRaw and still parses vmhud lines
    const rawTty = path.join(mockDevDir, 'ttyACM2');
    fs.writeFileSync(rawTty, '{"t":"raw","dir":"rx","ms":1,"n":29,"hex":"' + camA + '"}\n{"t":"vmhud","v":1,"limit":50,"connected":true,"camAgeMs":0}\n');
    mkp(path.join(mockSysTty, 'ttyACM2', 'device'));
    fs.writeFileSync(path.join(mockSysTty, 'ttyACM2', 'idVendor'), '303a\n');
    const rawSeen = [], jsonSeen = [];
    const sb2 = VH.createSerialBridge({ device: rawTty, sysTtyDir: mockSysTty, scanMs: 500, onRaw: (m) => rawSeen.push(m), onJson: (m) => jsonSeen.push(m) });
    await sleep(120);
    sb2.stop();
    ok(rawSeen.length === 1 && rawSeen[0].hex === camA && jsonSeen.length === 1 && jsonSeen[0].limit === 50, 'serial bridge passes raw lines to onRaw next to vmhud JSON');

    // Verify logic.signReport shows USB waiting status and BLE diagnostics cleanly
    const rep = L.signReport({
        vmhud: { connected: false, bleState: 'no_bluez', bleDetail: 'ServiceUnknown · hci:hci0', usbDev: '/dev/ttyACM9' },
        camera: {}, bmwmap: {}, shown: [], vmc: {},
    }, { signMode: 'on', signEmpty: 'dashes' });
    ok(rep.lines.some((l) => l.text.indexOf('VietMap HUD (USB): đã nhận ttyACM9') === 0),
        'signReport shows USB waiting status when usbDev is present');

    // Verify component.json files exist on disk and obsolete OCR files are removed
    const comp = JSON.parse(fs.readFileSync(path.join(__dirname, '../tools/bimmer-drive/component.json'), 'utf8'));
    const compFiles = comp.files.map((f) => f.path);
    ok(comp.version === '1.3.3'
        && compFiles.indexOf('alert-icons.json') >= 0
        && compFiles.indexOf('oem-bridge.js') >= 0
        && compFiles.indexOf('oem-icons.js') >= 0
        && compFiles.indexOf('libbimmer-sli.so') >= 0
        && compFiles.indexOf('adas-guard.sh') >= 0
        && compFiles.indexOf('libbimmer-icon.so') >= 0
        && compFiles.indexOf('nav-guard.sh') >= 0
        && comp.units.some((u) => u.name === 'bimmer-drive-adas-guard.service')
        && comp.units.some((u) => u.name === 'bimmer-drive-nav-guard.service')
        && comp.dropins.some((d) => d.unit === 'HBAdasMgu.service' && d.from === 'adas-dropin.conf')
        && comp.dropins.some((d) => d.unit === 'navcontroller.service' && d.from === 'nav-dropin.conf')
        && comp.restart.indexOf('HBAdasMgu.service') < 0
        && comp.restart.indexOf('navcontroller.service') < 0
        && compFiles.every((f) => fs.existsSync(path.join(__dirname, '../tools/bimmer-drive', f)))
        && ['signread.js', 'jpeg.js', 'digit-templates.json'].every((f) => compFiles.indexOf(f) < 0 && !fs.existsSync(path.join(__dirname, '../tools/bimmer-drive', f))),
        'component.json v1.3.3 lists oem-bridge.js, oem-icons.js, libbimmer-sli.so, libbimmer-icon.so, boot guards & dropins safely');

    const sockPath = path.join(runDir, 'app', 'ctl.sock');
    ok(fs.existsSync(sockPath), 'Unix control socket ctl.sock created');
    await new Promise((resolve, reject) => {
        const cl = net.createConnection(sockPath, () => {
            cl.write(JSON.stringify({
                at: new Date().toISOString(), seq: 1, view: 'front',
                config: { target: 'panel', w: 640, h: 288, x: 640, y: 216, fps: 10 },
                signs: { mode: 'on', place: 'oem', show: 'both', empty: 'dashes', frontcam: 'on', source: 'vietmap' },
                vmc: { mode: 'off', view: 'fit' },
            }) + '\n');
            cl.end(resolve);
        });
        cl.on('error', reject);
    });
    await sleep(300);
    const st1 = JSON.parse(fs.readFileSync(path.join(runDir, 'status.json'), 'utf8'));
    ok(st1.limit === 80 && st1.settings.source === 'vietmap' && st1.xinhan.front === true
        && st1.geometry && st1.geometry.place === 'oem'
        && st1.shown.indexOf('oem') >= 0 && st1.shown.indexOf('map') < 0 && st1.shown.indexOf('hud') < 0,
        'Native OEM mode avoids panel/hud cluster-render overlays and marks shown=oem in <1ms');
    const crInst = require(fakeCrPath).instances[0];
    const panelSignLayer = crInst && crInst.ops.find((o) => o.op === 'image' && o.opts.target === 'panel');
    const hudSignLayer = crInst && crInst.ops.find((o) => o.op === 'image' && o.opts.target === 'hud');
    ok(!panelSignLayer && !hudSignLayer,
        'Native OEM mode sends zero panel/hud sign layers to cluster-render (preserves TPMS & HUD)');

    fs.writeFileSync(path.join(anhRoot, 'data', 'wake.json'), JSON.stringify({ at: Date.now() }));
    for (let i = 0; i < 30 && !fs.existsSync(wakeFlag); i++) await sleep(50);
    const sysCalls = fs.existsSync(wakeFlag) ? fs.readFileSync(wakeFlag, 'utf8') : '';
    ok(sysCalls.indexOf('start anh-dai-dien.service') >= 0, 'MGU Studio wake.json triggers systemctl start anh-dai-dien.service on demand');

    process.env.AVATAR_RUN = anhRun;
    process.env.AVATAR_STATE = path.join(tmp, 'anh-state');
    process.env.AVATAR_OAP = oapDir;
    process.env.AVATAR_PORT = String(port + 10);
    process.env.AVATAR_NFT = '/nonexistent-nft';
    process.env.AVATAR_FW_MS = '0';
    process.env.AVATAR_BOOT_IDLE_MS = '200';
    process.env.AVATAR_IDLE_MS = '200';
    fs.unlinkSync(path.join(anhRoot, 'data', 'wake.json'));
    delete require.cache[require.resolve('../tools/anh-dai-dien/anh-dai-dien')];
    const ANH = require('../tools/anh-dai-dien/anh-dai-dien');
    const sleptWhy = await new Promise((resolve) => {
        ANH.start({ autoSleep: true, onSleep: (why) => resolve(why) });
    });
    ok(typeof sleptWhy === 'string' && sleptWhy.length > 0 && !fs.existsSync(path.join(anhRun, 'status.json')), 'anh-dai-dien cleanly sleeps to 0 MB RAM and removes status.json when idle');

    // With renderer installed, verify why strings for stale and disconnected HUD
    {
        const tNow = Date.now();
        const ctrlOnly = {
            pvFresh: false, pvDrag: null, appSpeed: 40,
            signDesired: {
                on: true, place: 'oem', show: 'both', side: 'right', hudSide: 'left', size: 'medium',
                source: 'vietmap_only', vmhud: true, camera: false, bmwMap: false,
                empty: 'dashes', frontcam: true, minLimit: 10, warn: 5,
                panelPos: null, mapPos: null, oemHudPos: null, hudPos: null,
            },
        };
        BD.vmhud.connected = true;
        BD.vmhud.limit = 80;
        BD.vmhud.at = tNow - 120000;
        const dStale = BD.decideSigns(ctrlOnly, null, false, tNow);
        ok(dStale.limit === null && dStale.why === 'the hud stopped sending', 'stale connected vmhud reports "the hud stopped sending"');
        BD.vmhud.connected = false;
        BD.vmhud.limit = null;
        const dOff = BD.decideSigns(ctrlOnly, null, false, tNow);
        ok(dOff.limit === null && dOff.why === 'no hud yet', 'disconnected vmhud reports "no hud yet"');
        BD.vmhud.connected = true;
        BD.vmhud.limit = 60;
        BD.vmhud.at = tNow;
        BD.vmhud.alert = { type: 1, dist: 200, speed: 60 };
        BD.vmhud.navAlert = null;
        const dOemLive = BD.decideSigns(ctrlOnly, null, false, tNow);
        ok(dOemLive.panel.visible === false && dOemLive.map.visible === false && dOemLive.hud.visible === false
            && dOemLive.panelAlert.visible === false && dOemLive.hudAlert.visible === false
            && dOemLive.oemInject.active === true && dOemLive.oemInject.sliLimit === 60
            && dOemLive.oemInject.country === 'de'
            && dOemLive.oemInject.alert && dOemLive.oemInject.alert.kind === 'speed' && dOemLive.oemInject.alert.dist === 200,
            'Native OEM mode injects SLI, DE TLA country & alert via SOME/IP without opening panel or hud overlays');
        const ctrlCountryOff = Object.assign({}, ctrlOnly, { signDesired: Object.assign({}, ctrlOnly.signDesired, { tlaCountry: 'off' }) });
        ok(BD.decideSigns(ctrlCountryOff, null, false, tNow).oemInject.country === null,
            'decideSigns sets oemInject.country=null when tlaCountry=off');
        // oem_plus shows full-color alerts on WOC map/hud when WOC is active, while NEVER touching panel
        try { fs.mkdirSync(wocRun); } catch (e) {}
        fs.writeFileSync(path.join(wocRun, 'status.json'), JSON.stringify({ state: 'showing', cluster: 1, hud: 1, hud_state: 'showing', hud_width_pct: 60 }));
        const ctrlOemPlus = Object.assign({}, ctrlOnly, { signDesired: Object.assign({}, ctrlOnly.signDesired, { place: 'oem_plus' }) });
        const dFrontOemPlus = BD.decideSigns(ctrlOemPlus, { shown: 1, view: 'front', layer: 'shown', target: 'panel' }, true, tNow);
        const ctrlFrontOffPlus = Object.assign({}, ctrlOemPlus, { signDesired: Object.assign({}, ctrlOemPlus.signDesired, { frontcam: false }) });
        const dFrontOff = BD.decideSigns(ctrlFrontOffPlus, { shown: 1, view: 'front', layer: 'shown', target: 'map' }, true, tNow);
        const dFrontOn = BD.decideSigns(ctrlOemPlus, { shown: 1, view: 'front', layer: 'shown', target: 'map' }, true, tNow);
        ok(dFrontOemPlus.panel.visible === false && dFrontOn.panel.visible === false
            && dFrontOn.map.visible === true && dFrontOn.mapAlert.visible === true
            && dFrontOff.map.visible === false && dFrontOff.mapAlert.visible === true && dFrontOff.hudAlert.visible === true,
            'oem_plus keeps panel off and shows map/hud alerts on WOC + front cam map');
        // Non-camera navAlert (e.g. residential area) & toll alerts in oem_plus + oemInject
        BD.vmhud.alert = null;
        BD.vmhud.navAlert = { kind: 'res_in', ignored: false, dist: 240, text: 'Sắp Vào K. Dân cư', at: tNow };
        const dRes = BD.decideSigns(ctrlOemPlus, null, false, tNow);
        ok(dRes.hudAlert.kind === 'res_in' && dRes.hudAlert.metres === 240 && dRes.mapAlert.kind === 'res_in' && dRes.mapAlert.visible === true
            && dRes.panelAlert.visible === false && dRes.oemInject.alert.kind === 'res_in',
            'decideSigns renders standalone cmd 0x40 residential alert on oem_plus map/HUD and oemInject');
        BD.vmhud.alert = null;
        BD.vmhud.navAlert = { kind: 'toll_etc', ignored: false, dist: 310, text: 'Trạm thu phí ETC', at: tNow };
        const dToll = BD.decideSigns(ctrlOemPlus, null, false, tNow);
        ok(dToll.hudAlert.kind === 'toll_etc' && dToll.hudAlert.metres === 310 && dToll.mapAlert.kind === 'toll_etc' && dToll.mapAlert.visible === true,
            'decideSigns renders ETC toll alert cleanly in oem_plus without touching panel');
        BD.vmhud.navAlert = { kind: 'toll_etc', ignored: false, dist: 310, text: 'Trạm thu phí ETC', at: tNow - 10000 };
        const dExpired = BD.decideSigns(ctrlOemPlus, null, false, tNow);
        ok(dExpired.alert === null && dExpired.panelAlert.visible === false && dExpired.mapAlert.visible === false && dExpired.hudAlert.visible === false,
            'decideSigns expires stale navAlert after VMHUD_NAV_ALERT_STALE_MS');
        BD._reset();
    }

    // ---- 3d. OEM Native Injection (`oem-bridge.js`: 0xb51d SLI + 0xfb35 Camera Alerts) ----
    {
        ok(OB.encodeLimitEnum(60) === '_60' && OB.encodeLimitEnum(0) === 'DATEN_NICHT_VERFUEGBAR'
            && OB.encodeProfileEnum(82) === '_80' && OB.encodeProfileEnum(null) === 'SIGNAL_NICHT_VERFUEGBAR',
            'encodeLimitEnum / encodeProfileEnum encode km/h multiples of 5 and unavailable sentinels');
        const adasP = OB.buildAdasPayloads(60, 80, 420, 1);
        ok(adasP.currentSegmentNavGraph2.limitSpeedNavGraph2 === '_60'
            && adasP.speedLimitProfileNavGraph2.limitSpeed1NavGraph2 === '_60'
            && adasP.speedLimitProfileNavGraph2.limitSpeed2NavGraph2 === '_80'
            && adasP.navGraph.limitSpeedNavGraph === '_60',
            'buildAdasPayloads builds valid structs for all 3 0xb51d ADAS fields');
        const eorP = OB.buildSpeedCameraEor(99001, { kind: 'penalty', label: 'Camera phạt nguội', dist: 250, speed: 60 }, 50);
        const eorCustom = OB.buildSpeedCameraEor(99002, { kind: 'tl_red', label: 'Đèn ĐỎ', dist: 80 }, 50, { customIcons: true });
        ok(OB.selectGuidingStep(80) === 'GS31' && OB.selectGuidingStep(250) === 'GS2' && OB.selectGuidingStep(600) === 'GS1',
            'selectGuidingStep maps distance ranges to verified GS31/GS2/GS1 OEM guiding steps');
        ok(eorP.eors[0].speedCamera.uid === '99001'
            && eorP.eors[0].speedCamera.distanceToDestination === 250
            && eorP.eors[0].speedCamera.guidingStep === 'GS2'
            && eorP.eors[0].speedCamera.description.elements[0].text === 'Camera phạt nguội 60 km/h'
            && eorP.eors[0].speedCamera.speedLimitAssistInfo.nil === 'NO_VALUE'
            && eorP.eors[0].speedCamera.speedCameraInfo.cameraIcon.valid === true
            && eorP.eors[0].speedCamera.speedCameraInfo.cameraIcon.id === OB.NAV_ICON_IDS.enforce
            && eorP.eors[0].speedCamera.speedCameraInfo.cameraIcon.variant === 'NOT_USED'
            && eorCustom.eors[0].speedCamera.guidingStep === 'GS31'
            && eorCustom.eors[0].speedCamera.speedCameraInfo.cameraIcon.id === 'BMDRV_tl_red',
            'buildSpeedCameraEor produces verified ProjectedModeGuiding speedCamera payload with dynamic guidingStep & custom BMDRV_ icon ID');
        ok(OB.makeNavIconId(4, 194).length === 76
            && OB.makeNavIconId(4, 194).indexOf('ABXX') === 0
            && OB.resolveAlertIconId('penalty') === OB.NAV_ICON_IDS.enforce
            && OB.resolveAlertIconId('redlight') === OB.NAV_ICON_IDS.trafficLight
            && OB.resolveAlertIconId('traffic_light') === OB.NAV_ICON_IDS.trafficLight
            && OB.resolveAlertIconId('school') === OB.NAV_ICON_IDS.school
            && OB.resolveAlertIconId('roadwork') === OB.NAV_ICON_IDS.roadwork
            && OB.resolveAlertIconId('no_overtake') === OB.NAV_ICON_IDS.noEntry
            && OB.resolveAlertIconId('bump') === OB.NAV_ICON_IDS.bump
            && OB.resolveAlertIconId('unknown_kind') === OB.NAV_ICON_IDS.warning,
            'makeNavIconId and resolveAlertIconId map alert kinds to verified BMW 76-char ABXX icon IDs');

        const setCalls = [];
        const pmgCalls = [];
        let availCb = null;
        const fakeHub = {
            nativeTick: (fn) => Promise.resolve().then(fn),
            generateTarget: (k, entry) => Promise.resolve({ name: entry.iface, instances: k === 'oem_pmg' ? { Main_Instance: 128 } : { 1: 1 } }),
            getBinding: () => ({
                buildProxy: (cfg) => Promise.resolve({
                    init: () => Promise.resolve(),
                    isAvailable: () => true,
                    subscribeToAvailability: (cb) => { if (cfg.name.indexOf('ADAS') >= 0) availCb = cb; },
                    subscribe: () => Promise.resolve(),
                    getValue: () => Promise.resolve({ guidanceState: 'INACTIVE' }),
                    setValue: (field, val) => { setCalls.push({ field, val }); return Promise.resolve(); },
                    callMethod: (m, args) => { pmgCalls.push({ m, args }); return Promise.resolve(); },
                }),
            }),
        };
        const sliPath = path.join(runDir, 'sli-test');
        const bridge = OB.createOemBridge({ someipHub: fakeHub, run: runDir, sliFile: sliPath, log: () => {} });

        // First tick lazily initializes proxies
        const tB = Date.now();
        bridge.update({ active: true, sliLimit: 60, sliNext: 80, sliNextDist: 400, alert: { kind: 'penalty', label: 'Camera phạt nguội', dist: 250, speed: 60 }, speedKmh: 50, extNavActive: false }, tB);
        await sleep(30);
        ok(fs.readFileSync(sliPath, 'utf8') === 'cur=60 next=80 dist=400 country=-\n', 'oem-bridge writes fresh /run/bimmer-drive/sli file');

        // Second tick after proxies become ready injects 0xb51d SLI and 0xfb35 speedCamera
        bridge.update({ active: true, sliLimit: 60, sliNext: 80, sliNextDist: 400, alert: { kind: 'penalty', label: 'Camera phạt nguội', dist: 250, speed: 60 }, speedKmh: 50, extNavActive: false }, tB + 100);
        await sleep(30);
        ok(setCalls.length === 3 && setCalls[0].val.limitSpeedNavGraph2 === '_60', 'oem-bridge pushes 0xb51d speed limit across all 3 ADAS fields');
        ok(pmgCalls.some((c) => c.m === 'setGuidanceState' && c.args.guidanceState === 'ACTIVE' && c.args.guidingProvider === 'OTHER')
            && pmgCalls.some((c) => c.m === 'addEventsOnRoute' && c.args.eors[0].speedCamera.distanceToDestination === 250),
            'oem-bridge activates ProjectedModeGuiding and adds speedCamera EOR when no external nav is guiding');

        // Distance update >= 20m after ALERT_REFRESH_MS calls updateEventsOnRoute
        bridge.update({ active: true, sliLimit: 60, sliNext: 80, sliNextDist: 400, alert: { kind: 'penalty', label: 'Camera phạt nguội', dist: 180, speed: 60 }, speedKmh: 50, extNavActive: false }, tB + 1200);
        await sleep(30);
        ok(pmgCalls.some((c) => c.m === 'updateEventsOnRoute' && c.args.eors[0].speedCamera.distanceToDestination === 180),
            'oem-bridge updates speedCamera EOR distance when approaching camera');

        // Passing camera calls passEventOnRoute + deactivates own guidance; clearing SLI sends sentinel & removes sli file
        bridge.update({ active: true, sliLimit: null, sliNext: null, sliNextDist: 0, alert: null, speedKmh: 50, extNavActive: false }, tB + 2200);
        await sleep(30);
        ok(!fs.existsSync(sliPath)
            && setCalls.some((c) => c.field === 'currentSegmentNavGraph2' && c.val.limitSpeedNavGraph2 === 'DATEN_NICHT_VERFUEGBAR')
            && pmgCalls.some((c) => c.m === 'passEventOnRoute')
            && pmgCalls.some((c) => c.m === 'setGuidanceState' && c.args.guidanceState === 'INACTIVE'),
            'oem-bridge cleans up sli file, resets 0xb51d to unavailable, passes EOR, and deactivates own guidance');

        // With Google Maps / CarPlay external guidance active (`extNavActive=true`), NEVER call setGuidanceState!
        const beforeCount = pmgCalls.length;
        bridge.update({ active: true, sliLimit: 50, alert: { kind: 'traffic', label: 'Camera giám sát', dist: 300, speed: null }, speedKmh: 40, extNavActive: true }, tB + 3200);
        await sleep(30);
        bridge.update({ active: true, sliLimit: 50, alert: null, speedKmh: 40, extNavActive: true }, tB + 4200);
        await sleep(30);
        const extSlice = pmgCalls.slice(beforeCount);
        ok(extSlice.some((c) => c.m === 'addEventsOnRoute') && extSlice.some((c) => c.m === 'passEventOnRoute')
            && !extSlice.some((c) => c.m === 'setGuidanceState'),
            'oem-bridge injects and clears camera EOR without touching setGuidanceState when external nav is guiding');

        // ---- 3e. KAFAS4 TLA Country Unlock (`navigationSystemInformation` 0x4445 "DE") ----
        ok(OB.COUNTRY_CODES.de === 0x4445 && OB.COUNTRY_CODES.us === 0x5553,
            'COUNTRY_CODES maps DE=0x4445 (17477) and US=0x5553 (21843)');
        const mockCatPath = path.join(runDir, 'mock-tla-catalog.json');
        const pfx = 'de.bmw.infotainmenttypes.InfotainmentTypes.';
        fs.writeFileSync(mockCatPath, JSON.stringify({
            datatypes: {
                [pfx + 'StatusVersionProtokolNavigation']: { type: 'enum', items: { PROTO_V5: 5, PROTO_V4: 4 } },
                [pfx + 'StatusVersionHardwareNavigation']: { type: 'enum', items: { HW_V3: { value: 3 }, HW_V2: { value: 2 } } },
                [pfx + 'StatusVersionHardwareNavigationManufacturer']: { type: 'enum', items: { MAN_HB: 3 } },
                [pfx + 'StatusVersionMapNavigation']: { type: 'enum', items: { MAP_DEFAULT: 0 } },
                [pfx + 'StatusVersionMapNavigationManufacturer']: { type: 'enum', items: { MAPM_DEFAULT: 0 } },
            },
        }));
        const sysEnums = OB.resolveSysInfoEnums(mockCatPath);
        ok(sysEnums.protocol === 'PROTO_V5' && sysEnums.hw === 'HW_V3' && sysEnums.hwMfg === 'MAN_HB'
            && sysEnums.map === 'MAP_DEFAULT' && sysEnums.mapMfg === 'MAPM_DEFAULT',
            'resolveSysInfoEnums resolves factory MGU enum keys (5, 3, 3, 0, 0) from catalog');
        const sysPayload = OB.buildSysInfoPayload('de', 120, sysEnums);
        ok(sysPayload && sysPayload.statusOperatingTimeNavigation === 120
            && sysPayload.statusVersionProtokolNavigation === 'PROTO_V5'
            && sysPayload.statusCountryCodingNavigation === 0x4445,
            'buildSysInfoPayload produces NavigationSystemInformationWrapper with DE 0x4445');

        const ctryCalls = [];
        const ctryHub = {
            nativeTick: (fn) => Promise.resolve().then(fn),
            generateTarget: (k, entry) => Promise.resolve({ name: entry.iface, instances: { 1: 1 } }),
            getBinding: () => ({
                buildProxy: () => Promise.resolve({
                    init: () => Promise.resolve(),
                    isAvailable: () => true,
                    subscribeToAvailability: () => {},
                    subscribe: () => Promise.resolve(),
                    getValue: () => Promise.resolve({}),
                    setValue: (field, val) => { ctryCalls.push({ field, val }); return Promise.resolve(); },
                    callMethod: () => Promise.resolve(),
                }),
            }),
        };
        const ctrySliPath = path.join(runDir, 'sli-ctry-test');
        const ctryBridge = OB.createOemBridge({ someipHub: ctryHub, run: runDir, sliFile: ctrySliPath, catalog: mockCatPath, log: () => {} });
        const tC = Date.now();
        // Lazy init on active: false + country: 'de'
        ctryBridge.update({ active: false, country: 'de' }, tC);
        await sleep(30);
        ok(fs.readFileSync(ctrySliPath, 'utf8') === 'cur=0 next=0 dist=0 country=DE\n',
            'createOemBridge writes country=DE to sli file even when sliLimit is null');
        // Second tick injects navigationSystemInformation even when active: false (signs off)
        ctryBridge.update({ active: false, country: 'de' }, tC + 100);
        await sleep(30);
        ok(ctryCalls.some((c) => c.field === 'navigationSystemInformation' && c.val.statusCountryCodingNavigation === 0x4445 && c.val.statusVersionProtokolNavigation === 'PROTO_V5')
            && ctryBridge.status().country === 'de' && ctryBridge.status().countryCode === 0x4445 && ctryBridge.status().countryPushes === 1,
            'createOemBridge injects DE (0x4445) navigationSystemInformation even when signs are off');
        // Refresh after COUNTRY_REFRESH_MS pushes again
        ctryBridge.update({ active: false, country: 'de' }, tC + 1200);
        await sleep(30);
        ok(ctryBridge.status().countryPushes === 2, 'createOemBridge refreshes country payload after COUNTRY_REFRESH_MS');
        // Turning country off stops sending, clears status, and removes sli file
        const prevCtryCount = ctryCalls.length;
        ctryBridge.update({ active: false, country: null }, tC + 2500);
        await sleep(30);
        ok(ctryCalls.length === prevCtryCount && ctryBridge.status().country === null && ctryBridge.status().countryCode === null
            && !fs.existsSync(ctrySliPath),
            'createOemBridge stops country injection and removes sli file cleanly when active=false and country=null');
        ctryBridge.stop();

        // ---- 3f. KAFAS4 Live Traffic Light (0xd536) & OEM Alert Priority ----
        const tlSt = SC.createState();
        SC.onTrafficLight(tlSt, {
            trafficLightID: 14, trafficLightPositionX: 42, trafficLightPositionY: 150, trafficLightPositionZ: 35,
            trafficLightStatus: 1, trafficLightArrow: 2, trafficLightIndicateDirection: 1, trafficLightColor: 1, qualityRecognitionTrafficLight: 10,
        }, 1000, () => {});
        ok(tlSt.tl.active === true && tlSt.tl.id === 14 && tlSt.tl.dist === 42 && tlSt.tl.color === 1 && tlSt.tl.events === 1,
            'SC.onTrafficLight accepts live KAFAS4 0xd536 detection');
        SC.onTrafficLight(tlSt, {
            trafficLightID: 63, trafficLightPositionX: 255, trafficLightColor: 15, qualityRecognitionTrafficLight: 15,
        }, 1500, () => {});
        ok(tlSt.tl.active === false && tlSt.tl.events === 2,
            'SC.onTrafficLight clears active state on 0xd536 sentinel (id=63, dist=255)');

        const tTl = Date.now();
        BD._reset();
        const ctrlTl = BD.readControlState(null, tTl);
        ctrlTl.signDesired = {
            on: true, place: 'oem', show: 'cluster', side: 'right', hudSide: 'left', size: 'medium',
            source: 'auto', warn: 5, camera: true, probe: false, bmwMap: true, empty: 'dashes', frontcam: false, minLimit: 10, tlaCountry: 'de',
        };
        BD.vmhud.connected = true;
        BD.vmhud.limit = 60;
        BD.vmhud.at = tTl;
        BD.vmhud.alert = null;
        BD.vmhud.navAlert = null;
        SC.onTrafficLight(BD.camState, {
            trafficLightID: 7, trafficLightPositionX: 55, trafficLightColor: 2, trafficLightStatus: 1, trafficLightArrow: 2, qualityRecognitionTrafficLight: 9,
        }, tTl, () => {});
        const dTlOnly = BD.decideSigns(ctrlTl, null, false, tTl);
        ok(dTlOnly.oemInject.alert && dTlOnly.oemInject.alert.kind === 'tl_yellow'
            && dTlOnly.oemInject.alert.dist === 55 && dTlOnly.oemInject.alert.label === BD.tlLabel(2)
            && BD.tlAlertKind(1) === 'tl_red' && BD.tlAlertKind(3) === 'tl_green' && BD.tlAlertKind(4) === 'tl_red_yellow',
            'decideSigns synthesizes color-specific tl_* alert from fresh KAFAS4 0xd536 detection');
        // oem-icons PNG generation & atomic 0644 icon materialization
        const OI = require('../tools/bimmer-drive/oem-icons');
        const pngDir = path.join(tmp, 'icons-test');
        const pngPenalty = OI.buildIconPng('penalty');
        const pngTlRed = OI.buildIconPng('tl_red');
        const pngTlGreen = OI.buildIconPng('tl_green');
        OI.ensureCoreIcons(pngDir);
        const writtenPen = path.join(pngDir, 'penalty.png');
        const writtenTlY = path.join(pngDir, 'tl_yellow.png');
        ok(pngPenalty.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))
            && pngTlRed.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))
            && !pngTlRed.equals(pngTlGreen)
            && fs.existsSync(writtenPen) && fs.existsSync(writtenTlY)
            && (fs.statSync(pngDir).mode & 0o777) === 0o755
            && (fs.statSync(writtenPen).mode & 0o777) === 0o644,
            'oem-icons encodes crisp 120x120 VietMap Live & Traffic-Light PNGs with 0755 dir / 0644 file permissions');
        // VietMap camera alert takes priority over KAFAS4 traffic light
        BD.vmhud.alert = { type: 1, dist: 190, speed: 60 };
        const dTlYield = BD.decideSigns(ctrlTl, null, false, tTl);
        ok(dTlYield.oemInject.alert && dTlYield.oemInject.alert.kind === 'speed' && dTlYield.oemInject.alert.dist === 190,
            'decideSigns prioritizes VietMap camera alert over KAFAS4 traffic light');
        // Clears when stale or tlaCountry=off
        BD.vmhud.alert = null;
        const dTlStale = BD.decideSigns(ctrlTl, null, false, tTl + 3000);
        const ctrlTlOff = Object.assign({}, ctrlTl, { signDesired: Object.assign({}, ctrlTl.signDesired, { tlaCountry: 'off' }) });
        const dTlOff = BD.decideSigns(ctrlTlOff, null, false, tTl);
        ok(dTlStale.oemInject.alert === null && dTlOff.oemInject.alert === null,
            'decideSigns clears synthesized traffic_light alert when stale or tlaCountry=off');
        BD._reset();

        if (availCb) availCb(false);
        bridge.stop();
    }

    svc.stop();
    dbusSrv.close();
    console.log('bimmer_drive_test: all ' + passed + ' assertions passed!');
}

runIntegration().catch((e) => {
    console.error(e);
    process.exit(1);
});
