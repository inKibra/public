/*
 * The loader helper's engine (engine.h): one loaded Worker in one dquickts
 * runtime, driven in steps.
 *
 * The loaded code reaches the host only through the natives below, which
 * the prelude wraps: a host call is a promise this file keeps the
 * resolving functions of, so the runtime is idle while it waits and can be
 * snapshotted. (dquickts can also suspend a caller in place, but only from
 * synchronous code; a Worker's code awaits.)
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/random.h>

#include "quickjs.h"
#include "engine.h"

#define CL_MAX_PENDING 64
#define CL_SNAPSHOT_MAGIC 0x314c4443u /* "CDL1" */

typedef struct {
    char *name;
    char *source;
    size_t len;
} cl_module;

typedef struct {
    int call;
    int reported;
    JSValue funcs[2];
    char *payload;
} cl_pending;

struct cl_load {
    JSRuntime *rt;
    JSContext *ctx;
    cl_options options;
    cl_module *modules;
    int module_count, module_size;
    cl_pending pending[CL_MAX_PENDING];
    int pending_count;
    int next_call;
    double deadline;
    int timed_out;
    int dead;
};

static double now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static char *text_of(const char *text)
{
    return strdup(text ? text : "");
}

static cl_load *load_of(JSContext *ctx)
{
    return JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
}

/* ---- text buffer ---------------------------------------------------------- */

typedef struct {
    char *buf;
    size_t len, size;
} cl_text;

static void text_put(cl_text *t, const char *s, size_t n)
{
    if (t->len + n + 1 > t->size) {
        t->size = (t->len + n + 1) * 2;
        t->buf = realloc(t->buf, t->size);
    }
    memcpy(t->buf + t->len, s, n);
    t->len += n;
    t->buf[t->len] = 0;
}

static void text_puts(cl_text *t, const char *s)
{
    text_put(t, s, strlen(s));
}

/* ---- natives ---------------------------------------------------------------- */

/* __hostCall(payload): a promise the host settles (cl_settle) */
static JSValue js_host_call(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    cl_load *load = load_of(ctx);
    cl_pending *p;
    const char *payload;
    JSValue promise;
    if (load->pending_count >= CL_MAX_PENDING)
        return JS_ThrowRangeError(ctx, "more than %d host calls are waiting", CL_MAX_PENDING);
    payload = JS_ToCString(ctx, argc > 0 ? argv[0] : JS_UNDEFINED);
    if (!payload)
        return JS_EXCEPTION;
    p = &load->pending[load->pending_count];
    promise = JS_NewPromiseCapability(ctx, p->funcs);
    if (JS_IsException(promise)) {
        JS_FreeCString(ctx, payload);
        return promise;
    }
    p->call = load->next_call++;
    p->reported = 0;
    p->payload = strdup(payload);
    JS_FreeCString(ctx, payload);
    load->pending_count++;
    return promise;
}

/* __hostCallSync(payload): the host's answer, now */
static JSValue js_host_call_sync(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    cl_load *load = load_of(ctx);
    const char *payload;
    size_t len, out_len = 0;
    char *answer;
    JSValue value;
    if (!load->options.sync_call)
        return JS_ThrowTypeError(ctx, "this load has no synchronous host calls");
    payload = JS_ToCStringLen(ctx, &len, argc > 0 ? argv[0] : JS_UNDEFINED);
    if (!payload)
        return JS_EXCEPTION;
    answer = load->options.sync_call(load->options.opaque, payload, len, &out_len);
    JS_FreeCString(ctx, payload);
    /* the wait for the host is not the code's time */
    load->deadline = now_ms() + (double)load->options.step_ms;
    if (!answer)
        return JS_ThrowTypeError(ctx, "the host gave no answer");
    value = JS_NewStringLen(ctx, answer, out_len);
    free(answer);
    return value;
}

/* __random(n): n random bytes */
static JSValue js_random(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    uint8_t buf[65536];
    int32_t n = 0;
    size_t got = 0;
    if (argc < 1 || JS_ToInt32(ctx, &n, argv[0]))
        return JS_EXCEPTION;
    if (n < 0 || n > (int32_t)sizeof(buf))
        return JS_ThrowRangeError(ctx, "at most %d random bytes at once", (int)sizeof(buf));
    while (got < (size_t)n) {
        ssize_t r = getrandom(buf + got, (size_t)n - got, 0);
        if (r < 0)
            return JS_ThrowInternalError(ctx, "no entropy");
        got += (size_t)r;
    }
    return JS_NewArrayBufferCopy(ctx, buf, (size_t)n);
}

