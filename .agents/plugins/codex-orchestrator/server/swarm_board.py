"""UTF-8 JSONL mailbox shared by Swarm workers and the coordinator."""

import argparse
import datetime
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import time
from contextlib import contextmanager


KINDS = ("update", "contract", "question", "handoff", "blocker")
NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,23}")


@contextmanager
def exclusive_lock(path: Path, timeout: float = 10):
    """Use an OS lock so process termination releases it automatically."""
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    if path.is_symlink() or path.is_junction():
        raise ValueError(f"Unsafe lock path: {path}")
    with os.fdopen(os.open(path, flags, 0o600), "r+b") as lock:
        if os.fstat(lock.fileno()).st_nlink != 1:
            raise ValueError(f"Unsafe lock file: {path}")
        if os.name == "nt":
            import msvcrt
            acquire = lambda: msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            acquire = lambda: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        deadline = time.monotonic() + timeout
        while True:
            try:
                acquire()
                break
            except (BlockingIOError, PermissionError):
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Lock is busy: {path}")
                time.sleep(0.05)
        yield


def atomic_write(path: Path, data: bytes) -> None:
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(data)
            stream.close()
            deadline = time.monotonic() + 1
            while True:
                try:
                    temporary.replace(path)
                    break
                except PermissionError:
                    if os.name != "nt" or time.monotonic() >= deadline:
                        raise
                    time.sleep(0.025)
        finally:
            temporary.unlink(missing_ok=True)


def _board_bytes(directory: Path) -> bytes:
    path = directory / "board.jsonl"
    try:
        if directory.resolve() != directory.absolute() or path.is_symlink() or path.is_junction():
            raise ValueError("board.jsonl must be in the board directory")
        flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(path, flags), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("board.jsonl must be a regular file")
            return stream.read()
    except FileNotFoundError:
        return b""


def read_messages(directory: Path, since: int = 0, limit: int | None = 50) -> list[dict]:
    if since < 0 or (limit is not None and limit < 0):
        raise ValueError("since and limit must be non-negative")
    messages = map(json.loads, _board_bytes(directory).splitlines())
    return [message for message in messages if message["seq"] > since][:limit]


def post_message(directory: Path, sender: str, text: str, to: str = "all", kind: str = "update") -> dict:
    if not NAME.fullmatch(sender) or not NAME.fullmatch(to) or kind not in KINDS:
        raise ValueError("Invalid board sender, target, or kind")
    if not isinstance(text, str) or not text.strip():
        raise ValueError("text must be non-empty")
    directory.mkdir(parents=True, exist_ok=True)
    if directory.resolve() != directory.absolute():
        raise ValueError("Board directory must not be linked")
    with exclusive_lock(directory / ".board.lock"):
        existing = _board_bytes(directory)
        last = existing.rstrip(b"\n").rsplit(b"\n", 1)[-1]
        message = {
            "seq": json.loads(last)["seq"] + 1 if last else 1,
            "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds"),
            "from": sender, "to": to, "kind": kind, "text": text,
        }
        if existing and not existing.endswith(b"\n"):
            existing += b"\n"
        atomic_write(directory / "board.jsonl", existing + (json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8"))
    return message


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--board", dest="root_board", type=Path)
    sub = parser.add_subparsers(dest="operation", required=True)
    post = sub.add_parser("post")
    read = sub.add_parser("read")
    for command in (post, read):
        command.add_argument("--board", type=Path)
    post.add_argument("--from", dest="sender", required=True)
    post.add_argument("--to", default="all")
    post.add_argument("--kind", choices=KINDS, default="update")
    post.add_argument("--text", required=True)
    read.add_argument("--since", type=int, default=0)
    read.add_argument("--limit", type=int, default=50)
    args = parser.parse_args()
    directory = args.board or args.root_board
    if directory is None:
        parser.error("--board is required")
    directory = Path(os.path.abspath(directory))
    try:
        if args.operation == "post":
            result = post_message(directory, args.sender, args.text, args.to, args.kind)
        else:
            result = read_messages(directory, args.since, args.limit)
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
