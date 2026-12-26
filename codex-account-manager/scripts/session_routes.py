"""Read-only lookups for the live view. These sources must never contribute usage."""
import datetime
import hashlib
import json
import re
import sqlite3
import sys
import time
from collections import defaultdict
from contextlib import contextmanager
from pathlib import Path

from observed import account_at

# Proxy timestamps mark request START. Codex records the response near completion.
MATCH_MS = 2000
MAX_REQUEST_MS = 600000
SOURCE_ERRORS = (OSError, sqlite3.Error, ValueError, TypeError, OverflowError)


@contextmanager
def reader(path, seconds=1.5):
    """Read live WALs normally. A checkpointed WAL database may lack its sidecars."""
    path = Path(path)
    if not path.is_file() or path.is_symlink():
        raise FileNotFoundError()
    uri = path.resolve().as_uri() + '?mode=ro'
    db = sqlite3.connect(uri, uri=True, timeout=.2)
    stamp = None

    def version():
        if any(Path(str(path) + suffix).exists() for suffix in ('-wal', '-journal', '-shm')):
            raise sqlite3.OperationalError('Concurrent writer')
        st = path.stat()
        return st.st_ino, st.st_size, st.st_mtime_ns

    try:
        try:
            db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()
        except sqlite3.OperationalError:
            db.close()
            # Some standalone readers cannot create a missing shared memory file.
            # Only trust this view if the main file is unchanged and no WAL exists.
            stamp = version()
            db = sqlite3.connect(uri + '&immutable=1', uri=True, timeout=.2)
        db.execute('PRAGMA query_only=ON')
        db.execute('PRAGMA trusted_schema=OFF')
        deadline = time.monotonic() + seconds
        db.set_progress_handler(lambda: int(time.monotonic() > deadline), 5000)
        db.execute('BEGIN')
        yield db
        if stamp is not None and version() != stamp:
            raise sqlite3.OperationalError('Database changed')
    finally:
        db.close()


def t3_routes(path, sessions):
    """Only native IDs link the local logs to T3. T3's internal IDs and titles do not."""
    if not sessions: return {}
    routes = defaultdict(set)
    placeholders = ','.join('?' for _ in sessions)
    ids = tuple(sid for sid, _ in sessions)
    with reader(path) as db:
        tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        threads = 'orchestration_v2_projection_provider_threads'
        if threads in tables:
            # Match T3's partial expression index to avoid walking the events table.
            native = "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') END"
            sql = f"""SELECT {native}, driver, provider_instance_id FROM {threads}
                      WHERE ({native}) IS NOT NULL AND ({native}) IN ({placeholders})
                      AND json_extract(payload_json, '$.nativeThreadRef.strength')='strong'
                      AND json_extract(payload_json, '$.nativeThreadRef.driver')=driver"""
        elif 'projection_thread_sessions' in tables:
            sql = f"""SELECT provider_thread_id, provider_name, provider_instance_id
                      FROM projection_thread_sessions WHERE provider_thread_id IN ({placeholders})"""
        else:
            raise sqlite3.OperationalError('Unsupported T3 schema')
        for sid, driver, instance in db.execute(sql, ids):
            if (sid, driver) in sessions and isinstance(instance, str) and 0 < len(instance) <= 128:
                routes[(sid, driver)].add(instance)
    return {key: next(iter(names)) if len(names) == 1 else None for key, names in routes.items()}


def proxy_candidates(db, request, provider):
    if not isinstance(request, list) or len(request) != 8: return []
    at, model, i, o, read, write, reasoning, total = request
    if not isinstance(model, str) or not model or type(at) not in (float, int) or not 0 < at < 1e12: return []
    if any(type(n) is not int or n < 0 or n > 2**63-1 for n in request[2:]): return []
    if not total or total != i + o or read + write > i or reasoning > o: return []
    end = round(at * 1000)
    # Reject failed attempts, cancellations, partial counters and competing routes.
    # No key, request body, user agent or login file is read.
    # Track overlaps even when the other session has several possible candidates.
    return db.execute("""SELECT id, source FROM usage_events
        WHERE provider=? AND timestamp_ms BETWEEN ? AND ? AND failed=0 AND canceled=0
        AND auth_type='oauth' AND latency_ms BETWEEN 0 AND ?
        AND abs(timestamp_ms + latency_ms - ?) <= ?
        AND model=? AND input_tokens=? AND output_tokens=? AND cache_read_tokens=?
        AND cache_creation_tokens=? AND reasoning_tokens=? AND total_tokens=?""",
        (provider, end-MAX_REQUEST_MS-MATCH_MS, end+MATCH_MS, MAX_REQUEST_MS, end, MATCH_MS,
         model, i, o, read, write, reasoning, total)).fetchall()


