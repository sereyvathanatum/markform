#!/usr/bin/env python3
"""Run the Markform editor with a kernel-enforced loopback-only listener."""

import argparse
import ctypes
import errno
import os
from pathlib import Path
import shutil
import socket
import stat
import sys


def block_network_syscalls():
    libseccomp = ctypes.CDLL("libseccomp.so.2")
    libseccomp.seccomp_init.argtypes = [ctypes.c_uint32]
    libseccomp.seccomp_init.restype = ctypes.c_void_p
    libseccomp.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    libseccomp.seccomp_rule_add_array.argtypes = [
        ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p
    ]
    libseccomp.seccomp_load.argtypes = [ctypes.c_void_p]
    libseccomp.seccomp_release.argtypes = [ctypes.c_void_p]
    libseccomp.seccomp_release.restype = None

    allow = 0x7FFF0000  # SCMP_ACT_ALLOW
    deny = 0x00050000 | errno.EPERM  # SCMP_ACT_ERRNO(EPERM)
    context = libseccomp.seccomp_init(allow)
    if not context:
        raise RuntimeError("Could not initialize seccomp")

    try:
        # The editor can accept and reply on its one inherited listener.
        # Block new sockets, ancillary FD receipt, and async socket operations.
        blocked = (
            b"socket", b"connect", b"bind", b"sendto", b"sendmsg", b"sendmmsg",
            b"recvmsg", b"recvmmsg", b"pidfd_getfd", b"io_uring_setup",
        )
        for name in blocked:
            number = libseccomp.seccomp_syscall_resolve_name(name)
            if number < 0 or libseccomp.seccomp_rule_add_array(context, deny, number, 0, None) != 0:
                raise RuntimeError(f"Could not block {name.decode()}")
        if libseccomp.seccomp_load(context) != 0:
            raise RuntimeError("Could not load the seccomp filter")
    finally:
        libseccomp.seccomp_release(context)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("form", help="Markdown file to serve")
    parser.add_argument("-p", "--port", type=int, default=3344, help="Loopback port (default: 3344)")
    args = parser.parse_args()

    if sys.platform != "linux":
        parser.exit(1, "The offline launcher requires Linux and libseccomp.\n")
    if not 0 <= args.port <= 65535:
        parser.error("port must be between 0 and 65535")

    cli = Path(__file__).resolve().parents[1] / "packages" / "markform" / "dist" / "bin.mjs"
    node = shutil.which("node")
    if not node or not cli.is_file():
        parser.exit(1, "Node.js and a built Markform CLI are required. Run pnpm build first.\n")

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", args.port))
        listener.listen()
        fd = listener.fileno()
        for std_fd in (0, 1, 2):
            if stat.S_ISSOCK(os.fstat(std_fd).st_mode):
                raise RuntimeError("Standard streams must not be sockets")
        for open_fd in map(int, os.listdir("/proc/self/fd")):
            if open_fd > 2 and open_fd != fd:
                try:
                    os.close(open_fd)
                except OSError as error:
                    if error.errno != errno.EBADF:
                        raise
        os.set_inheritable(fd, True)
        block_network_syscalls()

        env = {"MARKFORM_LOOPBACK_FD": str(fd)}
        for name in ("LANG", "LC_ALL", "NO_COLOR", "TERM"):
            if name in os.environ:
                env[name] = os.environ[name]
        os.execve(node, [node, str(cli), "serve", "--", args.form], env)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError) as error:
        sys.exit(f"Offline launcher: {error}")
