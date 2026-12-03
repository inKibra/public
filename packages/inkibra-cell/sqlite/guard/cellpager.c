/*
 * Copyright 2026 inKibra. Apache-2.0 license.
 *
 * cellpager: the file layer of a Bun cell executor for a cell that is being
 * paged in (docs/paging.md).
 *
 * The node restores a large cell as a sparse local file and fetches a page
 * from the bucket the first time it is read (celld's paged VFS). That works
 * for the node's own SQLite connections. The cell's code runs in an executor
 * process, whose bun:sqlite connection reads the file through SQLite's
 * ordinary file layer and would read holes.
 *
 * This is a SQLite VFS that wraps the process's default one and passes
 * everything through, except for the database file of a registered cell:
 *
 *  - before a read of a page it does not know to be present, it asks the
 *    node, over the cell's page socket, to make the page present; the node
 *    answers with which pages around it are, and whether all are;
 *  - it refuses to write or truncate that file: only the node writes it
 *    (its capture connection checkpoints; the executor's connection has
 *    automatic checkpoints off and is never the last to close);
 *  - it offers no memory-mapped reads, so every read passes through it.
 *
 * It keeps nothing that matters: what it knows is a cache of the node's
 * answers, and pages only ever become present.
 *
 * Loading: the executor's shim loads this once per process, through a
 * connection it keeps for the purpose, before any cell's database is opened.
 * The VFS becomes the process's default. The same connection then registers
 * and unregisters cells:
 *
 *   SELECT cellpager_register(path, socket, page_size)
 *   SELECT cellpager_unregister(path)
 *   SELECT cellpager_stats(path)   -- '{"asked":N,"present":N,"complete":0|1}'
 *
 * The page socket (a Unix stream socket), little-endian:
 *
 *   request   'P' pgno:u32
 *   response  status:u8 (0 ok)  complete:u8  bytes:u16  first:u32  bits[bytes]
 *
 * `bits` says which pages from `first` on are present, least significant bit
 * first. The page asked for must be among them.
 */
#include "sqlite3ext.h"
SQLITE_EXTENSION_INIT1

#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

#define MAX_CELLS 256
#define IO_TIMEOUT_S 60

typedef struct Cell {
  char *path;   /* as the base VFS spells it (xFullPathname) */
  char *socket; /* the node's page socket */
  int fd;       /* connected socket, or -1 */
  unsigned page_size;
  int complete;
  unsigned char *bits; /* bit pgno-1: the page is present */
  size_t bytes;
  sqlite3_int64 asked;
  sqlite3_int64 present;
  int open_files;
  int retired; /* unregistered while files were open */
} Cell;

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static Cell *cells[MAX_CELLS];
static sqlite3_vfs *base_vfs = 0;
static sqlite3_vfs pager_vfs;

/* Our sqlite3_file: SQLite reads `methods`; the base VFS's file follows. */
typedef struct PagerFile {
  const sqlite3_io_methods *methods;
  Cell *cell; /* the registered cell this is the database file of, or 0 */
} PagerFile;
#define BASE(file) ((sqlite3_file *)(((PagerFile *)(file)) + 1))

/* ---- the page socket -------------------------------------------------------- */

static int io_all(int fd, unsigned char *buffer, size_t length, int writing) {
  size_t done = 0;
  while (done < length) {
    ssize_t n = writing ? send(fd, buffer + done, length - done, MSG_NOSIGNAL) : recv(fd, buffer + done, length - done, 0);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    done += (size_t)n;
  }
  return 0;
}

static int dial(Cell *cell) {
  struct sockaddr_un address;
  struct timeval timeout = {IO_TIMEOUT_S, 0};
  int fd;
  if (strlen(cell->socket) >= sizeof(address.sun_path)) return -1;
  fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  memset(&address, 0, sizeof(address));
  address.sun_family = AF_UNIX;
  strcpy(address.sun_path, cell->socket);
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
  if (connect(fd, (struct sockaddr *)&address, sizeof(address)) != 0) {
    close(fd);
    return -1;
  }
  cell->fd = fd;
  return 0;
}

static int known(Cell *cell, unsigned pgno) {
  size_t index = pgno - 1;
  return index / 8 < cell->bytes && (cell->bits[index / 8] & (1u << (index % 8))) != 0;
}