def identity(source):
    if (isinstance(source, str) and len(source) <= 254
            and re.fullmatch(r"[a-z0-9._+%'-]+@[a-z0-9.-]+\.[a-z]{2,}", source.strip(), re.I | re.ASCII)):
        return source.strip().lower()
    return None


def proxy_routes(path, items):
    candidates = defaultdict(list)
    result = {}
    with reader(path) as db:
        for index, row in enumerate(items):
            if not row.get('request'): continue
            provider = row['provider']
            if provider not in ('easycli', 'claude-code'): continue
            kind = 'claude' if provider == 'claude-code' else 'codex'
            hits = proxy_candidates(db, row['request'], kind)
            if len(hits) > 1:
                result[index] = {'ambiguous': True}
            for event, source in hits:
                candidates[event].append((index, source))
    for group in candidates.values():
        for index, source in group:
            if len(group) > 1:
                result[index] = {'ambiguous': True}
            elif index not in result and identity(source):
                result[index] = {'source': identity(source)}
    return result


def response_times(data, start):
    """Match the response and its later counter within a single native turn."""
    provider = data['provider']
    roots = [(Path(home)/folder).resolve() for home in data.get('homes', ())
             for folder in ('sessions','archived_sessions')]
    if not roots or provider not in ('codex', 'easycli'): return {}
    # Release the index before reading potentially large rollouts. Only the primary
    # Codex home is eligible for a desktop login observation.
    with reader(data['live' if provider == 'codex' else 'index']) as db:
        paths = db.execute("""SELECT DISTINCT path FROM files WHERE json_valid(state)
            AND json_extract(state,'$.provider')=? AND json_extract(state,'$.session')=?
            ORDER BY mtime DESC LIMIT 4""",
            ('openai' if provider == 'codex' else 'easycli', data['session'])).fetchall()

    result = {}
    pending = None

    def consume(line):
        nonlocal pending
        if not line.endswith(b'\n'): return
        head = line[:240]
        # A long tool call can delay token_count. Its cumulative total may include
        # other threads, so derive the event ID from the real counter, never the
        # thread total in token_usage_record. Require the exact per-call split.
        if (b'"token_usage_record"' not in head and
                (not pending or not any(k in head for k in (b'"token_count"', b'"task_started"', b'"turn_context"')))):
            return
        if len(line) > 512*1024:
            pending = None
            return
        try:
            event = json.loads(line)
            payload = event['payload']
            if event['type'] == 'token_usage_record':
                pending = None
                if payload['thread_id'] != data['session'] or not payload['turn_id']: return
                timestamp = datetime.datetime.fromisoformat(event['timestamp'].replace('Z','+00:00')).timestamp()
                if timestamp < start-600 or timestamp > data['at']: return
                if isinstance(payload.get('usage'), dict):
                    pending = (payload['turn_id'], payload['usage'], timestamp)
            elif event['type'] == 'turn_context' or (
                    event['type'] == 'event_msg' and payload.get('type') == 'task_started'):
                if pending and payload.get('turn_id') != pending[0]: pending = None
            elif pending and event['type'] == 'event_msg' and payload.get('type') == 'token_count':
                turn, usage, timestamp = pending
                pending = None
                info = payload['info']
                if not usage or usage != info['last_token_usage']: return
                key = [turn, info['total_token_usage']]
                ident = hashlib.sha256(json.dumps(key, sort_keys=True).encode()).hexdigest()
                result[ident] = timestamp if result.get(ident, timestamp) == timestamp else None
        except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
            pending = None

    limit = 768*1024*1024
    for (name,) in paths:
        path = Path(name)
        if (not path.name.endswith(('.jsonl', '.jsonl.zst')) or not path.is_file() or path.is_symlink() or
                not any(path.resolve().is_relative_to(root) for root in roots)): continue
        pending = None
        try:
            if path.suffix == '.zst':
                from zstdlines import decompressed
                remaining = limit

                def bounded(line):
                    nonlocal remaining
                    remaining -= len(line)
                    if remaining < 0: raise RuntimeError('Archive limit reached')
                    consume(line)

                decompressed(str(path), bounded)
            else:
                with path.open('rb') as stream:
                    offset = max(0, path.stat().st_size - limit)
                    stream.seek(offset)
                    if offset: stream.readline()
                    for line in stream: consume(line)
        except (OSError, RuntimeError, LookupError):
            pass
        if result: break
    return result


