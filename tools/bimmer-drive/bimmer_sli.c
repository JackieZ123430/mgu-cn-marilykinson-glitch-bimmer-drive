/*
 * bimmer_sli.c - LD_PRELOAD Speed-Limit & Country Injector for BMW ID7 AdasMgu (x86_64)
 *
 * Intercepts CommonAPI::SomeIP::Connection::sendMessage* calls in /usr/bin/AdasMgu
 * for service 0xb51d (de.bmw.infotainment.navigation.ADAS -> SignalGateway -> KAFAS4 -> DKOMBI4/HUD).
 *
 * When /run/bimmer-drive/sli exists:
 *   If fresh (< 5000 ms) and cur=5..250:
 *     - method 1  (currentSegmentNavGraph2, len == 11): byte[10] = clamp(round(cur/5), 1..29)
 *     - method 28 (speedLimitProfileNavGraph2, len == 10): byte[0] = clamp(round(cur/5)+1, 2..51),
 *                 and if next > 0: byte[3] = clamp(round(next/5)+1, 2..51)
 *     - method 21 (navGraph, len == 10): byte[3] = clamp(round(cur/5), 1..29)
 *                 (Verified in AdasMgu disassembly: cRC16NavGraphSync hashes only byte[0].)
 *   If fresh (< 15000 ms) and country=XX (uppercase 2-letter code, e.g. DE or US):
 *     - method 26 (navigationSystemInformation, len == 11): bytes[9..10] = {c1, c2}
 *     - method 23 (navGraphMapData, len == 10): bytes[6..7] = {c1, c2}
 *                 (Verified in AdasMgu disassembly at 0x1962d4..0x196393.)
 *
 * Fail-open: any missing/stale file, zero limit, or unexpected payload passes untouched.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static const char *SLI_FILE = "/run/bimmer-drive/sli";
static const char *TRACE_FLAG = "/tmp/bimmer-sli-trace";
static const char *TRACE_LOG = "/tmp/bimmer-sli-trace.log";
static const long SLI_STALE_MS = 5000L;
static const long COUNTRY_STALE_MS = 15000L;
static const uint16_t SVC_ADAS = 0xb51d;

enum {
    METH_CUR_SEG_NG2 = 1,
    METH_NAV_GRAPH = 21,
    METH_NAV_GRAPH_MAP_DATA = 23,
    METH_NAV_SYS_INFO = 26,
    METH_SL_PROF_NG2 = 28
};

/* CommonAPI::SomeIP::Message getters/mutator resolved dynamically from libCommonAPI-SomeIP.so.3.1.12 */
typedef uint16_t (*msg_u16_fn)(const void *msg);
typedef const uint8_t *(*msg_data_fn)(const void *msg);
typedef uint32_t (*msg_len_fn)(const void *msg);
typedef void (*msg_set_fn)(void *msg, const uint8_t *data, uint32_t len);

/* Connection::sendMessage variants */
typedef uint8_t (*send_msg_fn)(const void *self, const void *msg, uint32_t *session_id);
typedef uint8_t (*send_async_fn)(const void *self, const void *msg, void *handler, const void *call_info);

/* System V x86-64 ABI: struct > 16 bytes returns via hidden sret pointer in %rdi (matches C++ Message return). */
typedef struct {
    uint8_t raw[32];
} capi_msg_ret_t;
typedef capi_msg_ret_t (*send_block_fn)(const void *self, const void *msg, const void *call_info);

static msg_u16_fn g_get_service_id;
static msg_u16_fn g_get_method_id;
static msg_data_fn g_get_body_data;
static msg_len_fn g_get_body_length;
static msg_set_fn g_set_payload_data;

static send_msg_fn g_real_send_message;
static send_async_fn g_real_send_async;
static send_block_fn g_real_send_block;

