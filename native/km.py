"""Local Keyboard Maestro transport. Run this file as the KM command client."""

import argparse
from collections import OrderedDict
import json
import os
from pathlib import Path
import queue
import re
import socket
import stat
import subprocess
import threading
import time
import uuid


ACTIONS = ("status", "insertTimestamp", "captureScreenshot")
DIRECTORY = Path.home() / ".tsnotes-km"


def socket_directory():
    DIRECTORY.mkdir(mode=0o700, exist_ok=True)
    info = DIRECTORY.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("TSNotes KM socket directory must be private to the current user.")
    return DIRECTORY


def front_pid():
    application = subprocess.check_output(["/usr/bin/lsappinfo", "front"], text=True, timeout=2).strip()
    info = subprocess.check_output(["/usr/bin/lsappinfo", "info", "-only", "pid", application],
                                   text=True, timeout=2)
    return int(re.search(r"\bpid\s*=\s*(\d+)", info)[1])


def ancestors(pid):
    while pid > 1:
        yield pid
        parent = subprocess.check_output(["/bin/ps", "-p", str(pid), "-o", "ppid="],
                                         text=True, timeout=2).strip()
        pid = int(parent) if parent else 0


def read(stream):
    line = stream.readline(8193)
    if not line or len(line) > 8192:
        raise ValueError("Invalid TSNotes KM message.")
    return json.loads(line)


def send(stream, value):
    stream.write(json.dumps(value, ensure_ascii=True).encode() + b"\n")
    stream.flush()


def problem(code, message):
    return {"code": code, "message": message}


class KMServer:
    def __init__(self, deliver):
        self.deliver = deliver
        self.results = OrderedDict()
        self.pending = {}
        self.guard = threading.Lock()
        self.path = None

    def start(self):
        if self.path:
            return
        path = socket_directory() / f"{os.getpid()}.sock"
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            server.bind(str(path))
            path.chmod(0o600)
            server.listen(8)
        except Exception:
            server.close()
            raise
        self.path = path
        self.server = server
        self.browser_ancestors = set(ancestors(os.getppid()))
        threading.Thread(target=self.serve, daemon=True).start()

    def close(self):
        if self.path:
            self.server.close()
            self.path.unlink(missing_ok=True)

    def serve(self):
        while True:
            try:
                peer, _ = self.server.accept()
            except OSError:
                return
            threading.Thread(target=self.reply, args=(peer,), daemon=True).start()

    def reply(self, peer):
        with peer:
            try:
                peer.settimeout(32)
                with peer.makefile("rwb") as stream:
                    request = read(stream)
                    send(stream, self.handle(request))
            except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
                return

    def handle(self, request):
        pid = request.get("pid")
        if request.get("op") == "identify":
            return {"front": pid in self.browser_ancestors and front_pid() == pid}
        request_id = str(uuid.UUID(request["id"]))
        with self.guard:
            if request_id in self.results:
                return self.results[request_id]
            if request.get("op") == "result" or request_id in self.pending:
                return problem("unknown", "保存结果待确认，请先查看当前视频的笔记。")
            if pid not in self.browser_ancestors or front_pid() != pid:
                return problem("unfocused_window", "请将目标视频所在的浏览器切到前台。")
            action = request.get("action")
            if action not in ACTIONS or len(self.pending) >= 8:
                return problem("invalid_request", "KM 采集请求无效或过于频繁。")
            response = queue.Queue(maxsize=1)
            self.pending[request_id] = response
        try:
            self.deliver({"km": "request", "requestId": request_id, "action": action,
                          "expires": int((time.time() + 25) * 1000)})
        except OSError:
            self.complete({"requestId": request_id, **problem("unknown", "浏览器连接已断开，请先核对笔记。")})
        try:
            return response.get(timeout=28)
        except queue.Empty:
            # Keep the request identifiable until the extension responds or the process exits.
            return problem("unknown", "保存结果待确认，请先查看当前视频的笔记。")

    def complete(self, request):
        with self.guard:
            response = self.pending.pop(request.get("requestId"), None)
            if response is None:
                return
            value = {"code": str(request.get("code", "unknown"))[:64],
                     "message": str(request.get("message", ""))[:200]}
            self.results[request["requestId"]] = value
            while len(self.results) > 128:
                self.results.popitem(last=False)
            response.put_nowait(value)


def exchange(path, request, timeout):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(timeout)
        connection.connect(str(path))
        with connection.makefile("rwb") as stream:
            send(stream, request)
            return read(stream)


def discover_browser(pid):
    responding = 0
    targets = []
    for path in socket_directory().glob("*.sock"):
        try:
            info = path.lstat()
            if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                continue
            info = exchange(path, {"op": "identify", "pid": pid}, 2)
        except (OSError, ValueError):
            continue
        responding += 1
        if info.get("front"):
            targets.append(path)
    if not responding:
        raise ValueError("KM 采集尚未建立连接。请在当前浏览器打开 TSNotes Capture → 锁形图标 → KM 采集设置，为视频所在网站点「启用 KM」。")
    if not targets:
        raise ValueError("当前前台浏览器没有启用 KM 连接。请在这个浏览器的 TSNotes Capture 中启用该网站的 KM 采集。")
    if len(targets) > 1:
        raise ValueError("前台浏览器有多个配置文件启用了 KM。请只保留当前使用的配置文件，或在其他配置文件停用 KM。")
    return targets[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=ACTIONS)
    parser.add_argument("--request-id", type=uuid.UUID, default=uuid.uuid4())
    parser.add_argument("--result", action="store_true")
    args = parser.parse_args()
    try:
        pid = front_pid()
        target = discover_browser(pid)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, str(error) + "\n")
    request = {"op": "result" if args.result else "capture", "id": str(args.request_id), "action": args.action, "pid": pid}
    try:
        value = exchange(target, request, 31)
    except (OSError, ValueError):
        try:
            value = exchange(target, {**request, "op": "result"}, 2)
        except (OSError, ValueError):
            value = problem("unknown", "保存结果待确认，请先查看当前视频的笔记。")
    if value["code"] not in ("saved", "ready"):
        suffix = f" 请求编号 {args.request_id}" if value["code"] == "unknown" else ""
        parser.exit(1, value["message"] + suffix + "\n")
    print(value["message"])


if __name__ == "__main__":
    main()
