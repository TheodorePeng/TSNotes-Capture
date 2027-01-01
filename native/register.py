"""Install and register TSNotes Capture for the current macOS user."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shlex
import sys

from library import replace_file

HOST_NAME = "com.peng.tsnotes_capture"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("extension", type=Path)
    parser.add_argument("--unregister", action="store_true")
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.error("This installer targets macOS.")
    extension = args.extension.resolve(strict=True)
    manifest = json.loads((extension / "manifest.json").read_text())
    if "nativeMessaging" not in manifest.get("permissions", []) or manifest.get("name") != "TSNotes Capture" or manifest.get("key"):
        parser.error("Select the unpacked TSNotes Capture shared-library build without a manifest key.")
    # Unpacked Chromium extensions with no manifest key derive their ID from
    # the absolute, normalized directory. Keep this build at the same path.
    digest = hashlib.sha256(str(extension).encode()).hexdigest()[:32]
    identifier = "".join(chr(ord("a") + int(ch, 16)) for ch in digest)
    if not re.fullmatch("[a-p]{32}", identifier):
        parser.error("Invalid extension ID.")
    support = Path.home() / "Library" / "Application Support"
    destination = support / "TSNotes Capture"
    launcher = destination / "native-host"
    host = destination / "host.py"
    km_launcher = destination / "km-capture"
    source = Path(__file__).resolve().parent
    modules = ("host.py", "library.py", "km.py")
    registration = {
        "name": HOST_NAME,
        "description": "TSNotes Capture shared-library host",
        "path": str(launcher),
        "type": "stdio",
        "allowed_origins": ["chrome-extension://" + identifier + "/"],
    }
    # Ego lite used the Chrome registration path in the isolated native-host probe.
    locations = [support / browser / "NativeMessagingHosts" / (HOST_NAME + ".json")
                 for browser in ("Google/Chrome", "Tabbit")]
    command = "#!/bin/sh\nexec " + shlex.join([sys.executable, "-B", str(host)]) + ' "$@"\n'
    km_command = "#!/bin/sh\nexec " + shlex.join([sys.executable, "-B", str(destination / "km.py")]) + ' "$@"\n'
    if km_launcher.is_symlink() or (km_launcher.exists() and km_launcher.read_text() != km_command):
        parser.error(f"An existing KM launcher needs review: {km_launcher}")
    for path in locations:
        if path.is_symlink() or (path.exists() and json.loads(path.read_text()) != registration):
            parser.error(f"An existing host registration needs review: {path}")
    if destination.is_symlink() or any((destination / module).is_symlink() for module in modules):
        parser.error(f"Unexpected symbolic link at {destination}")
    if launcher.is_symlink() or (launcher.exists() and launcher.read_text() != command):
        parser.error(f"An existing launcher needs review: {launcher}")
    if args.unregister:
        for path in locations:
            path.unlink(missing_ok=True)
        launcher.unlink(missing_ok=True)
        km_launcher.unlink(missing_ok=True)
        for module in modules:
            (destination / module).unlink(missing_ok=True)
    else:
        destination.mkdir(mode=0o700, parents=True, exist_ok=True)
        for module in modules:
            replace_file(destination / module, (source / module).read_bytes())
        if not km_launcher.exists():
            replace_file(km_launcher, km_command.encode())
            km_launcher.chmod(0o700)
        if not launcher.exists():
            with launcher.open("x") as stream:
                stream.write(command)
            launcher.chmod(0o700)
        for path in locations:
            path.parent.mkdir(parents=True, exist_ok=True)
            if not path.exists():
                with path.open("x") as stream:
                    json.dump(registration, stream, indent=2)
    print(identifier)


if __name__ == "__main__":
    main()
