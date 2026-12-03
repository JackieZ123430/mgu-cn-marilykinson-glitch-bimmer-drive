'use strict';
/**
 * oem-bridge.js - Native BMW MGU OEM Speed Limit (0xb51d) & Camera Alert (0xfb35) Injector.
 *
 * Feeds BMW's factory cluster (`DKOMBI4`) and HUD directly over SOME/IP without a fullscreen
 * `panel` (`0x203`) overlay layer, preserving right-dial TPMS and keeping HUD unlocked:
 *   1. `de.bmw.infotainment.navigation.ADAS` (`0xb51d`) -> SignalGateway -> KAFAS4 -> DKOMBI4 + HUD
 *      (fields: `currentSegmentNavGraph2`, `speedLimitProfileNavGraph2`, `navGraph`).
 *   2. `de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding` (`0xfb35`) ->
 *      injects `speedCamera` Events-on-Route for VietMap camera & red-light alerts while respecting
 *      any active BMW / CarPlay / Android Auto guidance session.
 *
 * Node 8.16 (ES2017) compatible, zero external dependencies.
 */
const fs = require('fs');
const path = require('path');
const oemIcons = require('./oem-icons');

const SLI_REFRESH_MS = 1000;
const SLI_FILE_REFRESH_MS = 1500;
const ALERT_REFRESH_MS = 800;
const COUNTRY_REFRESH_MS = 1000;
const INIT_RETRY_MS = 30000;

const COUNTRY_CODES = {
    de: 0x4445,
    us: 0x5553,
};

function hexLE32(n) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE((Number(n) || 0) >>> 0, 0);
    return b.toString('hex');
}

function makeNavIconId(group, index) {
    return 'ABXX000000000000000018000000' + hexLE32(index) + hexLE32(group) + '00000000000000000000000000000000';
}

const NAV_ICON_IDS = {
    enforce: makeNavIconId(4, 194),
    trafficLight: makeNavIconId(4, 181),
    school: makeNavIconId(4, 190),
    roadwork: makeNavIconId(4, 171),
    noEntry: makeNavIconId(4, 168),
    bump: makeNavIconId(4, 160),
    warning: makeNavIconId(4, 191),
};

const ALERT_KIND_ICON = {
    penalty: NAV_ICON_IDS.enforce,
    camera: NAV_ICON_IDS.enforce,
    speed_cam: NAV_ICON_IDS.enforce,
    mobile_cam: NAV_ICON_IDS.enforce,
    avg_speed: NAV_ICON_IDS.enforce,
    speed: NAV_ICON_IDS.enforce,
    traffic: NAV_ICON_IDS.enforce,
    checkpoint: NAV_ICON_IDS.enforce,
    ai: NAV_ICON_IDS.enforce,
    redlight: NAV_ICON_IDS.trafficLight,
    traffic_light: NAV_ICON_IDS.trafficLight,
    tl_red: NAV_ICON_IDS.trafficLight,
    tl_yellow: NAV_ICON_IDS.trafficLight,
    tl_green: NAV_ICON_IDS.trafficLight,
    tl_red_yellow: NAV_ICON_IDS.trafficLight,
    residential: NAV_ICON_IDS.school,
    residential_out: NAV_ICON_IDS.school,
    school: NAV_ICON_IDS.school,
    res_in: NAV_ICON_IDS.school,
    res_out: NAV_ICON_IDS.school,
    roadwork: NAV_ICON_IDS.roadwork,
    toll: NAV_ICON_IDS.roadwork,
    toll_etc: NAV_ICON_IDS.roadwork,
    no_overtake: NAV_ICON_IDS.noEntry,
    no_overtake_out: NAV_ICON_IDS.noEntry,
    restricted: NAV_ICON_IDS.noEntry,
    no_turn: NAV_ICON_IDS.noEntry,
    no_pass_in: NAV_ICON_IDS.noEntry,
    no_pass_out: NAV_ICON_IDS.noEntry,
    no_park_stop: NAV_ICON_IDS.noEntry,
    no_park_odd: NAV_ICON_IDS.noEntry,
    no_park_even: NAV_ICON_IDS.noEntry,
    no_park: NAV_ICON_IDS.noEntry,
    no_entry: NAV_ICON_IDS.noEntry,
    no_entry_no_left: NAV_ICON_IDS.noEntry,
    no_entry_no_right: NAV_ICON_IDS.noEntry,
    no_left: NAV_ICON_IDS.noEntry,
    no_left_no_right: NAV_ICON_IDS.noEntry,
    no_left_uturn: NAV_ICON_IDS.noEntry,
    no_right: NAV_ICON_IDS.noEntry,
    no_right_uturn: NAV_ICON_IDS.noEntry,
    no_uturn_left: NAV_ICON_IDS.noEntry,
    no_uturn_right: NAV_ICON_IDS.noEntry,
    bump: NAV_ICON_IDS.bump,
    railway: NAV_ICON_IDS.bump,
    crossing: NAV_ICON_IDS.bump,
};

