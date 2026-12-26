"""Cross-process exclusion for the derived indexes. Closing the file releases the lock."""
import os


def exclusive(file):
    if os.name == 'nt':
        import msvcrt
        file.seek(0)
        msvcrt.locking(file.fileno(), msvcrt.LK_LOCK, 1)
    else:
        import fcntl
        fcntl.flock(file, fcntl.LOCK_EX)
