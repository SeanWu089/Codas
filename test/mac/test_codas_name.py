"""Exercise the installer metadata check without starting an application."""
from pathlib import Path
import plistlib
import tempfile
import unittest

INSTALLER = Path(__file__).resolve().parents[2] / "scripts/mac/menu-app/install-menu.py"


class NameCompatibilityTests(unittest.TestCase):
    def test_names_are_paired_and_bundle_identity_is_required(self):
        ns = {"__name__": "installer_name_fixture"}
        exec(compile(INSTALLER.read_bytes(), str(INSTALLER), "exec"), ns)
        verified = []
        ns["run"] = lambda *args: verified.append(args)
        with tempfile.TemporaryDirectory() as folder:
            app = Path(folder).resolve() / "Codas-mac.app"
            for item in ("MacOS/CodasMac", "Helpers/CodasMenuLauncher"):
                path = app / "Contents" / item
                path.parent.mkdir(parents=True)
                path.write_bytes(b"fixture")
                path.chmod(0o755)
            info = dict(CFBundleExecutable="CodasMac", CFBundleVersion="17",
                        CFBundleShortVersionString="0.3.13", CFBundleIdentifier="com.codassol.mac")

            def inspect(name, display):
                info.update(CFBundleName=name, CFBundleDisplayName=display)
                (app / "Contents/Info.plist").write_bytes(plistlib.dumps(info))
                ns["inspect_bundle"](app, candidate=True)

            for name in ("Codas", "Codas-mac"):
                inspect(name, name)
                self.assertEqual(verified[-1], ("/usr/bin/codesign", "--verify", "--strict", app))
            for pair in (("Codas", "Codas-mac"), ("unrelated", "unrelated")):
                with self.assertRaisesRegex(RuntimeError, "application name"):
                    inspect(*pair)
            info["CFBundleIdentifier"] = "example.unrelated"
            with self.assertRaisesRegex(RuntimeError, "identity"):
                inspect("Codas", "Codas")
            self.assertEqual(len(verified), 2)
