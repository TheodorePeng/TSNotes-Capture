import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import uuid

import km


class KMTransportTest(unittest.TestCase):
    def test_discovery_distinguishes_disabled_and_other_front_browser(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(km, "DIRECTORY", Path(tmp) / "km"), \
                patch.object(km, "front_pid", return_value=os.getppid()):
            with self.assertRaisesRegex(ValueError, "尚未建立连接"):
                km.discover_browser(os.getppid())
            server = km.KMServer(self.fail)
            server.start()
            try:
                self.assertEqual(km.discover_browser(os.getppid()), server.path)
                with self.assertRaisesRegex(ValueError, "前台浏览器没有启用"):
                    km.discover_browser(-1)
            finally:
                server.close()

    def test_socket_targets_front_browser_and_dispatches_a_request_once(self):
        requests = []
        with tempfile.TemporaryDirectory() as tmp, patch.object(km, "DIRECTORY", Path(tmp) / "km"), \
                patch.object(km, "front_pid", return_value=os.getppid()):
            def deliver(message):
                requests.append(message)
                server.complete({"requestId": message["requestId"], "code": "saved", "message": "saved"})

            server = km.KMServer(deliver)
            server.start()
            try:
                self.assertEqual(km.exchange(server.path, {"op": "identify", "pid": os.getppid()}, 2), {"front": True})
                request = {"op": "capture", "id": str(uuid.uuid4()), "action": "insertTimestamp",
                           "pid": os.getppid()}
                for mode in ("capture", "capture", "result"):
                    result = km.exchange(server.path, {**request, "op": mode}, 2)
                    self.assertEqual(result["code"], "saved")
                self.assertEqual(len(requests), 1)
                with patch.object(km, "front_pid", return_value=-1):
                    bounced = km.exchange(server.path, {**request, "id": str(uuid.uuid4())}, 2)
                    self.assertEqual(bounced["code"], "unfocused_window")
                self.assertEqual(len(requests), 1)
            finally:
                server.close()
