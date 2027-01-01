import base64
from contextlib import contextmanager
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from library import Library, LibraryError, json_bytes, replace_file


@contextmanager
def host():
    process = subprocess.Popen(
        [sys.executable, "-B", str(Path(__file__).with_name("host.py"))],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    try:
        yield process
    finally:
        if process.poll() is None:
            process.kill()
        process.communicate(timeout=5)


def request(process, operation, **fields):
    body = json_bytes({"id": 1, "op": operation, **fields})
    process.stdin.write(struct.pack("=I", len(body)) + body)
    process.stdin.flush()
    chunks = []
    while True:
        header = process.stdout.read(4)
        if not header:
            raise AssertionError("Native connection closed unexpectedly.")
        frame_size = struct.unpack("=I", header)[0]
        if frame_size > 1024 * 1024:
            raise AssertionError("A reply exceeds the native messaging limit.")
        frame = json.loads(process.stdout.read(frame_size))
        if frame["id"] != 1 or frame["part"] != len(chunks):
            raise AssertionError("Incorrect reply routing or order.")
        chunks.append(frame["chunk"])
        if frame["last"]:
            return json.loads("".join(chunks))


class LibraryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="视频 笔记 ")
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)
        self.draft = {"key": "youtube:fixture", "text": "- 测试", "revision": 1,
                      "url": "https://www.youtube.com/watch?v=fixture", "title": "测试",
                      "updated": 1}
        self.image = {"id": "abcd.webp", "key": self.draft["key"],
                      "ms": 1234, "base64": base64.b64encode(b"RIFF0000WEBP").decode()}

    def test_two_connections_handoff_after_crash_and_chunked_image_reply(self):
        self.image["base64"] = base64.b64encode(b"RIFF0000WEBP" + bytes(850_000)).decode()
        with host() as first, host() as second:
            info = request(first, "open", path=str(self.path), initialize=True)["value"]
            self.assertTrue(request(second, "open", path=str(self.path), libraryId=info["id"])["ok"])
            lease = request(first, "acquire")["value"]["lease"]
            self.assertTrue(request(first, "save", lease=lease, revision=0, draft=self.draft, image=self.image)["ok"])
            self.assertFalse(request(second, "acquire")["value"]["writable"])
            self.assertFalse(request(second, "save", revision=0, draft=self.draft, lease=lease)["ok"])
            self.assertEqual(request(second, "get", key=self.draft["key"])["value"], self.draft)
            self.assertEqual(request(second, "images", key=self.draft["key"])["value"][0]["base64"], self.image["base64"])
            first.kill()
            first.wait(timeout=5)
            second_lease = request(second, "acquire")["value"]["lease"]
            updated = {**self.draft, "text": "- 继续", "revision": 2}
            self.assertFalse(request(second, "save", lease=second_lease, revision=0, draft=updated)["ok"])
            self.assertTrue(request(second, "save", lease=second_lease, revision=1, draft=updated)["ok"])
            self.assertTrue(request(second, "release", lease=second_lease)["ok"])
            self.assertFalse(request(second, "save", lease=second_lease, revision=1, draft=updated)["ok"])
        with host() as reopened:
            self.assertTrue(request(reopened, "open", path=str(self.path), libraryId=info["id"])["ok"])
            self.assertEqual(request(reopened, "get", key=updated["key"])["value"], updated)

    def test_history_counts_track_current_attachments_across_connections(self):
        with host() as writer, host() as reader:
            info = request(writer, "open", path=str(self.path), initialize=True)["value"]
            self.assertTrue(request(reader, "open", path=str(self.path), libraryId=info["id"])["ok"])
            lease = request(writer, "acquire")["value"]["lease"]
            draft = {**self.draft, "text": "- ![[abcd.webp]] ![[abcd.webp]] ![[fedc.webp]] ![[ABCD.webp]]"}
            self.assertTrue(request(writer, "save", lease=lease, revision=0, draft=draft, image=self.image)["ok"])
            self.assertEqual(request(reader, "list")["value"], [draft])
            self.assertEqual(request(reader, "list", withCounts=True)["value"], [{**draft, "imageCount": 1}])
            self.assertEqual(request(reader, "images", key=draft["key"], ids=["missing.webp"])["value"], [])
            images = request(reader, "images", key=draft["key"], ids=["abcd.webp", "abcd.webp"])["value"]
            self.assertEqual([image["base64"] for image in images], [self.image["base64"]])
            updated = {**draft, "revision": 2, "text": "- 无引用"}
            self.assertTrue(request(writer, "save", lease=lease, revision=1, draft=updated)["ok"])
            self.assertEqual(request(reader, "list", withCounts=True)["value"], [{**updated, "imageCount": 0}])

    def test_interrupted_transaction_is_completed_by_next_writer(self):
        library = Library(self.path, initialize=True)
        self.addCleanup(library.release)
        self.assertTrue(library.acquire())
        def interrupt(path, data):
            if path.name == "metadata.json":
                raise OSError("simulated write interruption")
            replace_file(path, data)
        with patch("library.replace_file", side_effect=interrupt):
            with self.assertRaises(OSError):
                library.save(self.draft, 0, self.image)
        library.release()
        other = Library(self.path)
        self.addCleanup(other.release)
        with self.assertRaises(LibraryError):
            other.get(self.draft["key"])
        self.assertTrue(other.acquire())
        self.assertEqual(other.get(self.draft["key"]), self.draft)
        self.assertEqual(other.images(self.draft["key"])[0]["ms"], self.image["ms"])

    def test_cleanup_rechecks_references_and_delete_preserves_unknown_files(self):
        library = Library(self.path, initialize=True)
        self.addCleanup(library.release)
        self.assertTrue(library.acquire())
        library.save(self.draft, 0, self.image)
        self.assertEqual(library.cleanup({self.draft["key"]})["ids"], [])
        self.assertEqual(library.cleanup(set())["ids"], [self.image["id"]])
        library.save({**self.draft, "text": "- ![[abcd.webp]]", "revision": 2}, 1)
        self.assertEqual(library.cleanup(set(), {self.image["id"]})["ids"], [])
        directory = library._directory(self.draft["key"])
        user_file = directory / "unmanaged.txt"
        user_file.write_text("Keep this")
        with self.assertRaises(LibraryError):
            library.remove(self.draft["key"], 2)
        self.assertEqual(user_file.read_text(), "Keep this")
        user_file.unlink()
        library.remove(self.draft["key"], 2)
        self.assertIsNone(library.get(self.draft["key"]))
        self.assertFalse(directory.exists())


if __name__ == "__main__":
    unittest.main()
