# Sourced before cargo builds the embeddings helper. ese-build downloads a
# model's files over HTTPS with the platform's TLS (openssl-sys). Where
# OpenSSL's headers are split across a multiarch directory that the
# compiler is not already searching (a toolchain unpacked outside /usr),
# name that directory; on an ordinary install this adds nothing new.
embed_openssl_include="$(pkg-config --variable=includedir openssl 2>/dev/null)/$(cc -print-multiarch 2>/dev/null)"
if [ -f "$embed_openssl_include/openssl/opensslconf.h" ]; then
  export CFLAGS="${CFLAGS:+$CFLAGS }-I$embed_openssl_include"
fi
unset embed_openssl_include