/* __log(level, text): the helper's log */
static JSValue js_log(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *level = JS_ToCString(ctx, argc > 0 ? argv[0] : JS_UNDEFINED);
    const char *text = JS_ToCString(ctx, argc > 1 ? argv[1] : JS_UNDEFINED);
    if (level && text)
        fprintf(stderr, "loaded code %s: %s\n", level, text);
    JS_FreeCString(ctx, level);
    JS_FreeCString(ctx, text);
    return JS_UNDEFINED;
}

/* __now(): milliseconds on a clock that only goes forward */
static JSValue js_now(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    return JS_NewFloat64(ctx, now_ms());
}

/* The natives a snapshot may point at, in an order that never changes. */
static const void *const host_natives[] = {
    (const void *)js_host_call, (const void *)js_host_call_sync, (const void *)js_random,
    (const void *)js_log,       (const void *)js_now,
};
static const JSSnapshotHost snapshot_host = {
    .natives = host_natives,
    .native_count = sizeof(host_natives) / sizeof(host_natives[0]),
};

static void install_natives(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "__hostCall", JS_NewCFunction(ctx, js_host_call, "__hostCall", 1));
    JS_SetPropertyStr(ctx, global, "__hostCallSync", JS_NewCFunction(ctx, js_host_call_sync, "__hostCallSync", 1));
    JS_SetPropertyStr(ctx, global, "__random", JS_NewCFunction(ctx, js_random, "__random", 1));
    JS_SetPropertyStr(ctx, global, "__log", JS_NewCFunction(ctx, js_log, "__log", 2));
    JS_SetPropertyStr(ctx, global, "__now", JS_NewCFunction(ctx, js_now, "__now", 0));
    JS_FreeValue(ctx, global);
}

/* ---- modules ------------------------------------------------------------------ */

/* A relative specifier against its importer's directory; any other is a
   module's exact name, as a Worker Loader's module map has it. */
static char *normalize_module(JSContext *ctx, const char *base, const char *name, void *opaque)
{
    char path[1024], *out, *segment, *save, *parts[128];
    const char *slash;
    int count = 0, i;
    size_t at = 0;
    if (name[0] != '.' || (name[1] != '/' && !(name[1] == '.' && name[2] == '/')))
        return js_strdup(ctx, name);
    slash = strrchr(base, '/');
    if (snprintf(path, sizeof(path), "%.*s%s", slash ? (int)(slash - base + 1) : 0, base, name) >= (int)sizeof(path)) {
        JS_ThrowRangeError(ctx, "the module name is too long");
        return NULL;
    }
    for (segment = strtok_r(path, "/", &save); segment; segment = strtok_r(NULL, "/", &save)) {
        if (!strcmp(segment, "."))
            continue;
        if (!strcmp(segment, "..")) {
            if (count > 0)
                count--;
            continue;
        }
        if (count < 128)
            parts[count++] = segment;
    }
    out = js_malloc(ctx, strlen(name) + strlen(base) + 2);
    if (!out)
        return NULL;
    for (i = 0; i < count; i++) {
        size_t n = strlen(parts[i]);
        if (i)
            out[at++] = '/';
        memcpy(out + at, parts[i], n);
        at += n;
    }
    out[at] = 0;
    return out;
}

