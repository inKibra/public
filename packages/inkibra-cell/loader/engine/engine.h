/*
 * The loader helper's engine: one loaded Worker in one dquickts runtime
 * (docs/environments.md, "Worker Loader").
 *
 * A load is driven in steps by one thread. A step starts a call or answers
 * a host call the loaded code waits on, then runs the code until it has a
 * result or waits again. Between steps nothing runs, so a waiting load can
 * be written out whole (cl_snapshot) and read back in another process.
 */
#ifndef CELL_LOADER_ENGINE_H
#define CELL_LOADER_ENGINE_H

#include <stddef.h>
#include <stdint.h>

typedef struct cl_load cl_load;

typedef struct {
    /* the most memory the loaded code may hold, in bytes */
    size_t memory_limit;
    /* the longest one step may run, in milliseconds of wall time */
    int64_t step_ms;
    /* Answers a host call the loaded code makes synchronously: `payload`
       in, a malloc'ed answer out (`{"ok":...}` or `{"error":...}`), or
       NULL when the load has none. Called on the step's thread, which
       waits for it. NULL: synchronous host calls are refused. */
    char *(*sync_call)(void *opaque, const char *payload, size_t len, size_t *out_len);
    void *opaque;
} cl_options;

/* What a step ended with; `*out` is malloc'ed text for cl_release(). */
enum {
    /* the call's result, as the prelude wrote it */
    CL_DONE = 0,
    /* the code waits: a JSON array of the host calls not yet reported,
       `[{"call":N,"payload":...}]` (empty when it still waits on earlier ones) */
    CL_WAIT = 1,
    /* the load cannot go on (its time or memory ran out, or the engine
       failed): a message. Only cl_free() may follow. */
    CL_FAIL = -1,
    /* the step was not taken (no such host call waits): a message. The
       load is as it was. */
    CL_REFUSED = -2,
};

/* A new load with `prelude` (a module) evaluated in it. NULL with a
   malloc'ed `*error` when the prelude fails. */
cl_load *cl_new(const cl_options *options, const char *prelude, size_t prelude_len, char **error);
/* A module the loaded code may import, by its exact name. */
void cl_add_module(cl_load *load, const char *name, const char *source, size_t len);
/* Starts a call: `__dispatch(request)` of the prelude, then runs. */
int cl_dispatch(cl_load *load, const char *request, size_t len, char **out, size_t *out_len);
/* Answers host call `call` (`failed`: it rejects with the answer), then runs. */
int cl_settle(cl_load *load, int call, const char *answer, size_t len, int failed, char **out, size_t *out_len);
/* The whole load, waiting calls included, as bytes for cl_restore().
   Fails (-1, `*error`) while a step runs or when the heap holds what a
   snapshot cannot carry. */
int cl_snapshot(cl_load *load, uint8_t **buf, size_t *len, char **error);
/* A load read back from cl_snapshot() bytes written by this same build.
   Its modules are added again with cl_add_module() for later imports. */
cl_load *cl_restore(const cl_options *options, const uint8_t *buf, size_t len, char **error);
/* Bytecode branches the load has run: its CPU, exact across snapshots. */
uint64_t cl_branches(cl_load *load);
/* Bytes the load holds now. */
size_t cl_memory(cl_load *load);
void cl_free(cl_load *load);
void cl_release(void *buffer);

#endif
