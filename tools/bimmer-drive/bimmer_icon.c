/*
 * bimmer_icon.c - LD_PRELOAD Custom Icon Injector for BMW ID7 NavController (x86_64)
 *
 * Intercepts CommonAPI::SomeIP::Connection::handleStubReceive and Connection::sendMessage
 * in /usr/bin/NavController for service 0xfb12 (NavigationUtils), methodId 2 (resolveResource).
 *
 * When a resolveResource request contains resourceID.id = "BMDRV_<name>" ([a-z0-9_]{1,40}),
 * its (clientId, sessionId) is recorded. When NavController sends back INVALID_RESOURCE_ID /
 * UNKNOWN_ERROR, sendMessage rewrites the response payload with NO_ERROR (0), ResourceType::PNG (1),
 * and the crisp PNG bytes from /run/bimmer-drive/icons/<name>.png.
 *
 * Fail-open: any missing file, malformed ID, or unexpected error passes original traffic untouched.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static const char *ICON_DIR = "/run/bimmer-drive/icons";
static const char *ICON_PREFIX = "BMDRV_";
static const size_t ICON_PREFIX_LEN = 6;
static const char *TRACE_FLAG = "/tmp/bimmer-icon-trace";
static const char *TRACE_LOG = "/tmp/bimmer-icon-trace.log";

static const uint16_t SVC_NAV_UTILS = 0xfb12;
static const uint16_t METH_RESOLVE_RESOURCE = 2;
static const long ENTRY_TTL_MS = 5000L;
static const size_t MAX_PNG_BYTES = 131072U;
static const size_t MIN_PNG_BYTES = 64U;

/* CommonAPI::SomeIP::Message methods resolved from libCommonAPI-SomeIP.so.3.1.12 */
typedef void (*msg_ctor_v_fn)(void *msg, const void *vmsg);
typedef void (*msg_dtor_fn)(void *msg);
typedef uint16_t (*msg_u16_fn)(const void *msg);
typedef uint8_t (*msg_u8_fn)(const void *msg);
typedef const uint8_t *(*msg_data_fn)(const void *msg);
typedef uint32_t (*msg_len_fn)(const void *msg);
typedef void (*msg_set_fn)(void *msg, const uint8_t *data, uint32_t len);

typedef void (*handle_stub_recv_fn)(void *self, const void *vmsg);
typedef uint8_t (*send_msg_fn)(const void *self, const void *msg, uint32_t *session_id);

static msg_ctor_v_fn g_msg_ctor;
static msg_dtor_fn g_msg_dtor;
static msg_u16_fn g_get_service_id;
static msg_u16_fn g_get_method_id;
static msg_u16_fn g_get_client_id;
static msg_u16_fn g_get_session_id;
static msg_u8_fn g_is_request_type;
static msg_u8_fn g_is_response_type;
static msg_data_fn g_get_body_data;
static msg_len_fn g_get_body_length;
static msg_set_fn g_set_payload_data;

static handle_stub_recv_fn g_real_handle_stub_receive;
static send_msg_fn g_real_send_message;

typedef struct {
    int used;
    uint16_t cid;
    uint16_t sid;
    long ts_ms;
    char name[48];
} req_slot_t;

#define MAX_SLOTS 32
static pthread_mutex_t g_table_mu = PTHREAD_MUTEX_INITIALIZER;
static req_slot_t g_slots[MAX_SLOTS];