function resolveAlertIconId(kind) {
    const k = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
    return (k && ALERT_KIND_ICON[k]) || NAV_ICON_IDS.warning;
}

function enumKeyByValue(db, typeName, numVal) {
    const types = (db && db.datatypes) || {};
    const dt = types[typeName];
    const items = dt && dt.items;
    if (!items || typeof items !== 'object') return numVal;
    const keys = Object.keys(items);
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const raw = items[k];
        const v = (raw && typeof raw === 'object') ? raw.value : raw;
        if (Number(v) === numVal) return k;
    }
    return keys.length ? keys[0] : numVal;
}

function resolveSysInfoEnums(catalogPath) {
    const defaults = { protocol: 5, hw: 3, hwMfg: 3, map: 0, mapMfg: 0 };
    if (!catalogPath) return defaults;
    try {
        const db = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
        const pfx = 'de.bmw.infotainmenttypes.InfotainmentTypes.';
        return {
            protocol: enumKeyByValue(db, pfx + 'StatusVersionProtokolNavigation', 5),
            hw: enumKeyByValue(db, pfx + 'StatusVersionHardwareNavigation', 3),
            hwMfg: enumKeyByValue(db, pfx + 'StatusVersionHardwareNavigationManufacturer', 3),
            map: enumKeyByValue(db, pfx + 'StatusVersionMapNavigation', 0),
            mapMfg: enumKeyByValue(db, pfx + 'StatusVersionMapNavigationManufacturer', 0),
        };
    } catch (e) {
        return defaults;
    }
}

function buildSysInfoPayload(countryKey, uptimeSec, enums) {
    let code = null;
    if (typeof countryKey === 'string') {
        const k = countryKey.trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(COUNTRY_CODES, k)) code = COUNTRY_CODES[k];
    } else if (Number.isInteger(countryKey) && countryKey > 0 && countryKey <= 0xFFFF) {
        code = countryKey;
    }
    if (!code) return null;
    const e = enums || { protocol: 5, hw: 3, hwMfg: 3, map: 0, mapMfg: 0 };
    return {
        statusOperatingTimeNavigation: Math.max(1, Math.round(Number(uptimeSec) || 1)),
        statusVersionProtokolNavigation: e.protocol,
        statusVersionHardwareNavigation: e.hw,
        statusVersionHardwareNavigationManufacturer: e.hwMfg,
        statusVersionMapNavigation: e.map,
        statusVersionMapNavigationManufacturer: e.mapMfg,
        statusCountryCodingNavigation: code,
    };
}

function roundLimit5(kmh) {
    const n = Number(kmh);
    if (!Number.isFinite(n) || n < 5) return 0;
    return Math.max(10, Math.min(140, Math.round(n / 5) * 5));
}

function encodeLimitEnum(kmh) {
    const v = roundLimit5(kmh);
    return v ? '_' + v : 'DATEN_NICHT_VERFUEGBAR';
}

