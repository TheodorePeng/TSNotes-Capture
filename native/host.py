#!/usr/bin/env python3
"""Chrome Native Messaging entry point for the local TSNotes library."""

import itertools
import json
import logging
import struct
import subprocess
import sys
import threading

from km import KMServer
from pathlib import Path

from library import Library, LibraryError, json_bytes


MAX_REQUEST = 32 * 1024 * 1024
# Native Messaging caps each message from a host at 1 MiB.
REPLY_CHUNK = 256 * 1024


def receive(stream):
    prefix = stream.read(4)
    if not prefix:
        return None
    if len(prefix) != 4:
        raise EOFError("Incomplete message length.")
    length = struct.unpack("=I", prefix)[0]
    if length == 0 or length > MAX_REQUEST:
        raise ValueError("Invalid message length.")
    payload = stream.read(length)
    if len(payload) != length:
        raise EOFError("Incomplete message body.")
    request = json.loads(payload)
    if not isinstance(request, dict):
        raise ValueError("Expected a request object.")
    return request


def send(stream, request_id, reply):
    data = json.dumps(reply, ensure_ascii=True, separators=(",", ":"))
    for offset in range(0, len(data), REPLY_CHUNK):
        chunk = data[offset:offset + REPLY_CHUNK]
        # Embed raw JSON in the inner string; the client joins and parses it.
        message = json_bytes({
            "id": request_id,
            "part": offset // REPLY_CHUNK,
            "last": offset + REPLY_CHUNK >= len(data),
            "chunk": chunk,
        })
        stream.write(struct.pack("=I", len(message)))
        stream.write(message)
        stream.flush()


def choose_folder():
    script = '''
try
    return POSIX path of (choose folder with prompt "选择 TSNotes Capture 共享资料库文件夹")
on error number -128
    return ""
end try
'''
    try:
        result = subprocess.run(["/usr/bin/osascript", "-e", script],
                                capture_output=True, text=True, timeout=180, check=True)
    except (OSError, subprocess.SubprocessError) as error:
        raise LibraryError("无法打开 macOS 文件夹选择器。") from error
    chosen = result.stdout.rstrip("\n")
    return str(Path(chosen).resolve(strict=True)) if chosen else None


class Connection:
    def __init__(self):
        self.library = None
        self.leases = itertools.count(1)
        self.lease = None

    def close(self):
        self.lease = None
        if self.library is not None:
            self.library.release()

    def dispatch(self, request):
        op = request.get("op")
        if op == "chooseFolder":
            return choose_folder()
        if op == "open":
            if self.lease is not None:
                raise LibraryError("Release write access before switching libraries.")
            path = Path(request["path"]).expanduser()
            if not path.is_absolute():
                raise LibraryError("Choose an absolute library path.")
            library = Library(path, initialize=request.get("initialize") is True)
            if request.get("libraryId") not in (None, library.identity):
                raise LibraryError("The library ID at this path has changed.")
            self.library = library
            return {"id": library.identity, "path": str(library.root)}
        if self.library is None:
            raise LibraryError("Open the library first.")
        if op == "acquire":
            if self.lease is None and self.library.acquire():
                self.lease = next(self.leases)
            return {"lease": self.lease, "writable": self.lease is not None}
        if op == "get":
            return self.library.get(request["key"])
        if op == "list":
            return self.library.list(with_counts=request.get("withCounts") is True)
        if op == "imageKeys":
            return self.library.images(request["key"], keys_only=True)
        if op == "images":
            return self.library.images(request["key"], request.get("ids"))
        if op == "previewCleanup":
            return self.library.cleanup(set(request["protected"]))
        if self.lease is None or type(request.get("lease")) is not int or request["lease"] != self.lease:
            raise LibraryError("Write access has expired.")
        if op == "release":
            self.close()
            return True
        if op == "remove":
            self.library.remove(request["key"], request["revision"])
            return True
        if op == "cleanup":
            return self.library.cleanup(set(request["protected"]), set(request["ids"]))
        if op == "save":
            self.library.save(request["draft"], request["revision"], request.get("image"))
            return True
        raise LibraryError("Unsupported library operation.")


def main():
    connection = Connection()
    output_lock = threading.Lock()

    def deliver(message):
        payload = json_bytes(message)
        with output_lock:
            sys.stdout.buffer.write(struct.pack("=I", len(payload)) + payload)
            sys.stdout.buffer.flush()

    km = KMServer(deliver)
    try:
        while (request := receive(sys.stdin.buffer)) is not None:
            if request.get("km") == "listen":
                try:
                    km.start()
                    deliver({"km": "ready"})
                except (OSError, ValueError, subprocess.SubprocessError):
                    deliver({"km": "error", "message": "无法启动本机 KM 通道。"})
                continue
            if request.get("km") == "result":
                km.complete(request)
                continue
            request_id = request.get("id")
            if type(request_id) is not int:
                raise ValueError("Missing request ID.")
            try:
                reply = {"ok": True, "value": connection.dispatch(request)}
            except (LibraryError, KeyError, TypeError, ValueError) as error:
                reply = {"ok": False, "error": str(error)}
            except OSError:
                logging.error("Library filesystem operation failed.")
                reply = {"ok": False, "error": "The library could not be read or written.",
                         "code": "unknown" if request.get("op") == "save" else "storage_failed"}
            with output_lock:
                send(sys.stdout.buffer, request_id, reply)
    except (EOFError, BrokenPipeError, ValueError):
        return
    finally:
        km.close()
        connection.close()


if __name__ == "__main__":
    main()