static void resolve_syms(void) {
    if (!g_get_service_id)
        g_get_service_id = (msg_u16_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message12getServiceIdEv");
    if (!g_get_method_id)
        g_get_method_id = (msg_u16_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message11getMethodIdEv");
    if (!g_get_body_data)
        g_get_body_data = (msg_data_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message11getBodyDataEv");
    if (!g_get_body_length)
        g_get_body_length = (msg_len_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message13getBodyLengthEv");
    if (!g_set_payload_data)
        g_set_payload_data = (msg_set_fn)dlsym(RTLD_DEFAULT, "_ZN9CommonAPI6SomeIP7Message14setPayloadDataEPKhj");
    if (!g_real_send_message)
        g_real_send_message = (send_msg_fn)dlsym(RTLD_NEXT, "_ZNK9CommonAPI6SomeIP10Connection11sendMessageERKNS0_7MessageEPj");
    if (!g_real_send_async)
        g_real_send_async = (send_async_fn)dlsym(RTLD_NEXT, "_ZNK9CommonAPI6SomeIP10Connection25sendMessageWithReplyAsyncERKNS0_7MessageESt10unique_ptrINS0_15ProxyConnection24MessageReplyAsyncHandlerESt14default_deleteIS7_EEPKNS_8CallInfoE");
    if (!g_real_send_block)
        g_real_send_block = (send_block_fn)dlsym(RTLD_NEXT, "_ZNK9CommonAPI6SomeIP10Connection28sendMessageWithReplyAndBlockERKNS0_7MessageEPKNS_8CallInfoE");
}

__attribute__((constructor)) static void bimmer_sli_init(void) {
    resolve_syms();
}

static long mono_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (long)ts.tv_sec * 1000L + ts.tv_nsec / 1000000L;
}

typedef struct {
    int active;
    int cur_kmh;
    int next_kmh;
    int dist_m;
    int country_active;
    uint8_t c1;
    uint8_t c2;
} sli_state_t;

static void read_sli_state(sli_state_t *out) {
    static long last_check_ms = -1000;
    static sli_state_t cached = {0, 0, 0, 0, 0, 0, 0};

    long now = mono_ms();
    if (now - last_check_ms >= 50 || last_check_ms < 0) {
        last_check_ms = now;
        sli_state_t next_st = {0, 0, 0, 0, 0, 0, 0};
        struct stat st;
        if (stat(SLI_FILE, &st) == 0 && st.st_size > 0 && st.st_size < 256) {
            struct timespec rt;
            if (clock_gettime(CLOCK_REALTIME, &rt) == 0) {
                long age_ms = (long)(rt.tv_sec - st.st_mtim.tv_sec) * 1000L +
                              (long)(rt.tv_nsec - st.st_mtim.tv_nsec) / 1000000L;
                if (age_ms >= 0 && age_ms < COUNTRY_STALE_MS) {
                    int fd = open(SLI_FILE, O_RDONLY | O_CLOEXEC);
                    if (fd >= 0) {
                        char buf[256];
                        ssize_t nr = read(fd, buf, sizeof(buf) - 1);
                        close(fd);
                        if (nr > 0) {
                            buf[nr] = '\0';
                            const char *p;
                            if (age_ms < SLI_STALE_MS) {
                                p = strstr(buf, "cur=");
                                if (p) next_st.cur_kmh = atoi(p + 4);
                                p = strstr(buf, "next=");
                                if (p) next_st.next_kmh = atoi(p + 5);
                                p = strstr(buf, "dist=");
                                if (p) next_st.dist_m = atoi(p + 5);
                                if (next_st.cur_kmh >= 5 && next_st.cur_kmh <= 250) {
                                    next_st.active = 1;
                                }
                            }
                            p = strstr(buf, "country=");
                            if (p && p[8] >= 'A' && p[8] <= 'Z' && p[9] >= 'A' && p[9] <= 'Z') {
                                next_st.country_active = 1;
                                next_st.c1 = (uint8_t)p[8];
                                next_st.c2 = (uint8_t)p[9];
                            }
                        }
                    }
                }
            }
        }
        cached = next_st;
    }
    *out = cached;
}

static uint8_t encode_limit_ng(int kmh) {
    int v = (kmh + 2) / 5;
    if (v < 1) v = 1;
    if (v > 29) v = 29;
    return (uint8_t)v;
}

static uint8_t encode_limit_prof(int kmh) {
    int v = (kmh + 2) / 5 + 1;
    if (v < 2) v = 2;
    if (v > 51) v = 51;
    return (uint8_t)v;
}

static void trace_packet(uint16_t meth, uint32_t len, const uint8_t *before, const uint8_t *after, int patched) {
    struct stat st;
    if (stat(TRACE_FLAG, &st) != 0) return;

    static long last_log_ms[64];
    static int inited = 0;
    if (!inited) {
        for (int i = 0; i < 64; i++) last_log_ms[i] = -10000;
        inited = 1;
    }
    long now = mono_ms();
    int bucket = (meth < 64) ? (int)meth : 63;
    if (now - last_log_ms[bucket] < 500) return;
    last_log_ms[bucket] = now;

    int fd = open(TRACE_LOG, O_CREAT | O_WRONLY | O_APPEND | O_CLOEXEC, 0666);
    if (fd < 0) return;

    char line[512];
    int pos = snprintf(line, sizeof(line), "t=%ld meth=%u len=%u patched=%d before=", now, (unsigned)meth, (unsigned)len, patched);
    uint32_t show = len > 32 ? 32 : len;
    for (uint32_t i = 0; i < show && pos + 4 < (int)sizeof(line); i++) {
        pos += snprintf(line + pos, sizeof(line) - pos, "%02x", before[i]);
    }
    if (patched && after && pos + 16 < (int)sizeof(line)) {
        pos += snprintf(line + pos, sizeof(line) - pos, " after=");
        for (uint32_t i = 0; i < show && pos + 4 < (int)sizeof(line); i++) {
            pos += snprintf(line + pos, sizeof(line) - pos, "%02x", after[i]);
        }
    }
    if (pos + 2 < (int)sizeof(line)) {
        line[pos++] = '\n';
        line[pos] = '\0';
        ssize_t ignored = write(fd, line, (size_t)pos);
        (void)ignored;
    }
    close(fd);
}

static void maybe_patch_message(const void *msg) {
    if (!msg) return;
    resolve_syms();
    if (!g_get_service_id || !g_get_method_id || !g_get_body_data || !g_get_body_length || !g_set_payload_data) return;

    if (g_get_service_id(msg) != SVC_ADAS) return;
    uint16_t meth = g_get_method_id(msg);
    uint32_t len = g_get_body_length(msg);
    const uint8_t *body = g_get_body_data(msg);
    if (!body || len == 0 || len > 128) return;

    sli_state_t st;
    read_sli_state(&st);

    uint8_t buf[128];
    memcpy(buf, body, len);
    int patched = 0;

    if (st.active) {
        if (meth == METH_CUR_SEG_NG2 && len == 11) {
            buf[10] = encode_limit_ng(st.cur_kmh);
            patched = 1;
        } else if (meth == METH_SL_PROF_NG2 && len == 10) {
            buf[0] = encode_limit_prof(st.cur_kmh);
            if (st.next_kmh >= 5) {
                buf[3] = encode_limit_prof(st.next_kmh);
            }
            patched = 1;
        } else if (meth == METH_NAV_GRAPH && len == 10) {
            buf[3] = encode_limit_ng(st.cur_kmh);
            patched = 1;
        }
    }

    if (st.country_active) {
        if (meth == METH_NAV_SYS_INFO && len == 11) {
            buf[9] = st.c1;
            buf[10] = st.c2;
            patched = 1;
        } else if (meth == METH_NAV_GRAPH_MAP_DATA && len == 10) {
            buf[6] = st.c1;
            buf[7] = st.c2;
            patched = 1;
        }
    }

    if (patched) {
        g_set_payload_data((void *)msg, buf, len);
        trace_packet(meth, len, body, buf, 1);
    } else {
        trace_packet(meth, len, body, NULL, 0);
    }
}

uint8_t _ZNK9CommonAPI6SomeIP10Connection11sendMessageERKNS0_7MessageEPj(
    const void *self, const void *msg, uint32_t *session_id) {
    resolve_syms();
    maybe_patch_message(msg);
    if (!g_real_send_message) return 0;
    return g_real_send_message(self, msg, session_id);
}

uint8_t _ZNK9CommonAPI6SomeIP10Connection25sendMessageWithReplyAsyncERKNS0_7MessageESt10unique_ptrINS0_15ProxyConnection24MessageReplyAsyncHandlerESt14default_deleteIS7_EEPKNS_8CallInfoE(
    const void *self, const void *msg, void *handler, const void *call_info) {
    resolve_syms();
    maybe_patch_message(msg);
    if (!g_real_send_async) return 0;
    return g_real_send_async(self, msg, handler, call_info);
}

capi_msg_ret_t _ZNK9CommonAPI6SomeIP10Connection28sendMessageWithReplyAndBlockERKNS0_7MessageEPKNS_8CallInfoE(
    const void *self, const void *msg, const void *call_info) {
    resolve_syms();
    maybe_patch_message(msg);
    if (!g_real_send_block) {
        capi_msg_ret_t empty;
        memset(&empty, 0, sizeof(empty));
        return empty;
    }
    return g_real_send_block(self, msg, call_info);
}
