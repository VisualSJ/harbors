"""Layer 3 zero-egress Python runtime guard.

Loaded automatically via PYTHONPATH when HARBOR_ZERO_EGRESS_LOG is set.
Intercepts socket connections and DNS resolution in Python PTY bridge
processes and any Python subprocesses spawned inside Harbors.
"""

import json
import os
import socket
import time

_LOG_PATH = os.environ.get("HARBOR_ZERO_EGRESS_LOG", "").strip()
_SHOULD_BLOCK = os.environ.get("HARBOR_ZERO_EGRESS_BLOCK", "1") != "0"


def _is_loopback_host(raw_host):
    if raw_host is None:
        return True
    host = str(raw_host).strip().lower()
    if host == "":
        return True
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    if host in ("localhost", "::1", "::ffff:127.0.0.1"):
        return True
    if host.startswith("127."):
        parts = host.split(".")
        if len(parts) == 4 and all(p.isdigit() and 0 <= int(p) <= 255 for p in parts):
            return True
    if host.startswith("::ffff:127."):
        return True
    return False


def _record_violation(kind, host, port="", target=""):
    entry = {
        "runtime": "python",
        "pid": os.getpid(),
        "ppid": os.getppid(),
        "kind": kind,
        "host": str(host),
        "port": str(port),
        "target": str(target or f"{host}:{port}"),
        "ts": int(time.time() * 1000),
    }
    if _LOG_PATH:
        try:
            with open(_LOG_PATH, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry) + "\n")
                fh.flush()
        except OSError:
            pass
    return entry


def _extract_address_host_port(sock, address):
    if getattr(sock, "family", None) == getattr(socket, "AF_UNIX", -1):
        return (None, "", True)
    if isinstance(address, (tuple, list)) and len(address) >= 1:
        host = address[0]
        port = address[1] if len(address) >= 2 else ""
        return (host, port, False)
    return (None, "", True)


if _LOG_PATH:
    _orig_connect = socket.socket.connect
    _orig_connect_ex = socket.socket.connect_ex
    _orig_sendto = socket.socket.sendto
    _orig_create_connection = socket.create_connection
    _orig_getaddrinfo = socket.getaddrinfo
    _orig_gethostbyname = socket.gethostbyname
    _orig_gethostbyname_ex = socket.gethostbyname_ex

    def _patched_connect(self, address):
        host, port, is_unix = _extract_address_host_port(self, address)
        if not is_unix and not _is_loopback_host(host):
            _record_violation("python.socket.connect", host, port)
            if _SHOULD_BLOCK:
                raise PermissionError(f"EGRESS_BLOCKED: python.socket.connect to {host}:{port}")
        return _orig_connect(self, address)

    def _patched_connect_ex(self, address):
        host, port, is_unix = _extract_address_host_port(self, address)
        if not is_unix and not _is_loopback_host(host):
            _record_violation("python.socket.connect_ex", host, port)
            if _SHOULD_BLOCK:
                raise PermissionError(f"EGRESS_BLOCKED: python.socket.connect_ex to {host}:{port}")
        return _orig_connect_ex(self, address)

    def _patched_sendto(self, data, *args):
        if args:
            address = args[-1]
            host, port, is_unix = _extract_address_host_port(self, address)
            if not is_unix and not _is_loopback_host(host):
                _record_violation("python.socket.sendto", host, port)
                if _SHOULD_BLOCK:
                    raise PermissionError(f"EGRESS_BLOCKED: python.socket.sendto to {host}:{port}")
        return _orig_sendto(self, data, *args)

    def _patched_create_connection(address, *args, **kwargs):
        if isinstance(address, (tuple, list)) and len(address) >= 1:
            host = address[0]
            port = address[1] if len(address) >= 2 else ""
            if not _is_loopback_host(host):
                _record_violation("python.socket.create_connection", host, port)
                if _SHOULD_BLOCK:
                    raise PermissionError(
                        f"EGRESS_BLOCKED: python.socket.create_connection to {host}:{port}"
                    )
        return _orig_create_connection(address, *args, **kwargs)

    def _patched_getaddrinfo(host, port, *args, **kwargs):
        if not _is_loopback_host(host):
            _record_violation("python.socket.getaddrinfo", host, port)
            if _SHOULD_BLOCK:
                raise PermissionError(f"EGRESS_BLOCKED: python.socket.getaddrinfo to {host}:{port}")
        return _orig_getaddrinfo(host, port, *args, **kwargs)

    def _patched_gethostbyname(hostname):
        if not _is_loopback_host(hostname):
            _record_violation("python.socket.gethostbyname", hostname, "")
            if _SHOULD_BLOCK:
                raise PermissionError(f"EGRESS_BLOCKED: python.socket.gethostbyname to {hostname}")
        return _orig_gethostbyname(hostname)

    def _patched_gethostbyname_ex(hostname):
        if not _is_loopback_host(hostname):
            _record_violation("python.socket.gethostbyname_ex", hostname, "")
            if _SHOULD_BLOCK:
                raise PermissionError(f"EGRESS_BLOCKED: python.socket.gethostbyname_ex to {hostname}")
        return _orig_gethostbyname_ex(hostname)

    socket.socket.connect = _patched_connect
    socket.socket.connect_ex = _patched_connect_ex
    socket.socket.sendto = _patched_sendto
    socket.create_connection = _patched_create_connection
    socket.getaddrinfo = _patched_getaddrinfo
    socket.gethostbyname = _patched_gethostbyname
    socket.gethostbyname_ex = _patched_gethostbyname_ex
