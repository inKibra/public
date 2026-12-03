# A mail server's opening, for tests: plain text, then TLS on the same
# connection when the client asks (STARTTLS).
#
# usage: python3 starttls.py PORT KEY CERT     (prints "listening" when ready)
import socket, ssl, sys, threading

port, key, cert = int(sys.argv[1]), sys.argv[2], sys.argv[3]
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(cert, key)

def serve(conn):
    try:
        conn.sendall(b"220 mail.test ESMTP\r\n")
        stream, secure = conn, False
        buffer = b""
        while True:
            chunk = stream.recv(4096)
            if not chunk:
                return
            buffer += chunk
            while b"\r\n" in buffer:
                line, buffer = buffer.split(b"\r\n", 1)
                text = line.decode()
                if text == "STARTTLS" and not secure:
                    stream.sendall(b"220 go ahead\r\n")
                    stream, secure = context.wrap_socket(conn, server_side=True), True
                else:
                    stream.sendall(("250 %s %s\r\n" % ("secure" if secure else "plain", text)).encode())
    except Exception:
        pass
    finally:
        try:
            conn.close()
        except Exception:
            pass

server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("127.0.0.1", port))
server.listen(16)
print("listening", flush=True)
while True:
    conn, _ = server.accept()
    threading.Thread(target=serve, args=(conn,), daemon=True).start()