def proxy_history(data):
    """Partition existing local requests only. A route is never a charge."""
    at = data['at']
    start = at - 7*86400
    provider = data['provider']
    kind = {'easycli':'codex', 'claude-code':'claude'}[provider]
    with reader(data['index'], 4) as db:
        # Include competing sessions so no request can take credit for another
        # session's match. Only retain counters in memory, never content or keys.
        sql = """SELECT session=?,id,at,model,input+cache_read+cache_write,output,cache_read,
                        cache_write,reasoning,input+cache_read+cache_write+output
                 FROM requests WHERE provider=? AND at BETWEEN ? AND ? ORDER BY at DESC"""
        rows = db.execute(sql, (data['session'],provider,start-4,at)).fetchall()
    times = response_times(data, start)
    counts = defaultdict(list)
    needed = set()
    for index, (selected, ident, when, *split) in enumerate(rows):
        end = times.get(ident, when)
        if end and end <= when:
            counts[tuple(split)].append((index,round(end*1000)))
        if selected and when > start: needed.add(index)
    owners = defaultdict(list)
    with reader(data['proxy'], 4) as db:
        sql = """SELECT timestamp_ms+latency_ms,source,model,input_tokens,output_tokens,
                        cache_read_tokens,cache_creation_tokens,reasoning_tokens,total_tokens
                 FROM usage_events WHERE provider=? AND timestamp_ms BETWEEN ? AND ?
                   AND failed=0 AND canceled=0 AND auth_type='oauth' AND latency_ms BETWEEN 0 AND ?"""
        for end, source, *split in db.execute(sql,(kind,round((start-600)*1000)-MAX_REQUEST_MS-MATCH_MS,
                                                    round(at*1000)+MATCH_MS,MAX_REQUEST_MS)):
            candidates = counts.get(tuple(split))
            if not candidates or split[-1] <= 0 or split[5] > split[2]: continue
            hits = [i for i, t in candidates if abs(end - t) <= MATCH_MS]
            for i in hits:
                if i in needed:
                    owners[i].append(identity(source) if len(hits) == 1 else None)
    groups = {}
    for i in sorted(needed):
        possibles = owners[i]
        email = possibles[0] if len(possibles) == 1 else None
        group = groups.setdefault(email, dict(source=email, requests=0, tokens=0, lastAt=rows[i][2]))
        group['requests'] += 1
        group['tokens'] += rows[i][-1]
    return {'groups':list(groups.values())}


def codex_history(data):
    """Keep unknown calls visible. Only exact, observed ledger entries get a name."""
    at = data['at']
    start = at-7*86400
    times = response_times(data, start)
    groups = {}
    with reader(data['live'], 4) as db:
        db.execute('ATTACH DATABASE ? AS ledger', (Path(data['ledger']).resolve().as_uri()+'?mode=ro',))
        rows = db.execute("""SELECT l.id, l.account, l.turn_at, json_extract(e.usage,'$.total_tokens'), e.at
            FROM events e LEFT JOIN ledger.events l ON e.id=l.id AND e.at=l.at
            WHERE e.session=? AND e.at>? AND e.at<=? ORDER BY e.at DESC""", (data['session'],start,at))
        for ident, account, turn_at, tokens, when in rows:
            # An observation at token_count may describe a later login, after a
            # long tool call. Use only a response linked by its exact counter ID.
            end = times.get(ident)
            if end and (turn_at or 0) <= end <= when:
                seen = account_at(db, end)
                if seen:
                    account = seen if account in (None,seen) else None
            group = groups.setdefault(account, dict(accountId=account, requests=0, tokens=0, lastAt=when))
            group['requests'] += 1
            group['tokens'] += tokens
    return {'groups':list(groups.values())}


def lookup(data):
    items = data['sessions']
    routing = {}
    status = {}
    if data.get('t3'):
        drivers = {'codex':'codex', 'easycli':'codex', 'claude-code':'claudeAgent'}
        keys = {i:(row['nativeId'], drivers[row['provider']]) for i, row in enumerate(items)
                if row['provider'] in drivers and isinstance(row.get('nativeId'), str) and row['nativeId']}
        try:
            by_id = t3_routes(data['t3'], set(keys.values()))
            for i, key in keys.items():
                if key in by_id:
                    routing[i] = {'t3': by_id[key]}
            status['t3'] = 'ready'
        except FileNotFoundError: status['t3'] = 'missing'
        except SOURCE_ERRORS: status['t3'] = 'unavailable'
    if data.get('proxy'):
        try:
            for i, result in proxy_routes(data['proxy'], items).items():
                routing.setdefault(i, {})['proxy'] = result
            status['proxy'] = 'ready'
        except FileNotFoundError: status['proxy'] = 'missing'
        except SOURCE_ERRORS: status['proxy'] = 'unavailable'
    return {'routes': routing, 'status': status}


if __name__ == '__main__':
    data = json.load(sys.stdin)
    if data.get('history'):
        result = codex_history(data) if data['provider'] == 'codex' else proxy_history(data)
    else:
        result = lookup(data)
    print(json.dumps(result))