static int mark(Cell *cell, unsigned pgno) {
  size_t index = pgno - 1;
  if (index / 8 >= cell->bytes) {
    size_t wanted = (index / 8 + 1) * 2;
    unsigned char *grown = realloc(cell->bits, wanted);
    if (grown == 0) return -1;
    memset(grown + cell->bytes, 0, wanted - cell->bytes);
    cell->bits = grown;
    cell->bytes = wanted;
  }
  if ((cell->bits[index / 8] & (1u << (index % 8))) == 0) {
    cell->bits[index / 8] |= (unsigned char)(1u << (index % 8));
    cell->present += 1;
  }
  return 0;
}

/* Asks the node to make `pgno` present. Called with `lock` held. */
static int ask(Cell *cell, unsigned pgno) {
  unsigned char request[5];
  unsigned char header[8];
  unsigned char *bits;
  unsigned bytes, first, i;
  int attempt;
  request[0] = 'P';
  request[1] = (unsigned char)pgno;
  request[2] = (unsigned char)(pgno >> 8);
  request[3] = (unsigned char)(pgno >> 16);
  request[4] = (unsigned char)(pgno >> 24);
  /* A connection the node closed is dialled again, once. */
  for (attempt = 0;; attempt++) {
    if (cell->fd < 0 && dial(cell) != 0) return -1;
    if (io_all(cell->fd, request, sizeof(request), 1) == 0 && io_all(cell->fd, header, sizeof(header), 0) == 0) break;
    close(cell->fd);
    cell->fd = -1;
    if (attempt > 0) return -1;
  }
  cell->asked += 1;
  bytes = (unsigned)header[2] | ((unsigned)header[3] << 8);
  first = (unsigned)header[4] | ((unsigned)header[5] << 8) | ((unsigned)header[6] << 16) | ((unsigned)header[7] << 24);
  bits = malloc(bytes > 0 ? bytes : 1);
  if (bits == 0 || io_all(cell->fd, bits, bytes, 0) != 0) {
    free(bits);
    close(cell->fd);
    cell->fd = -1;
    return -1;
  }
  if (header[0] != 0 || first == 0) {
    free(bits);
    return -1;
  }
  for (i = 0; i < bytes * 8; i++) {
    if ((bits[i / 8] & (1u << (i % 8))) != 0 && mark(cell, first + i) != 0) {
      free(bits);
      return -1;
    }
  }
  free(bits);
  if (header[1] != 0) cell->complete = 1;
  /* The node said ok: the page must now be among the present. */
  return cell->complete || known(cell, pgno) ? 0 : -1;
}

/* ---- file methods ----------------------------------------------------------- */

static int x_close(sqlite3_file *file) {
  PagerFile *pager = (PagerFile *)file;
  int rc = BASE(file)->pMethods ? BASE(file)->pMethods->xClose(BASE(file)) : SQLITE_OK;
  if (pager->cell) {
    Cell *cell = pager->cell;
    pthread_mutex_lock(&lock);
    cell->open_files -= 1;
    if (cell->open_files == 0 && cell->retired) {
      if (cell->fd >= 0) close(cell->fd);
      free(cell->path);
      free(cell->socket);
      free(cell->bits);
      free(cell);
    }
    pthread_mutex_unlock(&lock);
  }
  return rc;
}

static int x_read(sqlite3_file *file, void *buffer, int amount, sqlite3_int64 offset) {
  PagerFile *pager = (PagerFile *)file;
  Cell *cell = pager->cell;
  if (cell && !cell->complete && amount > 0) {
    unsigned first = (unsigned)(offset / cell->page_size) + 1;
    unsigned last = (unsigned)((offset + amount - 1) / cell->page_size) + 1;
    unsigned pgno;
    pthread_mutex_lock(&lock);
    for (pgno = first; pgno <= last && !cell->complete; pgno++) {
      if (known(cell, pgno)) continue;
      if (ask(cell, pgno) != 0) {
        pthread_mutex_unlock(&lock);
        return SQLITE_IOERR_READ;
      }
    }
    pthread_mutex_unlock(&lock);
  }
  return BASE(file)->pMethods->xRead(BASE(file), buffer, amount, offset);
}

static int x_write(sqlite3_file *file, const void *buffer, int amount, sqlite3_int64 offset) {
  if (((PagerFile *)file)->cell) return SQLITE_IOERR_WRITE; /* only the node writes a paged cell's file */
  return BASE(file)->pMethods->xWrite(BASE(file), buffer, amount, offset);
}