function encodeProfileEnum(kmh) {
    const v = roundLimit5(kmh);
    return v ? '_' + v : 'SIGNAL_NICHT_VERFUEGBAR';
}

function buildAdasPayloads(limitKmh, nextKmh, nextDistM, seq) {
    const s = Math.max(0, Math.round(Number(seq) || 0));
    const idx = (s % 250) + 1;
    const cnt = (s % 14) + 1;
    const hasCur = roundLimit5(limitKmh) > 0;
    const hasNext = roundLimit5(nextKmh) > 0;
    const len1 = hasCur ? Math.max(50, Math.min(65000, Math.round(Number(nextDistM) || 500))) : 0;

    return {
        currentSegmentNavGraph2: {
            indexPresentSegmentNavGraph2: idx,
            directionChangeAngleSegmentNavGraph2: 0,
            radiusPresentSegmentNavGraph2: 0,
            quantityLanesNavGraph2: '_2_SPUREN',
            typeStreetNavGraph2: 'BUNDESSTRASSE',
            lengthSegmentNavGraph2: 100,
            propertyMapNavGraph2: 0,
            limitSpeedNavGraph2: encodeLimitEnum(limitKmh),
        },
        speedLimitProfileNavGraph2: {
            limitSpeed1NavGraph2: encodeProfileEnum(limitKmh),
            limitSpeed1LengthNavGraph2: len1,
            limitSpeed2NavGraph2: hasNext ? encodeProfileEnum(nextKmh) : 'SIGNAL_NICHT_VERFUEGBAR',
            limitSpeed2LengthNavGraph2: hasNext ? 500 : 0,
            limitSpeed3NavGraph2: 'SIGNAL_NICHT_VERFUEGBAR',
            limitSpeed3LengthNavGraph2: 0,
            counterNavGraph2SpeedLimitProfile: cnt,
        },
        navGraph: {
            indexSegmentNavGraph: idx,
            indexFatherSegmentNavGraph: idx > 1 ? idx - 1 : 0,
            gradientNavGraph: 0,
            limitSpeedNavGraph: encodeLimitEnum(limitKmh),
            radiusSegmentNavGraph: 0,
            lengthSegmentNavGraph: 100,
            quantityLanesNavGraph: '_2_SPUREN',
            typeStreetNavGraph: 'BUNDESSTRASSE',
            auxiliaryInformationSegmentNavGraph: 0,
        },
    };
}

function selectGuidingStep(distM) {
    const d = Number(distM) || 0;
    if (d <= 150) return 'GS31';
    if (d <= 400) return 'GS2';
    return 'GS1';
}

function buildSpeedCameraEor(uid, alert, speedKmh, opts) {
    const distM = Math.max(10, Math.min(30000, Math.round(Number(alert && alert.dist) || 300)));
    const baseText = (alert && alert.label) ? String(alert.label) : 'Camera phía trước';
    const text = baseText + (alert && alert.speed ? ' ' + alert.speed + ' km/h' : '');
    const mps = Math.max(5, Number.isFinite(Number(speedKmh)) && Number(speedKmh) > 0 ? Number(speedKmh) / 3.6 : 50 / 3.6);
    const idStr = String(uid);
    const useCustom = !!(opts && opts.customIcons);
    const iconId = useCustom
        ? ('BMDRV_' + oemIcons.canonicalIconName(alert && alert.kind))
        : resolveAlertIconId(alert && alert.kind);

    return {
        eors: [{
            speedCamera: {
                uid: idStr,
                distanceToDestination: distM,
                unreliable: false,
                sourceId: { simpleId: { id: idStr } },
                formattedDistance: { distance: String(distM), unit: 'METER', rawDistance: distM },
                description: { elements: [{ text: text }] },
                travelTime: Math.max(1, Math.round(distM / mps)),
                travelTimeDelay: 0,
                trafficSegmentsInfo: { overview: [], segments: [] },
                guidingStep: selectGuidingStep(distM),
                speedLimitAssistInfo: { nil: 'NO_VALUE' },
                combinedManeuverType: 'SINGLE',
                maneuverRestriction: 'NONE',
                speedCameraInfo: {
                    cameraIcon: { valid: true, id: iconId, url: '', cache: false, variant: 'NOT_USED' },
                    endCameraIcon: { valid: false, id: '', url: '', cache: false, variant: 'NOT_USED' },
                },
            },
        }],
    };
}

