"""Import verified legacy IndexedDB snapshots into an explicitly approved test library."""

import argparse
import base64
import ctypes
from collections import defaultdict
import hashlib
import json
from pathlib import Path
import re
import sys
import tempfile

from library import IMAGE_NAME, Library, LibraryError, json_bytes, replace_file, sync_directory


def canonical(data):
    return json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()


def signature(draft, images):
    note = {key: value for key, value in draft.items() if key not in {"updated", "revision", "duration"}}
    return hashlib.sha256(canonical([note, sorted(images, key=lambda image: image["id"])])).hexdigest()


def read_snapshot(path):
    data = json.loads(path.read_bytes())
    drafts = {row["key"]: row for row in data["drafts"]}
    if len(drafts) != len(data["drafts"]):
        raise LibraryError("Duplicate draft keys inside one source.")
    attachments = defaultdict(dict)
    for row in data["images"]:
        if row["key"] not in drafts or not IMAGE_NAME.fullmatch(row["id"]) or row["id"] in attachments[row["key"]]:
            raise LibraryError("The source contains an orphan or duplicate attachment.")
        if row["mime"] != "image/webp":
            raise LibraryError("Unexpected legacy attachment encoding.")
        base64.b64decode(row["base64"], validate=True)
        attachments[row["key"]][row["id"]] = row
    for key, draft in drafts.items():
        refs = set(re.findall(r"!\[\[([a-f0-9-]+\.webp)\]\]", draft["text"], re.IGNORECASE))
        if not refs <= attachments[key].keys():
            raise LibraryError("The source contains a missing referenced image.")
    return drafts, attachments


def exchange(first, second):
    # Darwin exchanges the two directory entries atomically on the same volume.
    rename = ctypes.CDLL(None, use_errno=True).renamex_np
    rename.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    if rename(bytes(first), bytes(second), 2):
        raise OSError(ctypes.get_errno(), "Could not atomically exchange the draft directories.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", type=Path)
    parser.add_argument("tabbit", type=Path)
    parser.add_argument("ego", type=Path, nargs="?")
    parser.add_argument("--replace-test-digest", required=True)
    parser.add_argument("--report", required=True, type=Path)
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.error("The directory exchange requires macOS.")
    target = Library(args.target)
    rows = {}
    signatures = {}
    source_counts = {}
    conflicts = 0
    duplicates = 0
    sources = [("Tabbit", args.tabbit)]
    if args.ego is not None:
        sources.append(("Ego", args.ego))
    for browser, path in sources:
        drafts, attachments = read_snapshot(path)
        source_counts[browser] = {"drafts": len(drafts), "images": sum(map(len, attachments.values()))}
        for key, draft in drafts.items():
            images = list(attachments[key].values())
            fingerprint = signature(draft, images)
            if key in rows and signatures[key] == fingerprint:
                rows[key][0]["migrationSources"].append(browser)
                duplicates += 1
                continue
            new_key = key
            if key in rows:
                new_key = "legacy-conflict:" + hashlib.sha256(canonical([browser, key, fingerprint])).hexdigest()
                conflicts += 1
            migrated = {**draft, "key": new_key, "migrationSources": [browser]}
            if new_key != key:
                migrated["legacyVideoKey"] = key
            rows[new_key] = migrated, images
            signatures[new_key] = fingerprint

    if not target.acquire():
        raise LibraryError("The target library is being edited. Close the editor before migration.")
    verified = []
    try:
        live = target.list()
        digest = hashlib.sha256(canonical(live)).hexdigest()
        if digest != args.replace_test_digest or any("migrationSources" in draft for draft in live):
            raise LibraryError("The approved test content changed before migration.")
        with tempfile.TemporaryDirectory(prefix=".migration-", dir=target.root) as scratch:
            stage_root = Path(scratch)
            staged = Library(stage_root, initialize=True)
            staged.drafts.mkdir()
            for draft, images in rows.values():
                folder = staged._directory(draft["key"])
                folder.mkdir()
                text = draft["text"].encode()
                replace_file(folder / "note.md", text)
                metadata = {key: item for key, item in draft.items() if key != "text"}
                metadata["textDigest"] = hashlib.sha256(text).hexdigest()
                replace_file(folder / "metadata.json", json_bytes(metadata))
                if images:
                    attachments = folder / "attachments"
                    attachments.mkdir()
                    for image in images:
                        name = image["id"]
                        replace_file(attachments / name, base64.b64decode(image["base64"], validate=True))
                        replace_file(attachments / (name + ".json"), json_bytes({"ms": image["ms"]}))
                sync_directory(folder)
            sync_directory(staged.drafts)
            for key, (expected, images) in rows.items():
                if staged.get(key) != expected:
                    raise LibraryError("Staged note verification failed.")
                recovered = {image["id"]: image for image in staged.images(key)}
                if recovered != {image["id"]: {**image, "key": key} for image in images}:
                    raise LibraryError("Staged attachment verification failed.")
                verified.append({"sources": expected["migrationSources"], "images": len(images),
                                 "noteDigest": hashlib.sha256(expected["text"].encode()).hexdigest(),
                                 "conflict": "legacyVideoKey" in expected})
            with target._access(write=True):
                exchange(staged.drafts, target.drafts)
                sync_directory(target.root)
                try:
                    if any(target._read(target._directory(key)) != draft for key, (draft, _) in rows.items()):
                        raise LibraryError("Installed note verification failed.")
                except BaseException:
                    exchange(staged.drafts, target.drafts)
                    sync_directory(target.root)
                    raise
            # The old contents are the user-approved test data, now confined to scratch.
    finally:
        target.release()
    report = {"target": str(target.root), "sources": source_counts, "drafts": len(rows),
              "images": sum(len(images) for _, images in rows.values()), "conflicts": conflicts,
              "identicalDuplicates": duplicates, "verified": verified}
    replace_file(args.report, json_bytes(report))
    print(json.dumps({key: value for key, value in report.items() if key != "verified"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