static int x_truncate(sqlite3_file *file, sqlite3_int64 size) {
  if (((PagerFile *)file)->cell) return SQLITE_IOERR_TRUNCATE;
  return BASE(file)->pMethods->xTruncate(BASE(file), size);
}

static int x_sync(sqlite3_file *file, int flags) { return BASE(file)->pMethods->xSync(BASE(file), flags); }
static int x_file_size(sqlite3_file *file, sqlite3_int64 *size) { return BASE(file)->pMethods->xFileSize(BASE(file), size); }
static int x_lock(sqlite3_file *file, int level) { return BASE(file)->pMethods->xLock(BASE(file), level); }
static int x_unlock(sqlite3_file *file, int level) { return BASE(file)->pMethods->xUnlock(BASE(file), level); }
static int x_check_reserved_lock(sqlite3_file *file, int *out) { return BASE(file)->pMethods->xCheckReservedLock(BASE(file), out); }
static int x_file_control(sqlite3_file *file, int op, void *arg) { return BASE(file)->pMethods->xFileControl(BASE(file), op, arg); }
static int x_sector_size(sqlite3_file *file) { return BASE(file)->pMethods->xSectorSize(BASE(file)); }
static int x_device_characteristics(sqlite3_file *file) { return BASE(file)->pMethods->xDeviceCharacteristics(BASE(file)); }
static int x_shm_map(sqlite3_file *file, int page, int size, int extend, void volatile **out) {
  return BASE(file)->pMethods->xShmMap(BASE(file), page, size, extend, out);
}
static int x_shm_lock(sqlite3_file *file, int offset, int n, int flags) { return BASE(file)->pMethods->xShmLock(BASE(file), offset, n, flags); }
static void x_shm_barrier(sqlite3_file *file) { BASE(file)->pMethods->xShmBarrier(BASE(file)); }
static int x_shm_unmap(sqlite3_file *file, int delete_flag) { return BASE(file)->pMethods->xShmUnmap(BASE(file), delete_flag); }

/* Version 2: the WAL's shared memory, and no xFetch, so SQLite never maps
 * the database file and reads past this layer. */
static const sqlite3_io_methods pager_io = {
    2,
    x_close,
    x_read,
    x_write,
    x_truncate,
    x_sync,
    x_file_size,
    x_lock,
    x_unlock,
    x_check_reserved_lock,
    x_file_control,
    x_sector_size,
    x_device_characteristics,
    x_shm_map,
    x_shm_lock,
    x_shm_barrier,
    x_shm_unmap,
    0,
    0,
};

/* ---- VFS methods ------------------------------------------------------------ */

static int x_open(sqlite3_vfs *vfs, const char *name, sqlite3_file *file, int flags, int *out_flags) {
  PagerFile *pager = (PagerFile *)file;
  int rc, i;
  (void)vfs;
  pager->methods = 0;
  pager->cell = 0;
  memset(BASE(file), 0, (size_t)base_vfs->szOsFile);
  rc = base_vfs->xOpen(base_vfs, name, BASE(file), flags, out_flags);
  if (rc != SQLITE_OK) return rc;
  if (BASE(file)->pMethods == 0) return SQLITE_OK;
  /* The WAL needs the base file's shared-memory methods. */
  if (BASE(file)->pMethods->iVersion < 2) {
    BASE(file)->pMethods->xClose(BASE(file));
    return SQLITE_CANTOPEN;
  }
  if ((flags & SQLITE_OPEN_MAIN_DB) != 0 && name != 0) {
    pthread_mutex_lock(&lock);
    for (i = 0; i < MAX_CELLS; i++) {
      if (cells[i] && strcmp(cells[i]->path, name) == 0) {
        pager->cell = cells[i];
        cells[i]->open_files += 1;
        break;
      }
    }
    pthread_mutex_unlock(&lock);
  }
  pager->methods = &pager_io;
  return SQLITE_OK;
}

