"""Offline Hermes HOME and Workspace archive. No container, seed or connector files."""
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tarfile


def require(condition):
    if not condition:
        raise ValueError("invalid workspace archive")


def private_directory(path):
    info = path.lstat()
    require(path.is_absolute() and path.resolve(strict=True) == path and stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.getuid() and not info.st_mode & 0o077)
    return info


def sync(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def parts(name):
    path = name.split("/")
    require(path[0] in ("home", "workspace") and len(path) <= 128
            and all(p not in ("", ".", "..") and "\x00" not in p for p in path))
    if path[0] == "home" and len(path) > 1:
        require(path[1] not in (".env", "auth.json", "credentials.json", "secrets"))
    return path


def identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_ctime_ns, info.st_mtime_ns)


def add(archive, parent, name, key, device):
    parts(key)
    before = os.stat(name, dir_fd=parent, follow_symlinks=False)
    require(before.st_dev == device and before.st_uid == os.getuid())
    directory = stat.S_ISDIR(before.st_mode)
    require(directory or (stat.S_ISREG(before.st_mode) and before.st_nlink == 1))
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(name, flags | (os.O_DIRECTORY if directory else 0), dir_fd=parent)
    try:
        require(identity(os.fstat(fd)) == identity(before))
        member = tarfile.TarInfo(key)
        member.mtime = int(before.st_mtime)
        member.mode = before.st_mode & 0o700
        if directory:
            member.type = tarfile.DIRTYPE
            archive.addfile(member)
            for child in sorted(os.listdir(fd)):
                add(archive, fd, child, key + "/" + child, device)
        else:
            member.size = before.st_size
            with os.fdopen(fd, "rb", closefd=False) as stream:
                archive.addfile(member, stream)
        require(identity(before) == identity(os.stat(name, dir_fd=parent, follow_symlinks=False)))
    finally:
        os.close(fd)


def pack(root, output):
    device = private_directory(root).st_dev
    private_directory(output.parent)
    require(root not in output.parents)
    for name in ("home", "workspace"):
        private_directory(root / name)
    fd = os.open(root, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        with output.open("xb") as stream:
            with tarfile.open(fileobj=stream, mode="w", format=tarfile.PAX_FORMAT) as archive:
                for name in ("home", "workspace"):
                    add(archive, fd, name, name, device)
            stream.flush()
            os.fsync(stream.fileno())
        sync(output.parent)
    finally:
        os.close(fd)


def checksum(stream):
    sha = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        sha.update(chunk)
    return sha.hexdigest()


def unpack(source, target, expected, capacity):
    # Only expand into a new, private staging tree. Never extract paths or
    # metadata with tarfile.extract, even when the backup digest is trusted.
    private_directory(target.parent)
    private_directory(source.parent)
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        before = os.fstat(stream.fileno())
        require(stat.S_ISREG(before.st_mode) and before.st_uid == os.getuid() and before.st_nlink == 1
                and not before.st_mode & 0o077 and 0 < before.st_size <= capacity and checksum(stream) == expected)
        stream.seek(0)
        target.mkdir(mode=0o700)
        directories = {target}
        with tarfile.open(fileobj=stream, mode="r:") as archive:
            for item in archive:
                path = target.joinpath(*parts(item.name))
                require(path.parent in directories and not item.issparse())
                if item.isdir():
                    require(item.size == 0)
                    path.mkdir(mode=0o700)
                    directories.add(path)
                else:
                    require(item.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and 0 <= item.size <= capacity)
                    capacity -= item.size
                    with archive.extractfile(item) as data, path.open("xb") as output:
                        left = item.size
                        while left:
                            chunk = data.read(min(left, 1024 * 1024))
                            require(chunk)
                            output.write(chunk)
                            left -= len(chunk)
                        output.flush()
                        os.fchmod(output.fileno(), 0o600 | (item.mode & 0o100))
                        os.fsync(output.fileno())
                    os.utime(path, (item.mtime, item.mtime))
        require(all(target / name in directories for name in ("home", "workspace")))
        require(identity(os.fstat(stream.fileno())) == identity(before))
    for directory in sorted(directories, key=lambda path: -len(path.parts)):
        sync(directory)
    sync(target.parent)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        action, src, dst, *args = sys.argv[1:]
        if action == "pack" and not args:
            pack(Path(src), Path(dst))
            with open(dst, "rb") as result:
                print(json.dumps({"bytes": os.fstat(result.fileno()).st_size, "sha256": checksum(result)}))
        elif action == "unpack" and len(args) == 2:
            unpack(Path(src), Path(dst), args[0], int(args[1]))
            print('{"ok":true}')
        else:
            raise ValueError()
    except Exception:
        sys.exit("Workspace archive operation failed.")
