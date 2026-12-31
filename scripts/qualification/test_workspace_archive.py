"""Offline archive boundaries for the managed Hermes rollout path."""
import io
import os
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
import unittest

from scripts.deploy.workspace_archive import pack, unpack, checksum


class WorkspaceArchiveTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        for name in ("home", "workspace"):
            (self.root / name).mkdir(mode=0o700)

    def test_rejects_credentials_links_and_nonregular_inputs(self):
        parent = self.root / "home"
        with TemporaryDirectory() as tmp:
            target = Path(tmp).resolve()
            for index, name in enumerate([".env", "auth.json", "credentials.json", "secrets", "link", "fifo", "hard"]):
                item = parent / name
                if name == "link":
                    item.symlink_to(target)
                elif name == "hard":
                    original = target / "original"
                    original.write_text("private")
                    os.link(original, item)
                elif name == "fifo":
                    os.mkfifo(item)
                else:
                    item.write_text("private")
                with self.assertRaises(ValueError):
                    pack(self.root, target / str(index))
                item.unlink()

    def test_only_regular_files_under_explicit_native_roots(self):
        for index, (name, kind) in enumerate([("workspace/../../elsewhere", tarfile.REGTYPE),
                                             ("home/config", tarfile.SYMTYPE),
                                             ("home/auth.json", tarfile.REGTYPE),
                                             ("ledger", tarfile.DIRTYPE),
                                             ("workspace/item", tarfile.LNKTYPE)]):
            source = self.root / str(index)
            with tarfile.open(source, "w") as tar:
                for folder in ("home", "workspace"):
                    item = tarfile.TarInfo(folder)
                    item.type = tarfile.DIRTYPE
                    tar.addfile(item)
                item = tarfile.TarInfo(name)
                item.type = kind
                tar.addfile(item, io.BytesIO())
            source.chmod(0o600)
            with source.open("rb") as handle:
                digest = checksum(handle)
            with self.assertRaises(ValueError):
                unpack(source, self.root / ("stage-" + str(index)), digest, 65536)
            self.assertFalse((self.root / "elsewhere").exists())