static void resolve_syms(void) {
    if (!g_msg_ctor)
        g_msg_ctor = (msg_ctor_v_fn)dlsym(RTLD_DEFAULT, "_ZN9CommonAPI6SomeIP7MessageC1ERKSt10shared_ptrIN7vsomeip7messageEE");
    if (!g_msg_dtor)
        g_msg_dtor = (msg_dtor_fn)dlsym(RTLD_DEFAULT, "_ZN9CommonAPI6SomeIP7MessageD1Ev");
    if (!g_get_service_id)
        g_get_service_id = (msg_u16_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message12getServiceIdEv");
    if (!g_get_method_id)
        g_get_method_id = (msg_u16_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message11getMethodIdEv");
    if (!g_get_client_id)
        g_get_client_id = (msg_u16_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message11getClientIdEv");
    if (!g_get_session_id)
        g_get_session_id = (msg_u16_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message12getSessionIdEv");
    if (!g_is_request_type)
        g_is_request_type = (msg_u8_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message13isRequestTypeEv");
    if (!g_is_response_type)
        g_is_response_type = (msg_u8_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message14isResponseTypeEv");
    if (!g_get_body_data)
        g_get_body_data = (msg_data_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message11getBodyDataEv");
    if (!g_get_body_length)
        g_get_body_length = (msg_len_fn)dlsym(RTLD_DEFAULT, "_ZNK9CommonAPI6SomeIP7Message13getBodyLengthEv");
    if (!g_set_payload_data)
        g_set_payload_data = (msg_set_fn)dlsym(RTLD_DEFAULT, "_ZN9CommonAPI6SomeIP7Message14setPayloadDataEPKhj");
    if (!g_real_handle_stub_receive)
        g_real_handle_stub_receive = (handle_stub_recv_fn)dlsym(RTLD_NEXT, "_ZN9CommonAPI6SomeIP10Connection17handleStubReceiveERKSt10shared_ptrIN7vsomeip7messageEE");
    if (!g_real_send_message)
        g_real_send_message = (send_msg_fn)dlsym(RTLD_NEXT, "_ZNK9CommonAPI6SomeIP10Connection11sendMessageERKNS0_7MessageEPj");
}

__attribute__((constructor)) static void bimmer_icon_init(void) {
    resolve_syms();
}

static long mono_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (long)ts.tv_sec * 1000L + ts.tv_nsec / 1000000L;
}

static void write_be32(uint8_t *dst, uint32_t v) {
    dst[0] = (uint8_t)((v >> 24) & 0xff);
    dst[1] = (uint8_t)((v >> 16) & 0xff);
    dst[2] = (uint8_t)((v >> 8) & 0xff);
    dst[3] = (uint8_t)(v & 0xff);
}

static int is_valid_name_char(uint8_t c) {
    return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
}

static int extract_bmdrv_name(const uint8_t *body, uint32_t len, char *out, size_t out_cap) {
    if (!body || len < ICON_PREFIX_LEN + 1U || !out || out_cap < 2U) return 0;
    for (uint32_t i = 0; i + ICON_PREFIX_LEN < len; i++) {
        if (memcmp(body + i, ICON_PREFIX, ICON_PREFIX_LEN) == 0) {
            uint32_t start = i + (uint32_t)ICON_PREFIX_LEN;
            size_t n = 0;
            while (start + n < len && n < 40U && n + 1U < out_cap && is_valid_name_char(body[start + n])) {
                out[n] = (char)body[start + n];
                n++;
            }
            if (n > 0U) {
                out[n] = '\0';
                return 1;
            }
        }
    }
    return 0;
}

static void trace_msg(const char *tag, uint16_t cid, uint16_t sid, uint32_t before_len,
                      const uint8_t *before, const char *name, int patched, uint32_t after_len) {
    struct stat st;
    if (stat(TRACE_FLAG, &st) != 0) return;

    int fd = open(TRACE_LOG, O_CREAT | O_WRONLY | O_APPEND | O_CLOEXEC, 0666);
    if (fd < 0) return;

    char line[512];
    long now = mono_ms();
    int pos = snprintf(line, sizeof(line),
                       "t=%ld %s cid=0x%04x sid=0x%04x name=%s patched=%d blen=%u alen=%u before=",
                       now, tag, (unsigned)cid, (unsigned)sid, name ? name : "-", patched,
                       (unsigned)before_len, (unsigned)after_len);
    uint32_t show = before_len > 32U ? 32U : before_len;
    if (before) {
        for (uint32_t i = 0; i < show && pos + 4 < (int)sizeof(line); i++) {
            pos += snprintf(line + pos, sizeof(line) - pos, "%02x", before[i]);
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

static void record_request(uint16_t cid, uint16_t sid, const char *name) {
    long now = mono_ms();
    pthread_mutex_lock(&g_table_mu);

    int free_idx = -1;
    int oldest_idx = 0;
    long oldest_ts = g_slots[0].ts_ms;

    for (int i = 0; i < MAX_SLOTS; i++) {
        if (g_slots[i].used && (now - g_slots[i].ts_ms > ENTRY_TTL_MS || now < g_slots[i].ts_ms)) {
            g_slots[i].used = 0;
        }
        if (g_slots[i].used && g_slots[i].cid == cid && g_slots[i].sid == sid) {
            free_idx = i;
            break;
        }
        if (!g_slots[i].used && free_idx < 0) {
            free_idx = i;
        }
        if (g_slots[i].used && g_slots[i].ts_ms < oldest_ts) {
            oldest_ts = g_slots[i].ts_ms;
            oldest_idx = i;
        }
    }

    int idx = (free_idx >= 0) ? free_idx : oldest_idx;
    g_slots[idx].used = 1;
    g_slots[idx].cid = cid;
    g_slots[idx].sid = sid;
    g_slots[idx].ts_ms = now;
    snprintf(g_slots[idx].name, sizeof(g_slots[idx].name), "%s", name);

    pthread_mutex_unlock(&g_table_mu);
}

static int take_request(uint16_t cid, uint16_t sid, char *out, size_t out_cap) {
    long now = mono_ms();
    int found = 0;
    pthread_mutex_lock(&g_table_mu);

    for (int i = 0; i < MAX_SLOTS; i++) {
        if (!g_slots[i].used) continue;
        if (now - g_slots[i].ts_ms > ENTRY_TTL_MS || now < g_slots[i].ts_ms) {
            g_slots[i].used = 0;
            continue;
        }
        if (g_slots[i].cid == cid && g_slots[i].sid == sid) {
            snprintf(out, out_cap, "%s", g_slots[i].name);
            g_slots[i].used = 0;
            found = 1;
            break;
        }
    }

    pthread_mutex_unlock(&g_table_mu);
    return found;
}

static uint8_t *load_icon_payload(const char *name, uint32_t *out_len) {
    static const uint8_t PNG_SIG[8] = {0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a};
    char path[160];
    int pn = snprintf(path, sizeof(path), "%s/%s.png", ICON_DIR, name);
    if (pn <= 0 || pn >= (int)sizeof(path)) return NULL;

    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return NULL;

    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < (off_t)MIN_PNG_BYTES || st.st_size > (off_t)MAX_PNG_BYTES) {
        close(fd);
        return NULL;
    }

    uint32_t png_len = (uint32_t)st.st_size;
    /* Verified 20-byte SOME/IP reply header from NavController wire trace:
     *   [0..3]   ResolveResourceError (uint32 BE: 0 = NO_ERROR)
     *   [4..7]   Resource.type        (uint32 BE: 1 = PNG)
     *   [8..11]  Resource.data len    (uint32 BE: 4 + png_len; excludes 4B unionType)
     *   [12..15] Resource.data type   (uint32 BE: 1 = ByteBuffer)
     *   [16..19] ByteBuffer len       (uint32 BE: png_len)
     */
    uint32_t hdr_len = 20U;
    uint32_t total = hdr_len + png_len;
    uint8_t *buf = (uint8_t *)malloc(total);
    if (!buf) {
        close(fd);
        return NULL;
    }

    size_t got = 0;
    while (got < png_len) {
        ssize_t r = read(fd, buf + hdr_len + got, png_len - got);
        if (r <= 0) {
            free(buf);
            close(fd);
            return NULL;
        }
        got += (size_t)r;
    }
    close(fd);

    if (memcmp(buf + hdr_len, PNG_SIG, 8) != 0) {
        free(buf);
        return NULL;
    }

    write_be32(buf + 0, 0U);                /* ResolveResourceError::NO_ERROR */
    write_be32(buf + 4, 1U);                /* ResourceType::PNG */
    write_be32(buf + 8, 4U + png_len);      /* ResourceData union length (4B bufLen + png) */
    write_be32(buf + 12, 1U);               /* ResourceData union type selector = 1 */
    write_be32(buf + 16, png_len);          /* ByteBuffer length */

    *out_len = total;
    return buf;
}

void _ZN9CommonAPI6SomeIP10Connection17handleStubReceiveERKSt10shared_ptrIN7vsomeip7messageEE(
    void *self, const void *vmsg) {
    resolve_syms();
    if (vmsg && g_msg_ctor && g_msg_dtor && g_get_service_id && g_get_method_id &&
        g_get_client_id && g_get_session_id && g_is_request_type && g_get_body_data && g_get_body_length) {
        uint8_t msg[64];
        memset(msg, 0, sizeof(msg));
        g_msg_ctor(msg, vmsg);

        if (g_get_service_id(msg) == SVC_NAV_UTILS &&
            g_get_method_id(msg) == METH_RESOLVE_RESOURCE &&
            g_is_request_type(msg)) {
            uint32_t len = g_get_body_length(msg);
            const uint8_t *body = g_get_body_data(msg);
            uint16_t cid = g_get_client_id(msg);
            uint16_t sid = g_get_session_id(msg);
            char name[48];
            if (len > 0U && len <= 1024U && extract_bmdrv_name(body, len, name, sizeof(name))) {
                record_request(cid, sid, name);
                trace_msg("REQ", cid, sid, len, body, name, 1, len);
            } else {
                trace_msg("REQ", cid, sid, len, body, NULL, 0, len);
            }
        }

        g_msg_dtor(msg);
    }

    if (g_real_handle_stub_receive) {
        g_real_handle_stub_receive(self, vmsg);
    }
}

uint8_t _ZNK9CommonAPI6SomeIP10Connection11sendMessageERKNS0_7MessageEPj(
    const void *self, const void *msg, uint32_t *session_id) {
    resolve_syms();
    if (msg && g_get_service_id && g_get_method_id && g_get_client_id && g_get_session_id &&
        g_is_response_type && g_get_body_data && g_get_body_length && g_set_payload_data) {
        if (g_get_service_id(msg) == SVC_NAV_UTILS &&
            g_get_method_id(msg) == METH_RESOLVE_RESOURCE &&
            g_is_response_type(msg)) {
            uint16_t cid = g_get_client_id(msg);
            uint16_t sid = g_get_session_id(msg);
            uint32_t blen = g_get_body_length(msg);
            const uint8_t *body = g_get_body_data(msg);
            char name[48];
            if (take_request(cid, sid, name, sizeof(name))) {
                uint32_t alen = 0;
                uint8_t *payload = load_icon_payload(name, &alen);
                if (payload) {
                    trace_msg("RSP", cid, sid, blen, body, name, 1, alen);
                    g_set_payload_data((void *)msg, payload, alen);
                    free(payload);
                } else {
                    trace_msg("RSP_MISS", cid, sid, blen, body, name, 0, blen);
                }
            } else {
                trace_msg("RSP_PASS", cid, sid, blen, body, NULL, 0, blen);
            }
        }
    }

    if (!g_real_send_message) return 0;
    return g_real_send_message(self, msg, session_id);
}