function writeAtomic(filePath, text) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o755 });
    const tmp = filePath + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, text, { mode: 0o644 });
    fs.renameSync(tmp, filePath);
}

function removeFile(filePath) {
    try { fs.unlinkSync(filePath); } catch (e) {}
}

function isGuidanceActiveValue(v) {
    if (!v) return false;
    if (typeof v === 'string') return /^ACTIVE$/i.test(v);
    if (typeof v === 'object') {
        return isGuidanceActiveValue(v.guidanceState) || isGuidanceActiveValue(v.state) || isGuidanceActiveValue(v.value);
    }
    return false;
}

function createOemBridge(opts) {
    const o = opts || {};
    const hub = o.someipHub;
    const log = o.log || (() => {});
    const sliFile = o.sliFile || path.join(o.run || '/run/bimmer-drive', 'sli');
    const navEnvFile = o.navEnvFile || '/run/bimmer-drive-nav.env';
    const iconsDir = o.iconsDir || path.join(o.run || '/run/bimmer-drive', 'icons');
    let lastCustomCheck = -5000;
    let cachedCustomIcons = false;
    function isCustomIconsActive(now) {
        if (o.customIcons !== undefined) return !!o.customIcons;
        const t = now || Date.now();
        if (t - lastCustomCheck >= 3000) {
            lastCustomCheck = t;
            try { cachedCustomIcons = fs.existsSync(navEnvFile); } catch (e) { cachedCustomIcons = false; }
        }
        return cachedCustomIcons;
    }

    const st = {
        active: false,
        adasReady: false,
        adasUp: false,
        adasError: null,
        sliLimit: null,
        sliNext: null,
        sliPushes: 0,
        pmgReady: false,
        pmgUp: false,
        pmgError: null,
        alertKind: null,
        alertDist: null,
        alertPushes: 0,
        extGuiding: false,
        customIcons: isCustomIconsActive(Date.now()),
        country: null,
        countryCode: null,
        countryPushes: 0,
        countryError: null,
    };

    const catalogPath = o.catalog || '/etc/oap/someip/someip-interfaces.json';
    let sysEnums = null;
    function getSysEnums() {
        if (!sysEnums) sysEnums = resolveSysInfoEnums(catalogPath);
        return sysEnums;
    }

    let initStarted = false;
    let initInFlight = false;
    let initRetryAfter = 0;
    let stopped = false;

    let adasPx = null;
    let pmgPx = null;
    let guidPx = null;

    let seq = 0;
    let sliBusy = false;
    let sliSentLimit = null;
    let sliSentNext = null;
    let lastSliAt = 0;
    let sliFileKey = '';
    let lastSliFileAt = 0;

    let countryBusy = false;
    let countrySent = null;
    let lastCountryAt = 0;

    let pmgBusy = false;
    let uidSeq = 0;
    let activeUid = null;
    let activeAlertSig = '';
    let activeAlertDist = 0;
    let lastAlertAt = 0;
    let ownGuidanceActive = false;

    function buildProxy(key, customEntry, pickInst) {
        return hub.generateTarget(key, customEntry).then((cfg) => {
            const binding = hub.getBinding();
            const insts = Object.keys((cfg && cfg.instances) || { 1: 1 });
            const inst = pickInst ? pickInst(insts) : (insts[0] || '1');
            return hub.nativeTick(() => binding.buildProxy(cfg, String(inst)).then((p) => p.init().then(() => p)));
        });
    }

    function initProxies(now) {
        if (stopped || !hub || initInFlight || (initStarted && now < initRetryAfter)) return;
        initInFlight = true;
        initStarted = true;
        initRetryAfter = now + INIT_RETRY_MS;

        const jobs = [];

        if (!adasPx) {
            jobs.push(buildProxy('oem_adas', {
                iface: 'de.bmw.infotainment.navigation.ADAS',
                instances: '*',
                attributes: {
                    currentSegmentNavGraph2: 'w',
                    speedLimitProfileNavGraph2: 'w',
                    navGraph: 'w',
                    navigationSystemInformation: 'w',
                },
            }, (insts) => (insts.indexOf('1') >= 0 ? '1' : insts[0])).then((p) => {
                adasPx = p;
                st.adasReady = true;
                st.adasError = null;
                try { st.adasUp = !!p.isAvailable(); } catch (e) { st.adasUp = false; }
                try {
                    p.subscribeToAvailability((a) => {
                        if (st.adasUp !== !!a) log('oem: ADAS 0xb51d ' + (a ? 'available' : 'not available'));
                        st.adasUp = !!a;
                    });
                } catch (e) {}
                log('oem: ADAS 0xb51d proxy ready (up=' + st.adasUp + ')');
            }).catch((e) => {
                st.adasError = String((e && e.message) || e).slice(0, 140);
                log('oem: ADAS 0xb51d init: ' + st.adasError);
            }));
        }

        if (!pmgPx) {
            jobs.push(buildProxy('oem_pmg', {
                iface: 'de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding',
                instances: '*',
                methods: ['setGuidanceState', 'addEventsOnRoute', 'updateEventsOnRoute', 'passEventOnRoute'],
            }, (insts) => (insts.indexOf('Main_Instance') >= 0 ? 'Main_Instance' : insts[0])).then((p) => {
                pmgPx = p;
                st.pmgReady = true;
                st.pmgError = null;
                try { st.pmgUp = !!p.isAvailable(); } catch (e) { st.pmgUp = false; }
                try {
                    p.subscribeToAvailability((a) => {
                        if (st.pmgUp !== !!a) log('oem: ProjectedModeGuiding 0xfb35 ' + (a ? 'available' : 'not available'));
                        st.pmgUp = !!a;
                    });
                } catch (e) {}
                log('oem: ProjectedModeGuiding 0xfb35 proxy ready (up=' + st.pmgUp + ')');
                if (isCustomIconsActive(Date.now())) {
                    st.customIcons = true;
                    try { oemIcons.ensureCoreIcons(iconsDir); } catch (e) {}
                }
            }).catch((e) => {
                st.pmgError = String((e && e.message) || e).slice(0, 140);
                log('oem: ProjectedModeGuiding 0xfb35 init: ' + st.pmgError);
            }));
        }

        if (!guidPx) {
            jobs.push(buildProxy('oem_guid', {
                iface: 'de.bmw.infotainment.navigation.Guidance',
                instances: '*',
                attributes: { guidanceState: 'rs' },
            }).then((p) => {
                guidPx = p;
                const onVal = (v) => {
                    if (!ownGuidanceActive) st.extGuiding = isGuidanceActiveValue(v);
                };
                try { hub.nativeTick(() => p.subscribe({ name: 'guidanceState', onReceive: onVal })).catch(() => {}); } catch (e) {}
                try { hub.nativeTick(() => p.getValue('guidanceState', 2000)).then(onVal, () => {}); } catch (e) {}
            }).catch(() => { /* optional external-guidance observer */ }));
        }

        Promise.all(jobs).then(() => { initInFlight = false; }, () => { initInFlight = false; });
    }

    function pushAdas(limitKmh, nextKmh, nextDistM, now) {
        if (!adasPx || !st.adasUp || sliBusy) return;
        sliBusy = true;
        const payload = buildAdasPayloads(limitKmh, nextKmh, nextDistM, ++seq);
        const normLimit = roundLimit5(limitKmh) || null;
        const normNext = roundLimit5(nextKmh) || null;
        hub.nativeTick(() => Promise.all([
            adasPx.setValue('currentSegmentNavGraph2', payload.currentSegmentNavGraph2),
            adasPx.setValue('speedLimitProfileNavGraph2', payload.speedLimitProfileNavGraph2),
            adasPx.setValue('navGraph', payload.navGraph),
        ])).then(() => {
            sliBusy = false;
            sliSentLimit = normLimit;
            sliSentNext = normNext;
            lastSliAt = now;
            st.sliLimit = normLimit;
            st.sliNext = normNext;
            st.sliPushes++;
            st.adasError = null;
        }, (e) => {
            sliBusy = false;
            lastSliAt = now;
            st.adasError = String((e && e.message) || e).slice(0, 140);
        });
    }

    function prepareCustomIcon(kind, now) {
        const custom = isCustomIconsActive(now);
        st.customIcons = custom;
        if (!custom) return false;
        try {
            oemIcons.ensureIconFile(iconsDir, kind);
            return true;
        } catch (e) {
            return false;
        }
    }

    function sendAddAlert(uid, alert, speedKmh, extBusy, sig, distM, now) {
        pmgBusy = true;
        const useCustom = prepareCustomIcon(alert && alert.kind, now);
        const eor = buildSpeedCameraEor(uid, alert, speedKmh, { customIcons: useCustom });
        const step = () => {
            if (!extBusy && !ownGuidanceActive) {
                return hub.nativeTick(() => pmgPx.callMethod('setGuidanceState', {
                    guidanceState: 'ACTIVE',
                    guidingProvider: 'OTHER',
                })).then(() => {
                    ownGuidanceActive = true;
                });
            }
            return Promise.resolve();
        };
        step()
            .then(() => hub.nativeTick(() => pmgPx.callMethod('addEventsOnRoute', eor)))
            .then(() => {
                pmgBusy = false;
                activeUid = uid;
                activeAlertSig = sig;
                activeAlertDist = distM;
                lastAlertAt = now;
                st.alertKind = alert.kind || 'camera';
                st.alertDist = distM;
                st.alertPushes++;
                st.pmgError = null;
            }, (e) => {
                pmgBusy = false;
                lastAlertAt = now;
                st.pmgError = String((e && e.message) || e).slice(0, 140);
            });
    }

    function sendUpdateAlert(uid, alert, speedKmh, extBusy, sig, distM, now) {
        pmgBusy = true;
        const useCustom = prepareCustomIcon(alert && alert.kind, now);
        const eor = buildSpeedCameraEor(uid, alert, speedKmh, { customIcons: useCustom });
        hub.nativeTick(() => pmgPx.callMethod('updateEventsOnRoute', eor)).then(() => {
            pmgBusy = false;
            activeAlertDist = distM;
            lastAlertAt = now;
            st.alertDist = distM;
            st.alertPushes++;
            st.pmgError = null;
        }, () => {
            /* Fall back to pass + add if updateEventsOnRoute is rejected for this event */
            hub.nativeTick(() => pmgPx.callMethod('passEventOnRoute', { eorId: uid }))
                .catch(() => {})
                .then(() => {
                    pmgBusy = false;
                    activeUid = null;
                    const nextUid = String(99000 + (++uidSeq % 900));
                    sendAddAlert(nextUid, alert, speedKmh, extBusy, sig, distM, now);
                });
        });
    }

    function sendClearAlert(releaseGuidance) {
        if (!pmgPx || !activeUid || pmgBusy) return;
        pmgBusy = true;
        const oldUid = activeUid;
        hub.nativeTick(() => pmgPx.callMethod('passEventOnRoute', { eorId: oldUid }))
            .catch(() => {})
            .then(() => {
                if (releaseGuidance && ownGuidanceActive) {
                    return hub.nativeTick(() => pmgPx.callMethod('setGuidanceState', {
                        guidanceState: 'INACTIVE',
                        guidingProvider: 'NONE',
                    })).then(() => {
                        ownGuidanceActive = false;
                    }, () => {
                        ownGuidanceActive = false;
                    });
                }
                return null;
            })
            .then(() => {
                pmgBusy = false;
                activeUid = null;
                activeAlertSig = '';
                activeAlertDist = 0;
                st.alertKind = null;
                st.alertDist = null;
            });
    }

    function pushCountry(countryKey, now) {
        if (!adasPx || !st.adasUp || countryBusy) return;
        const payload = buildSysInfoPayload(countryKey, Math.floor(process.uptime()) || 1, getSysEnums());
        if (!payload) return;
        countryBusy = true;
        hub.nativeTick(() => adasPx.setValue('navigationSystemInformation', payload)).then(() => {
            countryBusy = false;
            countrySent = countryKey;
            lastCountryAt = now;
            st.country = countryKey;
            st.countryCode = payload.statusCountryCodingNavigation;
            st.countryPushes++;
            st.countryError = null;
        }, (e) => {
            countryBusy = false;
            lastCountryAt = now;
            st.countryError = String((e && e.message) || e).slice(0, 140);
        });
    }

    function syncSliFile(lim, nxt, ndist, wantCountry, t) {
        if (lim || wantCountry) {
            const fKey = 'cur=' + (lim || 0) + ' next=' + (nxt || 0) + ' dist=' + (ndist || 0)
                + ' country=' + (wantCountry ? wantCountry.toUpperCase() : '-') + '\n';
            if (fKey !== sliFileKey || t - lastSliFileAt >= SLI_FILE_REFRESH_MS) {
                try {
                    writeAtomic(sliFile, fKey);
                    sliFileKey = fKey;
                    lastSliFileAt = t;
                } catch (e) {}
            }
        } else if (sliFileKey) {
            removeFile(sliFile);
            sliFileKey = '';
        }
    }

    function update(want, now) {
        if (stopped) return;
        const w = want || {};
        const t = now || Date.now();
        const active = !!w.active;
        const wantCountry = (w.country && typeof w.country === 'string' && Object.prototype.hasOwnProperty.call(COUNTRY_CODES, w.country.trim().toLowerCase()))
            ? w.country.trim().toLowerCase() : null;
        const needAdas = active || !!wantCountry;
        st.active = active;

        if (!needAdas) {
            syncSliFile(0, 0, 0, null, t);
            if (sliSentLimit !== null) {
                pushAdas(null, null, 0, t);
                sliSentLimit = null;
                sliSentNext = null;
                st.sliLimit = null;
                st.sliNext = null;
            }
            if (activeUid) sendClearAlert(true);
            countrySent = null;
            st.country = null;
            st.countryCode = null;
            st.countryError = null;
            return;
        }

        initProxies(t);

        /* 0. KAFAS4 Traffic Light Country Unlock (`0xb51d` `navigationSystemInformation`) */
        if (wantCountry) {
            if (adasPx && st.adasUp && !countryBusy && (wantCountry !== countrySent || t - lastCountryAt >= COUNTRY_REFRESH_MS)) {
                pushCountry(wantCountry, t);
            }
        } else {
            countrySent = null;
            st.country = null;
            st.countryCode = null;
            st.countryError = null;
        }

        if (!active) {
            syncSliFile(0, 0, 0, wantCountry, t);
            if (sliSentLimit !== null) {
                pushAdas(null, null, 0, t);
                sliSentLimit = null;
                sliSentNext = null;
                st.sliLimit = null;
                st.sliNext = null;
            }
            if (activeUid) sendClearAlert(true);
            return;
        }

        /* 1. Speed Limit Injection (`0xb51d` + `/run/bimmer-drive/sli`) */
        const lim = roundLimit5(w.sliLimit) || null;
        const nxt = roundLimit5(w.sliNext) || null;
        const ndist = w.sliNextDist ? Math.max(0, Math.round(Number(w.sliNextDist))) : 0;

        syncSliFile(lim, nxt, ndist, wantCountry, t);
        if (lim) {
            if (lim !== sliSentLimit || nxt !== sliSentNext || t - lastSliAt >= SLI_REFRESH_MS) {
                pushAdas(lim, nxt, ndist, t);
            }
        } else if (sliSentLimit !== null) {
            pushAdas(null, null, 0, t);
        }

        /* 2. Camera / Red-Light Alert Injection (`0xfb35`) */
        const extBusy = !!(w.extNavActive || st.extGuiding);
        if (w.alert && pmgPx && st.pmgUp && !pmgBusy) {
            const distM = Math.max(10, Math.min(30000, Math.round(Number(w.alert.dist) || 300)));
            const sig = String(w.alert.kind || 'camera') + '|' + String(w.alert.speed || 0) + '|' + String(w.alert.label || '');
            if (!activeUid) {
                const uid = String(99000 + (++uidSeq % 900));
                sendAddAlert(uid, w.alert, w.speedKmh, extBusy, sig, distM, t);
            } else if (sig !== activeAlertSig) {
                /* Alert type changed: clear old EOR then add the new one */
                const oldUid = activeUid;
                pmgBusy = true;
                hub.nativeTick(() => pmgPx.callMethod('passEventOnRoute', { eorId: oldUid }))
                    .catch(() => {})
                    .then(() => {
                        pmgBusy = false;
                        activeUid = null;
                        const uid = String(99000 + (++uidSeq % 900));
                        sendAddAlert(uid, w.alert, w.speedKmh, extBusy, sig, distM, t);
                    });
            } else if (Math.abs(distM - activeAlertDist) >= 20 && t - lastAlertAt >= ALERT_REFRESH_MS) {
                sendUpdateAlert(activeUid, w.alert, w.speedKmh, extBusy, sig, distM, t);
            }
        } else if (!w.alert && activeUid && !pmgBusy) {
            sendClearAlert(!extBusy);
        }
    }

    function stop() {
        stopped = true;
        if (sliFileKey) {
            removeFile(sliFile);
            sliFileKey = '';
        }
        if (adasPx && st.adasUp && sliSentLimit !== null) {
            try {
                const payload = buildAdasPayloads(null, null, 0, ++seq);
                adasPx.setValue('currentSegmentNavGraph2', payload.currentSegmentNavGraph2).catch(() => {});
                adasPx.setValue('speedLimitProfileNavGraph2', payload.speedLimitProfileNavGraph2).catch(() => {});
                adasPx.setValue('navGraph', payload.navGraph).catch(() => {});
            } catch (e) {}
        }
        if (pmgPx && st.pmgUp && activeUid) {
            const oldUid = activeUid;
            activeUid = null;
            try {
                pmgPx.callMethod('passEventOnRoute', { eorId: oldUid }).catch(() => {}).then(() => {
                    if (ownGuidanceActive) {
                        ownGuidanceActive = false;
                        return pmgPx.callMethod('setGuidanceState', { guidanceState: 'INACTIVE', guidingProvider: 'NONE' }).catch(() => {});
                    }
                    return null;
                });
            } catch (e) {}
        }
    }

    return {
        update,
        stop,
        status: () => Object.assign({}, st),
    };
}

module.exports = {
    createOemBridge,
    encodeLimitEnum,
    encodeProfileEnum,
    buildAdasPayloads,
    selectGuidingStep,
    buildSpeedCameraEor,
    enumKeyByValue,
    resolveSysInfoEnums,
    buildSysInfoPayload,
    makeNavIconId,
    resolveAlertIconId,
    NAV_ICON_IDS,
    COUNTRY_CODES,
    SLI_REFRESH_MS,
    ALERT_REFRESH_MS,
    COUNTRY_REFRESH_MS,
};
