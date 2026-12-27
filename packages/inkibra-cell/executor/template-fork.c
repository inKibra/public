/*
 * Spike 9: the template's fork loop (template.ts compiles it with bun:ffi's
 * `cc`). It runs no JavaScript between forks: JavaScript in the template
 * could start a JIT worker or the collector, and a thread alive at a fork
 * is missing in the child (it deadlocked a child when it was JavaScript).
 *
 * Reads `fork <slot>` lines on stdin. In each child it returns the slot;
 * in the template it reports `{"t":"forked","slot":"N","pid":P}` on stdout
 * and waits for the next line. It returns -1 at EOF (the host is gone).
 *
 * It includes and links nothing: a node has no C headers and no libc.so to
 * link, so template.ts passes the three functions it calls.
 */

typedef long ssize_t;
typedef unsigned long size_t;
typedef ssize_t (*read_fn)(int fd, void *buf, size_t n);
typedef ssize_t (*write_fn)(int fd, const void *buf, size_t n);
typedef int (*fork_fn)(void);

static char buf[512];
static int len = 0;

static int put_num(char *out, long v) {
  char digits[24];
  int n = 0, i = 0;
  if (v < 0) {
    out[i++] = '-';
    v = -v;
  }
  do {
    digits[n++] = (char)('0' + v % 10);
    v /= 10;
  } while (v != 0);
  while (n > 0) out[i++] = digits[--n];
  return i;
}

static int put_str(char *out, const char *text) {
  int i = 0;
  while (text[i] != 0) {
    out[i] = text[i];
    i++;
  }
  return i;
}

long serve_forks(read_fn read, write_fn write, fork_fn fork) {
  for (;;) {
    int nl = -1;
    int i;
    for (i = 0; i < len; i++) {
      if (buf[i] == '\n') {
        nl = i;
        break;
      }
    }
    if (nl < 0) {
      ssize_t n;
      if (len >= (int)sizeof(buf) - 1) len = 0;
      n = read(0, buf + len, sizeof(buf) - 1 - len);
      if (n <= 0) return -1;
      len += (int)n;
      continue;
    }
    long slot = -1;
    if (nl > 5 && buf[0] == 'f' && buf[1] == 'o' && buf[2] == 'r' && buf[3] == 'k' && buf[4] == ' ') {
      slot = 0;
      for (i = 5; i < nl; i++) {
        if (buf[i] < '0' || buf[i] > '9') {
          slot = -1;
          break;
        }
        slot = slot * 10 + (buf[i] - '0');
      }
    }
    for (i = nl + 1; i < len; i++) buf[i - nl - 1] = buf[i];
    len -= nl + 1;
    if (slot < 0) continue;
    int pid = fork();
    if (pid == 0) {
      len = 0;
      return slot;
    }
    char out[128];
    int o = put_str(out, pid < 0 ? "{\"t\":\"fork-failed\",\"slot\":\"" : "{\"t\":\"forked\",\"slot\":\"");
    o += put_num(out + o, slot);
    o += put_str(out + o, "\",\"pid\":");
    o += put_num(out + o, pid);
    out[o++] = '}';
    out[o++] = '\n';
    write(1, out, o);
  }
}
