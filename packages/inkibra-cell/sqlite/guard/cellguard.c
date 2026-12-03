/*
 * Copyright 2026 inKibra. Apache-2.0 license.
 * The authorizer policy is derived from celld's `authorize_sql`
 * (crates/celld/storage.rs), Copyright 2026 Deno Land Inc., Apache-2.0.
 *
 * cellguard: the SQLite policy for a Bun cell executor's connection.
 *
 * bun:sqlite exposes neither sqlite3_set_authorizer nor sqlite3_txn_state.
 * The executor's trusted shim loads this extension into its connection once,
 * before application code runs; the authorizer then denies load_extension, so
 * nothing can load another extension or replace this one.
 *
 * 1. An authorizer ported from celld's `authorize_sql`
 *    (crates/celld/storage.rs), with these deliberate differences:
 *    - transactions and savepoints are allowed: bun:sqlite's db.transaction()
 *      is the cell's grouping API (celld's API has transactionSync instead);
 *    - sqlite_version() and sqlite_source_id() are allowed;
 *    - the virtual-table modules allowed are fts5 and fts5vocab, and vec0
 *      on a connection that loaded sqlite-vec (libcellvec) before the
 *      guard: the shim does so for a cell type that asks for it
 *      (`CellOptions.sqliteVec`). celld allows vec0 behind its own flag.
 *    Reserved: capture's control tables, and (spike 8, as celld does)
 *    every `_cf_` name: the runtime's own tables (`_cf_ALARM`, `_cf_WAKE`,
 *    `_cf_KV`), which application SQL must not read or forge.
 * 2. cell_txn_state(): sqlite3_txn_state(db, "main") as an SQL function (0
 *    none, 1 read, 2 write). The output gate refuses to publish while the
 *    connection is in autocommit with a write transaction open, which is an
 *    unfinished RETURNING cursor (celld: ensure_no_unfinished_write_cursor).
 * 3. The runtime's bypass (spike 8). The shim reaches `_cf_` tables through
 *    the same connection, so the guard has a privileged mode only the shim
 *    can enter: right after loading, before application code runs, the shim
 *    claims the connection with a secret token (cellguard_claim, once per
 *    connection); cellguard_runtime(token, on) then turns the bypass of the
 *    `_cf_` reservation on and off. The token lives only in the shim's
 *    closure. The bypass never lifts the other rules (load_extension,
 *    ATTACH, pragmas, capture's tables).
 */
#include "sqlite3ext.h"
SQLITE_EXTENSION_INIT1

#include <stdlib.h>
#include <string.h>
#include <strings.h>

static int same(const char *a, const char *b) { return a && strcasecmp(a, b) == 0; }

/* Capture's control tables (celld_ltx::db::is_control_table). */
static int reserved(const char *name) {
  return same(name, "_litestream_seq") || same(name, "_litestream_lock");
}

/* The runtime's tables (celld's `_cf_` prefix). */
static int runtime_reserved(const char *name) { return name && strncasecmp(name, "_cf_", 4) == 0; }

#define TOKEN_MAX 128
/* One per connection: the runtime's claim and whether its bypass is on. */
typedef struct {
  int claimed;
  int bypass;
  /* sqlite-vec was loaded before the guard: vec0 is allowed. */
  int vec;
  size_t token_len;
  unsigned char token[TOKEN_MAX];
} guard_state;

static int token_matches(const guard_state *st, const unsigned char *token, size_t n) {
  if (!st->claimed || n != st->token_len) return 0;
  unsigned char diff = 0;
  for (size_t i = 0; i < n; i++) diff |= st->token[i] ^ token[i];
  return diff == 0;
}

static void claim(sqlite3_context *context, int argc, sqlite3_value **argv) {
  (void)argc;
  guard_state *st = sqlite3_user_data(context);
  const unsigned char *token = sqlite3_value_text(argv[0]);
  int n = sqlite3_value_bytes(argv[0]);
  if (st->claimed) {
    sqlite3_result_error(context, "cellguard: the connection is already claimed", -1);
    return;
  }
  if (token == 0 || n < 16 || n > TOKEN_MAX) {
    sqlite3_result_error(context, "cellguard: a claim needs a token of 16 to 128 bytes", -1);
    return;
  }
  memcpy(st->token, token, (size_t)n);
  st->token_len = (size_t)n;
  st->claimed = 1;
  sqlite3_result_int(context, 1);
}

static void runtime(sqlite3_context *context, int argc, sqlite3_value **argv) {
  (void)argc;
  guard_state *st = sqlite3_user_data(context);
  const unsigned char *token = sqlite3_value_text(argv[0]);
  int n = sqlite3_value_bytes(argv[0]);
  if (token == 0 || !token_matches(st, token, (size_t)n)) {
    sqlite3_result_error(context, "cellguard: not the runtime", -1);
    return;
  }
  st->bypass = sqlite3_value_int(argv[1]) != 0;
  sqlite3_result_int(context, st->bypass);
}

static int valid_boolean(const char *value) {
  static const char *const words[] = {"true", "false", "yes", "no", "on", "off", "1", "0"};
  char buf[16];
  size_t n = strlen(value);
  while (n > 0 && (value[0] == ' ' || value[0] == '\t')) value++, n--;
  while (n > 0 && (value[n - 1] == ' ' || value[n - 1] == '\t')) n--;
  if (n >= 2 && (value[0] == '\'' || value[0] == '"') && value[n - 1] == value[0]) value++, n -= 2;
  if (n == 0 || n >= sizeof buf) return 0;
  memcpy(buf, value, n);
  buf[n] = 0;
  for (size_t i = 0; i < sizeof words / sizeof words[0]; i++)
    if (strcasecmp(buf, words[i]) == 0) return 1;
  return 0;
}

