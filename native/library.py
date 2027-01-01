"""Disk storage for TSNotes Capture. Callers share one writer per library."""

import base64
import errno
import fcntl
import hashlib
import json
import os
from contextlib import contextmanager
from pathlib import Path
import re
import shutil
import tempfile
import uuid


class LibraryError(Exception):
    pass


IMAGE_NAME = re.compile(r"[a-f0-9-]+\.webp", re.ASCII)


def checked(path):
    if path.is_symlink():
        raise LibraryError("Symbolic links are not supported inside the library.")
    return path


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        try:
            os.fsync(fd)
        except OSError as error:
            if error.errno != errno.EINVAL:
                raise
    finally:
        os.close(fd)


def replace_file(path, data):
    checked(path)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".tsnotes-", delete=False) as output:
        temp = Path(output.name)
        try:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
            output.close()
            os.replace(temp, path)
            sync_directory(path.parent)
        finally:
            temp.unlink(missing_ok=True)


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class Library:
    def __init__(self, path, *, initialize=False):
        self.root = Path(path).expanduser().resolve(strict=True)
        self.header = checked(self.root / "library.json")
        self.drafts = checked(self.root / "drafts")
        self.writer = None
        if not self.header.exists():
            if not initialize or any(path.name != ".state.lock" for path in self.root.iterdir()):
                raise LibraryError("选择一个现有资料库或空文件夹。")
            with checked(self.root / ".state.lock").open("a+b") as state:
                fcntl.flock(state, fcntl.LOCK_EX)
                if not self.header.exists():
                    if any(path.name != ".state.lock" for path in self.root.iterdir()):
                        raise LibraryError("所选文件夹不是空文件夹。")
                    replace_file(self.header, json_bytes({"schemaVersion": 1, "id": str(uuid.uuid4())}))
        self.identity = self.read_identity()

    def read_identity(self):
        header = json.loads(checked(self.header).read_bytes())
        if type(header.get("schemaVersion")) is not int or header["schemaVersion"] != 1:
            raise LibraryError("Unsupported library format.")
        return str(uuid.UUID(header["id"]))

    def acquire(self):
        if self.writer is not None:
            return True
        stream = checked(self.root / ".writer.lock").open("a+b")
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            stream.close()
            return False
        except BaseException:
            stream.close()
            raise
        self.writer = stream
        try:
            with self._access(write=True):
                self._recover()
        except BaseException:
            self.release()
            raise
        return True

    def release(self):
        if self.writer is not None:
            self.writer.close()
            self.writer = None

    @contextmanager
    def _access(self, *, write=False):
        if write and self.writer is None:
            raise LibraryError("Write access is required.")
        with checked(self.root / ".state.lock").open("a+b") as stream:
            fcntl.flock(stream, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
            if self.read_identity() != self.identity:
                raise LibraryError("The library directory has changed.")
            yield

    def _directory(self, key):
        if not isinstance(key, str) or not key:
            raise LibraryError("Missing draft key.")
        return checked(self.drafts / hashlib.sha256(key.encode()).hexdigest())

    def _recover(self):
        for directory in checked(self.drafts).glob("*"):
            checked(directory)
            if directory.name.startswith(".deleted-") and directory.is_dir():
                shutil.rmtree(directory)
                sync_directory(self.drafts)
            elif directory.is_dir() and checked(directory / ".pending.json").is_file():
                self._complete_record(directory)

    def _complete_record(self, directory):
        pending = checked(directory / ".pending.json")
        record = json.loads(pending.read_bytes())
        draft = record["draft"]
        if directory != self._directory(draft["key"]):
            raise LibraryError("Pending save refers to a different draft.")
        image = record.get("image")
        if image:
            image_name = image["id"]
            if not IMAGE_NAME.fullmatch(image_name):
                raise LibraryError("Invalid attachment name.")
            attachments = checked(directory / "attachments")
            attachments.mkdir(exist_ok=True)
            attachment = checked(attachments / image_name)
            content = base64.b64decode(image["base64"], validate=True)
            if attachment.exists() and attachment.read_bytes() != content:
                raise LibraryError("An attachment already exists with different content.")
            replace_file(attachment, content)
            replace_file(checked(attachments / (image_name + ".json")), json_bytes({"ms": image.get("ms")}))
        markdown = draft["text"].encode("utf-8")
        metadata = {key: value for key, value in draft.items() if key != "text"}
        metadata["textDigest"] = hashlib.sha256(markdown).hexdigest()
        replace_file(directory / "note.md", markdown)
        replace_file(directory / "metadata.json", json_bytes(metadata))
        pending.unlink()
        sync_directory(directory)

    def _read(self, directory):
        if checked(directory / ".pending.json").exists():
            raise LibraryError("A previous save needs recovery before this draft can be read.")
        path = checked(directory / "metadata.json")
        if not path.exists():
            return None
        result = json.loads(path.read_bytes())
        if directory != self._directory(result["key"]):
            raise LibraryError("Draft metadata refers to a different folder.")
        markdown = checked(directory / "note.md").read_bytes()
        if result.pop("textDigest") != hashlib.sha256(markdown).hexdigest():
            raise LibraryError("The Markdown file was edited outside TSNotes Capture.")
        return {**result, "text": markdown.decode("utf-8")}

    def get(self, key):
        with self._access():
            return self._read(self._directory(key))

    def list(self, *, with_counts=False):
        with self._access():
            drafts = []
            for folder in checked(self.drafts).glob("*"):
                draft = self._read(folder) if checked(folder).is_dir() else None
                if draft is None:
                    continue
                if with_counts:
                    refs = set(re.findall(r"!\[\[([a-f0-9-]+\.webp)\]\]", draft["text"], re.IGNORECASE | re.ASCII))
                    draft["imageCount"] = sum(path.name in refs for path in self._image_paths(folder)) if refs else 0
                drafts.append(draft)
            return drafts

    def _image_paths(self, directory):
        attachments = checked(directory / "attachments")
        return [checked(path) for path in sorted(attachments.glob("*.webp"))
                if IMAGE_NAME.fullmatch(path.name)]

    def images(self, key, ids=None, *, keys_only=False):
        with self._access():
            directory = self._directory(key)
            if self._read(directory) is None:
                return []
            if ids is None:
                paths = self._image_paths(directory)
            else:
                attachments = checked(directory / "attachments")
                paths = [path for name in sorted(set(ids)) if isinstance(name, str) and IMAGE_NAME.fullmatch(name)
                         and (path := checked(attachments / name)).exists()]
            if keys_only:
                return [path.name for path in paths]
            result = []
            for path in paths:
                info = checked(path.with_name(path.name + ".json"))
                metadata = json.loads(info.read_bytes()) if info.exists() else {}
                result.append({"id": path.name, "key": key, "ms": metadata.get("ms"),
                               "mime": "image/webp", "base64": base64.b64encode(path.read_bytes()).decode("ascii")})
            return result

    def cleanup(self, protected_keys, confirmed_ids=None):
        with self._access(write=confirmed_ids is not None):
            folders = [checked(path) for path in checked(self.drafts).glob("*") if not path.name.startswith(".")]
            drafts = [(path, draft) for path in folders if path.is_dir() and (draft := self._read(path))]
            refs = {name.lower() for _, draft in drafts
                    for name in re.findall(r"[a-f0-9-]+\.webp", draft["text"], flags=re.IGNORECASE)}
            result = {"ids": [], "bytes": 0}
            for directory, draft in drafts:
                if draft["key"] in protected_keys:
                    continue
                for path in self._image_paths(directory):
                    if path.name in refs or (confirmed_ids is not None and path.name not in confirmed_ids):
                        continue
                    info = checked(path.with_name(path.name + ".json"))
                    result["ids"].append(path.name)
                    result["bytes"] += path.stat().st_size
                    if confirmed_ids is not None:
                        path.unlink()
                        info.unlink(missing_ok=True)
                if confirmed_ids is not None and (directory / "attachments").exists():
                    sync_directory(directory / "attachments")
            return result

    def remove(self, key, revision):
        with self._access(write=True):
            directory = self._directory(key)
            current = self._read(directory)
            if current is None or current["revision"] != revision:
                raise LibraryError("The draft has changed. Reload before deleting.")
            if any(checked(path).name not in {"note.md", "metadata.json", "attachments"}
                   for path in directory.iterdir()):
                raise LibraryError("Unexpected files in the draft directory.")
            attachments = checked(directory / "attachments")
            if attachments.exists() and any(not checked(path).is_file() or
                    not IMAGE_NAME.fullmatch(path.name.removesuffix(".json"))
                    for path in attachments.iterdir()):
                raise LibraryError("Unexpected files in the attachment directory.")
            tombstone = directory.with_name(".deleted-" + str(uuid.uuid4()))
            os.rename(directory, tombstone)
            sync_directory(self.drafts)
            shutil.rmtree(tombstone)
            sync_directory(self.drafts)

    def save(self, draft, previous_revision, image=None):
        with self._access(write=True):
            directory = self._directory(draft["key"])
            current = self._read(directory)
            if current:
                draft = {**draft, **{key: current[key] for key in ("migrationSources", "legacyVideoKey") if key in current}}
            revision = current["revision"] if current else 0
            if revision != previous_revision or draft["revision"] != revision + 1:
                raise LibraryError("The draft has changed. Reload before saving.")
            if not isinstance(draft["text"], str):
                raise LibraryError("Invalid note text.")
            if image:
                if not IMAGE_NAME.fullmatch(image["id"]) or image["key"] != draft["key"]:
                    raise LibraryError("Invalid attachment.")
                content = base64.b64decode(image["base64"], validate=True)
                if not content.startswith(b"RIFF") or content[8:12] != b"WEBP":
                    raise LibraryError("Invalid WebP attachment.")
                attachment = checked(checked(directory / "attachments") / image["id"])
                if attachment.exists():
                    raise LibraryError("Attachment ID already exists.")
            directory.mkdir(parents=True, exist_ok=True)
            sync_directory(self.root)
            sync_directory(self.drafts)
            replace_file(directory / ".pending.json", json_bytes({"draft": draft, "image": image}))
            self._complete_record(directory)
