"""Line streaming for Codex rollouts that Codex compressed to .jsonl.zst.

Packaged builds use Python 3.14. Older interpreters fall back to the Node 22.15+
zstd reader via CODEX_ACCOUNT_NODE.
"""
import os
import subprocess

ZSTD = ("const z=require('zlib'),fs=require('fs');if(typeof z.createZstdDecompress!=='function')process.exit(3);"
        "fs.createReadStream(process.argv[1]).on('error',()=>process.exit(2)).pipe(z.createZstdDecompress())"
        ".on('error',()=>process.exit(2)).pipe(process.stdout);")


def decompressed(path, handle):
    """Stream a .zst rollout into complete records and return the bytes read."""
    try:
        from compression import zstd  # Bundled CPython 3.14
    except ImportError:
        pass
    else:
        total = 0
        try:
            with zstd.open(path, 'rb') as stream:
                for line in stream:
                    total += len(line)
                    if line.endswith(b'\n'): handle(line)
            return total
        except (zstd.ZstdError, EOFError) as error:
            raise RuntimeError('zstd read failed') from error
    node = os.environ.get('CODEX_ACCOUNT_NODE') or 'node'
    proc = subprocess.Popen([node, '-e', ZSTD, path], stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    total = 0
    try:
        for line in proc.stdout:
            total += len(line)
            if line.endswith(b'\n'): handle(line)
    finally:
        proc.stdout.close()
        code = proc.wait()
    if code == 3: raise LookupError('This Node.js has no built-in zstd')
    if code != 0: raise RuntimeError('zstd read failed')
    return total

