#!/usr/bin/env python3
"""Configure bounded stderr capture for the existing Owl's Watch gateway, without reloading it."""

import os
import plistlib
import stat
import tempfile
from pathlib import Path


LABEL = "ai.openclaw.owlswatch"
MARKER = "owlswatch-stderr-v1"
ROTATOR = Path("/usr/sbin/rotatelogs")
# The gateway remains launchd's direct child. Failure of the optional log
# sink falls back to draining the pipe so the gateway can still serve work.
CAPTURE = """umask 077
log=$1
shift
exec 2> >(/usr/sbin/rotatelogs -n 4 -T "$log" 2M || { /usr/bin/logger -t owlswatch-gateway 'stderr capture failed'; /bin/cat >/dev/null; })
echo "[$(/bin/date -u +%FT%TZ)] starting gateway" >&2
exec "$@"
"""


def configure(home):
    plist = home / "Library" / "LaunchAgents" / (LABEL + ".plist")
    directory = home / ".openclaw-owlswatch" / "logs"
    original = plist.read_bytes()
    data = plistlib.loads(original)
    args = data["ProgramArguments"]
    if (data.get("Label") != LABEL or data.get("Program") or not args
            or "gateway" not in args or not ROTATOR.is_file()):
        raise ValueError("Expected the existing Owl's Watch gateway and macOS rotatelogs")
    if len(args) >= 4 and args[3] == MARKER:
        args = args[5:]
    if not args or not Path(args[0]).is_absolute() or "gateway" not in args:
        raise ValueError("Unrecognized gateway launcher")
    if plist.is_symlink() or directory.is_symlink():
        raise ValueError("Refusing symlinked job or log directory")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.stat().st_uid != os.getuid() or plist.stat().st_uid != os.getuid():
        raise ValueError("Unexpected owner for the gateway plist or logs")
    directory.chmod(0o700)
    logfile = directory / "gateway-stderr.log"
    fallback = directory / "gateway.error.log"
    for path in [logfile, fallback, *(directory.glob("gateway-stderr.log.*"))]:
        if path.is_symlink() or (path.exists() and (not stat.S_ISREG(path.stat().st_mode) or path.stat().st_nlink != 1)):
            raise ValueError("Unexpected gateway log file type")
        if path.exists():
            path.chmod(0o600)
    new_args = ["/bin/bash", "-c", CAPTURE, MARKER, str(logfile), *args]
    # launchd captures shell-level startup errors before the gateway is exec'd.
    # The original authenticated environment and gateway command stay intact.
    data["StandardErrorPath"] = str(fallback)
    data["ProgramArguments"] = new_args
    if data == plistlib.loads(original):
        return False
    with tempfile.NamedTemporaryFile(dir=plist.parent, delete=False) as temp:
        try:
            plistlib.dump(data, temp, sort_keys=False)
            temp.flush()
            os.fsync(temp.fileno())
            temp.close()
            if plist.read_bytes() != original:
                raise ValueError("Gateway plist changed during configuration")
            os.replace(temp.name, plist)
        finally:
            Path(temp.name).unlink(missing_ok=True)
    return True


if __name__ == "__main__":
    print("Updated saved gateway job." if configure(Path.home()) else "Saved gateway job already matches.")