static int x_delete(sqlite3_vfs *vfs, const char *name, int sync_dir) { (void)vfs; return base_vfs->xDelete(base_vfs, name, sync_dir); }
static int x_access(sqlite3_vfs *vfs, const char *name, int flags, int *out) { (void)vfs; return base_vfs->xAccess(base_vfs, name, flags, out); }
static int x_full_pathname(sqlite3_vfs *vfs, const char *name, int n, char *out) { (void)vfs; return base_vfs->xFullPathname(base_vfs, name, n, out); }
static void *x_dl_open(sqlite3_vfs *vfs, const char *name) { (void)vfs; return base_vfs->xDlOpen(base_vfs, name); }
static void x_dl_error(sqlite3_vfs *vfs, int n, char *message) { (void)vfs; base_vfs->xDlError(base_vfs, n, message); }
static void (*x_dl_sym(sqlite3_vfs *vfs, void *handle, const char *symbol))(void) { (void)vfs; return base_vfs->xDlSym(base_vfs, handle, symbol); }
static void x_dl_close(sqlite3_vfs *vfs, void *handle) { (void)vfs; base_vfs->xDlClose(base_vfs, handle); }
static int x_randomness(sqlite3_vfs *vfs, int n, char *out) { (void)vfs; return base_vfs->xRandomness(base_vfs, n, out); }
static int x_sleep(sqlite3_vfs *vfs, int microseconds) { (void)vfs; return base_vfs->xSleep(base_vfs, microseconds); }
static int x_current_time(sqlite3_vfs *vfs, double *out) { (void)vfs; return base_vfs->xCurrentTime(base_vfs, out); }
static int x_get_last_error(sqlite3_vfs *vfs, int n, char *out) { (void)vfs; return base_vfs->xGetLastError ? base_vfs->xGetLastError(base_vfs, n, out) : 0; }
static int x_current_time_int64(sqlite3_vfs *vfs, sqlite3_int64 *out) {
  (void)vfs;
  if (base_vfs->iVersion >= 2 && base_vfs->xCurrentTimeInt64) return base_vfs->xCurrentTimeInt64(base_vfs, out);
  {
    double days = 0;
    int rc = base_vfs->xCurrentTime(base_vfs, &days);
    *out = (sqlite3_int64)(days * 86400000.0);
    return rc;
  }
}

/* ---- SQL functions ---------------------------------------------------------- */

static char *spelled(const char *path) {
  char *out = malloc((size_t)base_vfs->mxPathname + 1);
  if (out == 0) return 0;
  if (base_vfs->xFullPathname(base_vfs, path, base_vfs->mxPathname + 1, out) != SQLITE_OK) {
    free(out);
    return 0;
  }
  return out;
}

static int find(const char *path) {
  int i;
  for (i = 0; i < MAX_CELLS; i++)
    if (cells[i] && strcmp(cells[i]->path, path) == 0) return i;
  return -1;
}

static char *copy(const char *text) {
  size_t n = strlen(text) + 1;
  char *out = malloc(n);
  if (out) memcpy(out, text, n);
  return out;
}

static void fn_register(sqlite3_context *context, int argc, sqlite3_value **argv) {
  const char *path = (const char *)sqlite3_value_text(argv[0]);
  const char *socket_path = (const char *)sqlite3_value_text(argv[1]);
  sqlite3_int64 page_size = sqlite3_value_int64(argv[2]);
  char *full;
  Cell *cell;
  int i;
  (void)argc;
  if (path == 0 || socket_path == 0 || page_size < 512 || page_size > 65536 || (page_size & (page_size - 1)) != 0) {
    sqlite3_result_error(context, "cellpager_register(path, socket, page_size)", -1);
    return;
  }
  full = spelled(path);
  cell = calloc(1, sizeof(Cell));
  if (full == 0 || cell == 0) {
    free(full);
    free(cell);
    sqlite3_result_error_nomem(context);
    return;
  }
  cell->path = full;
  cell->socket = copy(socket_path);
  cell->fd = -1;
  cell->page_size = (unsigned)page_size;
  /* Connected now: the executor's sandbox shows the cell's directory, and
   * the socket in it, only while the cell is being opened. */
  if (cell->socket == 0 || dial(cell) != 0) {
    free(cell->socket);
    free(full);
    free(cell);
    sqlite3_result_error(context, "cellpager: the cell's page socket cannot be reached", -1);
    return;
  }
  pthread_mutex_lock(&lock);
  if (find(full) >= 0) {
    pthread_mutex_unlock(&lock);
    close(cell->fd);
    free(cell->socket);
    free(full);
    free(cell);
    sqlite3_result_error(context, "cellpager: the cell is registered already", -1);
    return;
  }
  for (i = 0; i < MAX_CELLS && cells[i]; i++) {
  }
  if (i == MAX_CELLS) {
    pthread_mutex_unlock(&lock);
    close(cell->fd);
    free(cell->socket);
    free(full);
    free(cell);
    sqlite3_result_error(context, "cellpager: too many cells", -1);
    return;
  }
  cells[i] = cell;
  pthread_mutex_unlock(&lock);
  sqlite3_result_int(context, 1);
}