static int valid_i32(const char *value) {
  char *end;
  long long n = strtoll(value, &end, 0);
  return *value && *end == 0 && n >= -2147483648LL && n <= 2147483647LL;
}

static int valid_u32(const char *value) {
  char *end;
  unsigned long long n = strtoull(value, &end, 10);
  return *value && *value != '-' && *end == 0 && n <= 4294967295ULL;
}

/* celld's `allowed_sql_pragma`. */
static int allowed_pragma(const char *name, const char *value) {
  if (same(name, "data_version") || same(name, "table_list") || same(name, "schema_version"))
    return value == 0;
  /* inKibra Cell: the database's size, read only (Durable Object SQL's
   * `databaseSize`, D1's `size_after`). celld reads these outside its
   * authorizer; here the cell's own code does. */
  if (same(name, "page_count") || same(name, "page_size") || same(name, "freelist_count"))
    return value == 0;
  if (same(name, "case_sensitive_like") || same(name, "foreign_keys") ||
      same(name, "defer_foreign_keys") || same(name, "ignore_check_constraints") ||
      same(name, "legacy_alter_table") || same(name, "recursive_triggers") ||
      same(name, "reverse_unordered_selects"))
    return value == 0 || valid_boolean(value);
  if (same(name, "table_info") || same(name, "table_xinfo") || same(name, "foreign_key_list") ||
      same(name, "index_info") || same(name, "index_list") || same(name, "index_xinfo"))
    return value != 0 && !reserved(value);
  if (same(name, "foreign_key_check")) return value == 0 || !reserved(value);
  if (same(name, "quick_check")) return value == 0 || valid_u32(value) || !reserved(value);
  if (same(name, "optimize")) return value == 0 || valid_i32(value);
  return 0;
}

static int authorize(void *user, int action, const char *a1, const char *a2, const char *database,
                     const char *accessor) {
  const guard_state *st = user;
  switch (action) {
    /* ATTACH also blocks VACUUM and VACUUM INTO, which attach internally. */
    case SQLITE_ATTACH:
    case SQLITE_DETACH:
    case SQLITE_CREATE_TEMP_INDEX:
    case SQLITE_CREATE_TEMP_TABLE:
    case SQLITE_CREATE_TEMP_TRIGGER:
    case SQLITE_CREATE_TEMP_VIEW:
    case SQLITE_DROP_TEMP_INDEX:
    case SQLITE_DROP_TEMP_TABLE:
    case SQLITE_DROP_TEMP_TRIGGER:
    case SQLITE_DROP_TEMP_VIEW:
      return SQLITE_DENY;
    case SQLITE_PRAGMA:
      if (!st->bypass && runtime_reserved(a2)) return SQLITE_DENY;
      return allowed_pragma(a1, a2) ? SQLITE_OK : SQLITE_DENY;
    case SQLITE_CREATE_VTABLE:
      /* a1 is the table, a2 the module: a module runs native code. */
      if (!same(a2, "fts5") && !same(a2, "fts5vocab") && !(st->vec && same(a2, "vec0")))
        return SQLITE_DENY;
      break;
    case SQLITE_FUNCTION:
      if (same(a2, "load_extension")) return SQLITE_DENY;
      return SQLITE_OK;
    case SQLITE_ANALYZE:
      /* As celld and workerd: ANALYZE writes index names and counts, not rows. */
      return SQLITE_OK;
    default:
      break;
  }
  if (reserved(a1) || reserved(a2) || reserved(database) || reserved(accessor)) return SQLITE_DENY;
  if (!st->bypass && (runtime_reserved(a1) || runtime_reserved(a2) || runtime_reserved(accessor)))
    return SQLITE_DENY;
  return SQLITE_OK;
}

static void txn_state(sqlite3_context *context, int argc, sqlite3_value **argv) {
  (void)argc;
  (void)argv;
  sqlite3_result_int(context, sqlite3_txn_state(sqlite3_context_db_handle(context), "main"));
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_cellguard_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  SQLITE_EXTENSION_INIT2(api);
  (void)error;
  int rc = sqlite3_create_function(db, "cell_txn_state", 0, SQLITE_UTF8, 0, txn_state, 0, 0);
  if (rc != SQLITE_OK) return rc;
  guard_state *st = sqlite3_malloc(sizeof *st);
  if (st == 0) return SQLITE_NOMEM;
  memset(st, 0, sizeof *st);
  /* Whether sqlite-vec is on the connection, before the authorizer goes
   * in: after it, nothing can load an extension, so the answer holds. */
  sqlite3_stmt *probe = 0;
  if (sqlite3_prepare_v2(db, "SELECT vec_version()", -1, &probe, 0) == SQLITE_OK) st->vec = 1;
  sqlite3_finalize(probe);
  /* The connection owns the state: freed when cellguard_claim is dropped. */
  rc = sqlite3_create_function_v2(db, "cellguard_claim", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY, st, claim, 0, 0,
                                  sqlite3_free);
  if (rc != SQLITE_OK) return rc;
  rc = sqlite3_create_function(db, "cellguard_runtime", 2, SQLITE_UTF8 | SQLITE_DIRECTONLY, st, runtime, 0, 0);
  if (rc != SQLITE_OK) return rc;
  return sqlite3_set_authorizer(db, authorize, st);
}
