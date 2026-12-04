import importlib.util
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


source = Path(__file__).resolve().parents[1] / "scripts/configure-cuenta-stderr.py"
spec = importlib.util.spec_from_file_location("cuenta_stderr", source)
stderr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stderr)


class CuentaDiagnosticsTest(unittest.TestCase):
    def test_configure_preserves_and_wraps_existing_command_once(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(stderr, "ROTATOR", Path(sys.executable)):
            home = Path(temp)
            plist = home / "Library/LaunchAgents/ai.openclaw.owlswatch.plist"
            plist.parent.mkdir(parents=True)
            args = ["/some path/node", "openclaw.js", "gateway", "--port", "19001"]
            job = dict(Label=stderr.LABEL, ProgramArguments=args, KeepAlive=True, StandardOutPath="/example")
            plist.write_bytes(plistlib.dumps(job))
            self.assertTrue(stderr.configure(home))
            self.assertFalse(stderr.configure(home))
            rendered = plistlib.loads(plist.read_bytes())
            self.assertEqual(rendered["ProgramArguments"][5:], args)
            self.assertTrue(rendered["KeepAlive"])
            self.assertEqual(rendered["StandardOutPath"], job["StandardOutPath"])
            self.assertEqual(plist.stat().st_mode & 0o777, 0o600)

    @unittest.skipUnless(Path("/usr/sbin/rotatelogs").exists(), "requires macOS rotatelogs")
    def test_large_stderr_rotates_and_gateway_exit_status_survives(self):
        with tempfile.TemporaryDirectory() as temp:
            log = Path(temp) / "gateway-stderr.log"
            producer = 'import sys; sys.stderr.buffer.write(b"x"*11_000_000+b"last marker"); print("stdout"); sys.exit(7)'
            result = subprocess.run(["/bin/bash", "-c", stderr.CAPTURE, stderr.MARKER, str(log),
                                     sys.executable, "-c", producer], capture_output=True, timeout=15)
            self.assertEqual(result.returncode, 7)
            self.assertEqual(result.stdout.strip(), b"stdout")
            files = list(log.parent.glob("gateway-stderr.log*"))
            self.assertEqual(len(files), 4)
            self.assertTrue(all((f.stat().st_mode & 0o777) == 0o600 for f in files))
            self.assertLess(sum(f.stat().st_size for f in files), 9 * 1024 * 1024)
            self.assertTrue(any(f.read_bytes().endswith(b"last marker") for f in files))

    @unittest.skipUnless(Path("/usr/sbin/rotatelogs").exists(), "requires macOS rotatelogs")
    def test_log_sink_failure_does_not_kill_gateway(self):
        producer = 'import sys; sys.stderr.buffer.write(b"x"*500_000); print("still running")'
        result = subprocess.run(["/bin/bash", "-c", stderr.CAPTURE, stderr.MARKER, "/dev/null/invalid.log",
                                 sys.executable, "-c", producer], capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), b"still running")


if __name__ == "__main__":
    unittest.main()