static void fn_unregister(sqlite3_context *context, int argc, sqlite3_value **argv) {
  const char *path = (const char *)sqlite3_value_text(argv[0]);
  char *full = path ? spelled(path) : 0;
  int i;
  (void)argc;
  if (full == 0) {
    sqlite3_result_int(context, 0);
    return;
  }
  pthread_mutex_lock(&lock);
  i = find(full);
  if (i >= 0) {
    Cell *cell = cells[i];
    cells[i] = 0;
    if (cell->open_files > 0) {
      /* Its open files go on asking until they close. */
      cell->retired = 1;
    } else {
      if (cell->fd >= 0) close(cell->fd);
      free(cell->path);
      free(cell->socket);
      free(cell->bits);
      free(cell);
    }
  }
  pthread_mutex_unlock(&lock);
  free(full);
  sqlite3_result_int(context, i >= 0);
}

static void fn_stats(sqlite3_context *context, int argc, sqlite3_value **argv) {
  const char *path = (const char *)sqlite3_value_text(argv[0]);
  char *full = path ? spelled(path) : 0;
  char out[160];
  int i;
  (void)argc;
  if (full == 0) {
    sqlite3_result_null(context);
    return;
  }
  pthread_mutex_lock(&lock);
  i = find(full);
  if (i >= 0)
    snprintf(out, sizeof(out), "{\"asked\":%lld,\"present\":%lld,\"complete\":%d}", (long long)cells[i]->asked, (long long)cells[i]->present, cells[i]->complete);
  pthread_mutex_unlock(&lock);
  free(full);
  if (i >= 0)
    sqlite3_result_text(context, out, -1, SQLITE_TRANSIENT);
  else
    sqlite3_result_null(context);
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_cellpager_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  int rc;
  SQLITE_EXTENSION_INIT2(api);
  (void)error;
  pthread_mutex_lock(&lock);
  if (base_vfs == 0) {
    sqlite3_vfs *found = sqlite3_vfs_find(0);
    if (found == 0) {
      pthread_mutex_unlock(&lock);
      return SQLITE_ERROR;
    }
    memset(&pager_vfs, 0, sizeof(pager_vfs));
    pager_vfs.iVersion = 2;
    pager_vfs.szOsFile = (int)sizeof(PagerFile) + found->szOsFile;
    pager_vfs.mxPathname = found->mxPathname;
    pager_vfs.zName = "cellpager";
    pager_vfs.xOpen = x_open;
    pager_vfs.xDelete = x_delete;
    pager_vfs.xAccess = x_access;
    pager_vfs.xFullPathname = x_full_pathname;
    pager_vfs.xDlOpen = x_dl_open;
    pager_vfs.xDlError = x_dl_error;
    pager_vfs.xDlSym = x_dl_sym;
    pager_vfs.xDlClose = x_dl_close;
    pager_vfs.xRandomness = x_randomness;
    pager_vfs.xSleep = x_sleep;
    pager_vfs.xCurrentTime = x_current_time;
    pager_vfs.xGetLastError = x_get_last_error;
    pager_vfs.xCurrentTimeInt64 = x_current_time_int64;
    base_vfs = found;
    rc = sqlite3_vfs_register(&pager_vfs, 1);
    if (rc != SQLITE_OK) {
      base_vfs = 0;
      pthread_mutex_unlock(&lock);
      return rc;
    }
  }
  pthread_mutex_unlock(&lock);
  rc = sqlite3_create_function(db, "cellpager_register", 3, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, fn_register, 0, 0);
  if (rc == SQLITE_OK) rc = sqlite3_create_function(db, "cellpager_unregister", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, fn_unregister, 0, 0);
  if (rc == SQLITE_OK) rc = sqlite3_create_function(db, "cellpager_stats", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, fn_stats, 0, 0);
  /* The VFS points into this library: it must never be unloaded. */
  return rc == SQLITE_OK ? SQLITE_OK_LOAD_PERMANENTLY : rc;
}