static JSModuleDef *load_module(JSContext *ctx, const char *name, void *opaque)
{
    cl_load *load = load_of(ctx);
    int i;
    for (i = 0; i < load->module_count; i++) {
        if (!strcmp(load->modules[i].name, name)) {
            JSValue compiled = JS_Eval(ctx, load->modules[i].source, load->modules[i].len, name,
                                       JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
            JSModuleDef *module;
            if (JS_IsException(compiled))
                return NULL;
            module = JS_VALUE_GET_PTR(compiled);
            JS_FreeValue(ctx, compiled);
            return module;
        }
    }
    JS_ThrowReferenceError(ctx, "No such module \"%s\".", name);
    return NULL;
}

void cl_add_module(cl_load *load, const char *name, const char *source, size_t len)
{
    cl_module *m;
    if (load->module_count == load->module_size) {
        load->module_size = load->module_size ? load->module_size * 2 : 16;
        load->modules = realloc(load->modules, sizeof(cl_module) * (size_t)load->module_size);
    }
    m = &load->modules[load->module_count++];
    m->name = strdup(name);
    m->source = malloc(len + 1);
    memcpy(m->source, source, len);
    m->source[len] = 0;
    m->len = len;
}

/* ---- running --------------------------------------------------------------------- */

static int interrupt(JSRuntime *rt, void *opaque)
{
    cl_load *load = opaque;
    if (now_ms() > load->deadline) {
        load->timed_out = 1;
        return 1;
    }
    return 0;
}

/* The pending exception as text (and cleared). */
static char *exception_text(JSContext *ctx)
{
    JSValue exception = JS_GetException(ctx);
    const char *message = JS_ToCString(ctx, exception);
    char *out = text_of(message ? message : "an error with no message");
    JS_FreeCString(ctx, message);
    JS_FreeValue(ctx, exception);
    return out;
}

static int failed(cl_load *load, char *message, char **out, size_t *out_len)
{
    load->dead = 1;
    *out = message;
    *out_len = strlen(message);
    return CL_FAIL;
}

static cl_load *new_load(const cl_options *options)
{
    cl_load *load = calloc(1, sizeof(cl_load));
    load->options = *options;
    load->rt = JS_NewRuntime();
    JS_SetRuntimeOpaque(load->rt, load);
    JS_SetMemoryLimit(load->rt, options->memory_limit);
    JS_SetMaxStackSize(load->rt, 1024 * 1024);
    JS_SetModuleLoaderFunc(load->rt, normalize_module, load_module, NULL);
    JS_SetInterruptHandler(load->rt, interrupt, load);
    load->deadline = now_ms() + (double)options->step_ms;
    return load;
}

/* Runs what is ready, then says what the load ended the step with. */
static int run(cl_load *load, char **out, size_t *out_len)
{
    JSContext *ctx = load->ctx, *job;
    JSValue global, output;
    cl_text waiting = { 0 };
    int i, r;

    for (;;) {
        r = JS_ExecutePendingJob(load->rt, &job);
        if (r == 0 || load->timed_out)
            break;
        /* a job that threw: its promise carries the error */
        if (r < 0)
            free(exception_text(job));
    }
    /* Out of time: whatever the code made of the interruption (an async
       function turns it into a rejection), the load is over. */
    if (load->timed_out) {
        char text[160];
        if (r < 0)
            free(exception_text(job));
        snprintf(text, sizeof(text), "the loaded code ran for more than %lld ms without waiting", (long long)load->options.step_ms);
        return failed(load, text_of(text), out, out_len);
    }
    global = JS_GetGlobalObject(ctx);
    output = JS_GetPropertyStr(ctx, global, "__out");
    if (JS_IsString(output)) {
        size_t len;
        const char *text = JS_ToCStringLen(ctx, &len, output);
        *out = malloc(len + 1);
        memcpy(*out, text, len + 1);
        *out_len = len;
        JS_FreeCString(ctx, text);
        JS_FreeValue(ctx, output);
        JS_SetPropertyStr(ctx, global, "__out", JS_UNDEFINED);
        JS_FreeValue(ctx, global);
        return CL_DONE;
    }
    JS_FreeValue(ctx, output);
    JS_FreeValue(ctx, global);
    if (load->pending_count == 0)
        return failed(load, text_of("the loaded code stopped with no result and nothing to wait for"), out, out_len);
    text_puts(&waiting, "[");
    for (i = 0, r = 0; i < load->pending_count; i++) {
        char head[48];
        cl_pending *p = &load->pending[i];
        if (p->reported)
            continue;
        p->reported = 1;
        snprintf(head, sizeof(head), "%s{\"call\":%d,\"payload\":", r++ ? "," : "", p->call);
        text_puts(&waiting, head);
        text_puts(&waiting, p->payload);
        text_puts(&waiting, "}");
    }
    text_puts(&waiting, "]");
    *out = waiting.buf;
    *out_len = waiting.len;
    return CL_WAIT;
}

static const char PRELUDE_NAME[] = "cell:loader-prelude";

cl_load *cl_new(const cl_options *options, const char *prelude, size_t prelude_len, char **error)
{
    cl_load *load = new_load(options);
    JSValue value;
    JSContext *job;
    char *source = malloc(prelude_len + 1);
    load->ctx = JS_NewContext(load->rt);
    install_natives(load->ctx);
    /* JS_Eval reads one byte past the source */
    memcpy(source, prelude, prelude_len);
    source[prelude_len] = 0;
    value = JS_Eval(load->ctx, source, prelude_len, PRELUDE_NAME, JS_EVAL_TYPE_MODULE);
    free(source);
    if (JS_IsException(value)) {
        *error = exception_text(load->ctx);
        cl_free(load);
        return NULL;
    }
    JS_FreeValue(load->ctx, value);
    while (JS_ExecutePendingJob(load->rt, &job) > 0)
        ;
    return load;
}

int cl_dispatch(cl_load *load, const char *request, size_t len, char **out, size_t *out_len)
{
    JSContext *ctx = load->ctx;
    JSValue global, dispatch, argument, result;
    if (load->dead)
        return failed(load, text_of("the load has ended"), out, out_len);
    load->timed_out = 0;
    load->deadline = now_ms() + (double)load->options.step_ms;
    JS_UpdateStackTop(load->rt);
    global = JS_GetGlobalObject(ctx);
    dispatch = JS_GetPropertyStr(ctx, global, "__dispatch");
    argument = JS_NewStringLen(ctx, request, len);
    result = JS_Call(ctx, dispatch, JS_UNDEFINED, 1, &argument);
    JS_FreeValue(ctx, argument);
    JS_FreeValue(ctx, dispatch);
    JS_FreeValue(ctx, global);
    if (JS_IsException(result)) {
        char *message = exception_text(ctx);
        return failed(load, message, out, out_len);
    }
    JS_FreeValue(ctx, result);
    return run(load, out, out_len);
}

int cl_settle(cl_load *load, int call, const char *answer, size_t len, int rejected, char **out, size_t *out_len)
{
    JSContext *ctx = load->ctx;
    JSValue argument, result;
    cl_pending found;
    int i;
    if (load->dead)
        return failed(load, text_of("the load has ended"), out, out_len);
    for (i = 0; i < load->pending_count; i++)
        if (load->pending[i].call == call)
            break;
    if (i == load->pending_count) {
        /* not this load's to answer: nothing changes */
        *out = text_of("no such host call is waiting");
        *out_len = strlen(*out);
        return CL_REFUSED;
    }
    found = load->pending[i];
    memmove(&load->pending[i], &load->pending[i + 1], sizeof(cl_pending) * (size_t)(load->pending_count - i - 1));
    load->pending_count--;
    load->timed_out = 0;
    load->deadline = now_ms() + (double)load->options.step_ms;
    JS_UpdateStackTop(load->rt);
    argument = JS_NewStringLen(ctx, answer, len);
    result = JS_Call(ctx, found.funcs[rejected ? 1 : 0], JS_UNDEFINED, 1, &argument);
    JS_FreeValue(ctx, argument);
    JS_FreeValue(ctx, found.funcs[0]);
    JS_FreeValue(ctx, found.funcs[1]);
    free(found.payload);
    if (JS_IsException(result)) {
        char *message = exception_text(ctx);
        return failed(load, message, out, out_len);
    }
    JS_FreeValue(ctx, result);
    return run(load, out, out_len);
}

/* ---- snapshots ---------------------------------------------------------------------- */

static void put_u32(cl_text *t, uint32_t value)
{
    text_put(t, (const char *)&value, sizeof(value));
}

int cl_snapshot(cl_load *load, uint8_t **buf, size_t *len, char **error)
{
    JSValue roots[CL_MAX_PENDING * 2];
    cl_text out = { 0 };
    size_t size;
    uint8_t *engine;
    int i;
    if (load->dead) {
        *error = text_of("the load has ended");
        return -1;
    }
    if (JS_IsJobPending(load->rt)) {
        *error = text_of("the load is not waiting");
        return -1;
    }
    for (i = 0; i < load->pending_count; i++) {
        roots[2 * i] = load->pending[i].funcs[0];
        roots[2 * i + 1] = load->pending[i].funcs[1];
    }
    engine = JS_WriteSnapshot(load->ctx, &size, &snapshot_host, roots, load->pending_count * 2, 0);
    if (!engine) {
        *error = exception_text(load->ctx);
        return -1;
    }
    put_u32(&out, CL_SNAPSHOT_MAGIC);
    put_u32(&out, (uint32_t)load->next_call);
    put_u32(&out, (uint32_t)load->pending_count);
    for (i = 0; i < load->pending_count; i++) {
        cl_pending *p = &load->pending[i];
        uint32_t n = (uint32_t)strlen(p->payload);
        put_u32(&out, (uint32_t)p->call);
        put_u32(&out, (uint32_t)p->reported);
        put_u32(&out, n);
        text_put(&out, p->payload, n);
    }
    text_put(&out, (const char *)engine, size);
    js_free(load->ctx, engine);
    *buf = (uint8_t *)out.buf;
    *len = out.len;
    return 0;
}

static int take_u32(const uint8_t **at, const uint8_t *end, uint32_t *value)
{
    if ((size_t)(end - *at) < sizeof(*value))
        return -1;
    memcpy(value, *at, sizeof(*value));
    *at += sizeof(*value);
    return 0;
}

cl_load *cl_restore(const cl_options *options, const uint8_t *buf, size_t len, char **error)
{
    const uint8_t *at = buf, *end = buf + len;
    uint32_t magic, next_call, count, i;
    cl_load *load;
    JSSnapshotResult result;
    char message[256];

    if (take_u32(&at, end, &magic) || magic != CL_SNAPSHOT_MAGIC || take_u32(&at, end, &next_call) ||
        take_u32(&at, end, &count) || count > CL_MAX_PENDING) {
        *error = text_of("not a load's snapshot");
        return NULL;
    }
    load = new_load(options);
    load->next_call = (int)next_call;
    for (i = 0; i < count; i++) {
        uint32_t call, reported, n;
        cl_pending *p = &load->pending[i];
        if (take_u32(&at, end, &call) || take_u32(&at, end, &reported) || take_u32(&at, end, &n) || (size_t)(end - at) < n) {
            *error = text_of("the snapshot is cut short");
            load->pending_count = (int)i;
            cl_free(load);
            return NULL;
        }
        p->call = (int)call;
        p->reported = (int)reported;
        p->payload = malloc(n + 1);
        memcpy(p->payload, at, n);
        p->payload[n] = 0;
        p->funcs[0] = p->funcs[1] = JS_UNDEFINED;
        at += n;
    }
    load->pending_count = (int)count;
    if (JS_ReadSnapshot(load->rt, at, (size_t)(end - at), NULL, 0, &snapshot_host, &result, message, sizeof(message))) {
        /* the runtime holds no context: the waiting calls have no functions to free */
        *error = text_of(message);
        cl_free(load);
        return NULL;
    }
    if (result.context_count != 1 || result.root_count != (int)count * 2) {
        *error = text_of("the snapshot does not hold one load");
        JS_FreeSnapshotResult(load->rt, &result);
        cl_free(load);
        return NULL;
    }
    load->ctx = result.contexts[0];
    for (i = 0; i < count; i++) {
        load->pending[i].funcs[0] = result.roots[2 * i];
        load->pending[i].funcs[1] = result.roots[2 * i + 1];
    }
    JS_FreeSnapshotResult(load->rt, &result);
    return load;
}

/* ---- the rest ------------------------------------------------------------------------- */

uint64_t cl_branches(cl_load *load)
{
    return load->ctx ? JS_GetProgramBranchCount(load->ctx) : 0;
}

size_t cl_memory(cl_load *load)
{
    JSMemoryUsage usage;
    JS_ComputeMemoryUsage(load->rt, &usage);
    return (size_t)usage.memory_used_size;
}

void cl_free(cl_load *load)
{
    int i;
    if (!load)
        return;
    for (i = 0; i < load->pending_count; i++) {
        if (load->ctx) {
            JS_FreeValue(load->ctx, load->pending[i].funcs[0]);
            JS_FreeValue(load->ctx, load->pending[i].funcs[1]);
        }
        free(load->pending[i].payload);
    }
    if (load->ctx)
        JS_FreeContext(load->ctx);
    JS_FreeRuntime(load->rt);
    for (i = 0; i < load->module_count; i++) {
        free(load->modules[i].name);
        free(load->modules[i].source);
    }
    free(load->modules);
    free(load);
}

void cl_release(void *buffer)
{
    free(buffer);
}
