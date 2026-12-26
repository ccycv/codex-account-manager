#!/usr/bin/env python3
"""Per-request usage index for the Usage page: local coding tool logs.

Stores counters, model names, speed and cost estimates only. Prompt, completion and
reasoning text are never parsed beyond the usage-bearing records and never persisted.
Run with a JSON command on stdin: {"cmd": "index"|"query", ...}.
"""
from contextlib import closing
import bisect
import datetime as dt
import hashlib
import json
import math
import os
import re
import sqlite3
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from zstdlines import decompressed  # noqa: E402  (shared with live-sessions.py)
from rates import rates_for  # noqa: E402
from locks import exclusive  # noqa: E402
from cachedb import recovering  # noqa: E402

PRICING = json.loads(Path(__file__).with_name('session-pricing.json').read_text())
HORIZON = 92 * 86400
FORMAT = '2'
PROVIDERS = {'codex': 'Codex', 'claude-code': 'Claude Code', 'easycli': 'Codex · EasyCLI', 'opencode': 'OpenCode'}
RANGES = {'24h': (86400, 'hour'), '7d': (7 * 86400, 'hour4'), '30d': (30 * 86400, 'day'), '90d': (90 * 86400, 'day')}
COLUMNS = ('id', 'provider', 'account', 'at', 'session', 'project', 'model', 'speed', 'input', 'cache_read', 'cache_write',
           'cache_write_1h', 'output', 'reasoning', 'c_input', 'c_read', 'c_write', 'c_output', 'savings', 'priced', 'reported_cost')


def stamp(value):
    try: return dt.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
    except (ValueError, TypeError, AttributeError): return None


def count(value):
    return value if type(value) is int and value >= 0 else 0


def pricing_version(table):
    return hashlib.sha256(json.dumps(table, sort_keys=True).encode()).hexdigest()[:16]


def opencode_rates(model):
    # Match exact routed IDs first. Never price a custom variant as its base
    # model just because they share a prefix (e.g. gpt-5 and gpt-5-mini).
    key = (model or '').lower()
    rates = PRICING['opencode']['models'].get(key)
    if rates: return rates
    key = re.sub(r'^(openai|anthropic)/', '', key)
    key = re.sub(r'-(?:\d{4}-\d{2}-\d{2}|\d{8})$', '', key)
    if key.startswith('claude-'):
        return PRICING['anthropic']['models'].get(key.replace('.', '-'))
    return PRICING['models'].get(key)


def price(provider, model, speed, r):
    """Return (input, cache read, cache write, output, savings) in USD, or None when a rate is unknown."""
    if provider == 'opencode':
        rates = opencode_rates(model)
        if rates and rates.get('splitOnly') and not r.get('reported_cost'): return None
    elif provider in ('codex', 'easycli'):
        rates = rates_for(PRICING['models'], model)
    else:
        rates = rates_for(PRICING['anthropic']['models'], model)
    if not rates: return None
    total_input = r['input'] + r['cache_read'] + r['cache_write']
    p = rates['long'] if 'long' in rates and total_input > rates['threshold'] else rates['short']
    if len(p) == 4:
        p_in, p_read, p_write, p_out = p
        writes = ((r['cache_write'], p_write),)
        multiplier = 1
    else:
        p_in, p_read, p_w5, p_w1h, p_out = p
        writes = ((r['cache_write'] - r['cache_write_1h'], p_w5), (r['cache_write_1h'], p_w1h))
        multiplier = PRICING['anthropic'].get('fastMultiplier', 2) if speed == 'fast' else 1
    if any(n and rate is None for n, rate in ((r['input'], p_in), (r['cache_read'], p_read), (r['output'], p_out), *writes)):
        return None
    m = multiplier / 1e6
    write = sum(n * (rate or 0) for n, rate in writes) * m
    return (r['input'] * p_in * m, r['cache_read'] * p_read * m, write, r['output'] * p_out * m,
            r['cache_read'] * max(0, p_in - p_read) * m)


def cost_fields(provider, model, speed, r):
    split = price(provider, model, speed, r)
    reported = r.get('reported_cost')
    if reported is not None and (not split or not math.isclose(sum(split[:4]), reported, abs_tol=1e-12)):
        # A custom or discounted price without a matching breakdown belongs
        # in its own bucket, never in input/output or on top of a list price.
        return (None,) * 5 + (1,)
    return (*(split or (None,) * 5), int(split is not None))


def connect(root):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(root, 0o700)
    path = root / 'usage.sqlite'
    db = sqlite3.connect(path.resolve().as_uri(), uri=True, timeout=20)
    os.chmod(path, 0o600)
    db.execute('PRAGMA journal_mode=WAL')
    db.executescript('''
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY,provider TEXT,path TEXT,offset INTEGER,state TEXT,size INTEGER,mtime REAL);
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,provider TEXT,account TEXT,at REAL,session TEXT,project TEXT,model TEXT,speed TEXT,
        input INTEGER,cache_read INTEGER,cache_write INTEGER,cache_write_1h INTEGER,output INTEGER,reasoning INTEGER,
        c_input REAL,c_read REAL,c_write REAL,c_output REAL,savings REAL,priced INTEGER);
      CREATE INDEX IF NOT EXISTS request_time ON requests(at);
    ''')
    meta = dict(db.execute('SELECT key,value FROM meta'))
    if meta.get('format') != FORMAT:
        db.executescript('DROP TABLE requests; DELETE FROM files;')
        db.execute('''CREATE TABLE requests(id TEXT PRIMARY KEY,provider TEXT,account TEXT,at REAL,session TEXT,project TEXT,model TEXT,speed TEXT,
          input INTEGER,cache_read INTEGER,cache_write INTEGER,cache_write_1h INTEGER,output INTEGER,reasoning INTEGER,
          c_input REAL,c_read REAL,c_write REAL,c_output REAL,savings REAL,priced INTEGER)''')
        db.execute('CREATE INDEX IF NOT EXISTS request_time ON requests(at)')
        db.execute("INSERT OR REPLACE INTO meta VALUES ('format',?)", (FORMAT,))
        db.execute("INSERT OR REPLACE INTO meta VALUES ('started',?)", (str(time.time()),))
    db.execute("""CREATE INDEX IF NOT EXISTS recent_tools ON requests(at DESC)
                  WHERE provider IN ('opencode','claude-code')""")
    # Preserve the existing request history and avoid rewriting unrelated providers.
    standard = pricing_version({k: v for k, v in PRICING.items() if k != 'opencode'})
    opencode_version = pricing_version(PRICING['opencode'])
    if meta.get('pricing') != standard or meta.get('opencodePricing') != opencode_version:
        if not db.in_transaction: db.execute('BEGIN IMMEDIATE')
        if 'reported_cost' not in {row[1] for row in db.execute('PRAGMA table_info(requests)')}:
            db.execute('ALTER TABLE requests ADD COLUMN reported_cost REAL')
            db.execute("DELETE FROM meta WHERE key LIKE 'opencode:%'")  # re-read existing message costs
        reprice(db, only_opencode=meta.get('pricing') == standard)
        db.executemany("INSERT OR REPLACE INTO meta VALUES (?,?)", [('pricing', standard), ('opencodePricing', opencode_version)])
    db.commit()
    return db


def reprice(db, only_opencode=False):
    where = " WHERE provider='opencode'" if only_opencode else ''
    rows = db.execute('SELECT id,provider,model,speed,input,cache_read,cache_write,cache_write_1h,output,reported_cost FROM requests' + where + ' ORDER BY rowid')
    sql = 'UPDATE requests SET c_input=?,c_read=?,c_write=?,c_output=?,savings=?,priced=? WHERE id=?'
    updates = []
    for rid, provider, model, speed, i, cr, cw, cw1, o, reported in rows:
        r = dict(input=i, cache_read=cr, cache_write=cw, cache_write_1h=cw1, output=o, reported_cost=reported)
        updates.append((*cost_fields(provider, model, speed, r), rid))
        if len(updates) == 4096:
            db.executemany(sql, updates)
            updates.clear()
    db.executemany(sql, updates)


def store(db, provider, account, key, at, session, project, model, speed, r, replace=False):
    cost = cost_fields(provider, model, speed, r)
    values = (key, provider, account, at, session, project, model, speed, r['input'], r['cache_read'], r['cache_write'],
              r['cache_write_1h'], r['output'], r['reasoning'], *cost, r.get('reported_cost'))
    verb = 'INSERT OR REPLACE' if replace else 'INSERT OR IGNORE'
    db.execute(f'{verb} INTO requests VALUES ({",".join("?" * len(COLUMNS))})', values)


def codex_initial(fid):
    return dict(session=fid, created=0, provider='unknown', project='', turn=None, model=None, previous=None, meta=False)


def codex_line(db, line, state, cutoff):
    # Fast reject of content-bearing lines; only metadata and counters are parsed.
    if b'"type":"response_item"' in line[:100]: return
    if not any(m in line for m in (b'"session_meta"', b'"turn_context"', b'"token_count"', b'"task_started"')): return
    try: event = json.loads(line)
    except (ValueError, UnicodeDecodeError): return
    if not isinstance(event, dict): return
    p = event.get('payload')
    if not isinstance(p, dict): return
    kind = event.get('type'); at = stamp(event.get('timestamp')) or 0
    if kind == 'session_meta':
        if state['meta']: return  # forks embed the parent's session_meta after their own
        state.update(meta=True, session=p.get('id') or p.get('session_id') or state['session'],
                     created=stamp(p.get('timestamp')) or at, provider=p.get('model_provider') or 'unknown',
                     project=os.path.basename(str(p.get('cwd') or '').rstrip('/')))
        return
    if at < state['created']: return  # copied pre-fork history
    if kind == 'turn_context':
        turn = p.get('turn_id')
        if turn: state['turn'] = turn
        if p.get('model'): state['model'] = p.get('model')
        if p.get('cwd') and not state['project']: state['project'] = os.path.basename(str(p['cwd']).rstrip('/'))
        return
    if kind != 'event_msg': return
    if p.get('type') == 'task_started':
        if p.get('turn_id'): state['turn'] = p['turn_id']
        return
    if p.get('type') != 'token_count': return
    info = p.get('info') or {}
    if not isinstance(info, dict): return
    total = info.get('total_token_usage') or {}; last = info.get('last_token_usage') or {}
    if not isinstance(total, dict) or not isinstance(last, dict): return
    counter = total.get('total_tokens'); n = last.get('total_tokens')
    if type(counter) is not int or counter < 0: return
    if last.get('input_tokens') == 0 and last.get('output_tokens') == 0 and n: return
    previous = state['previous']; state['previous'] = counter
    # Older saved offsets lack counter_turn. A repeat alone is insufficient
    # evidence to remove a request unless we observed both turns.
    previous_turn = state.get('counter_turn', state['turn'])
    state['counter_turn'] = state['turn']
    if type(n) is not int or not 0 < n <= counter or state['provider'] not in ('openai', 'easycli'): return
    if at < cutoff: return
    if previous == counter:
        # Older versions counted a replay at a turn boundary. Only remove the
        # exact replay from the derived index, never a similar-sized request.
        if previous_turn != state['turn']:
            key = codex_key(state, total)
            db.execute('DELETE FROM requests WHERE id=? AND at=? AND session=?', (key, at, state['session']))
        return
    i, cached, write = count(last.get('input_tokens')), count(last.get('cached_input_tokens')), count(last.get('cache_write_input_tokens'))
    if cached + write > i or not (i or count(last.get('output_tokens'))): return
    # Same identity as the durable ledger, so its account attribution joins exactly.
    key = codex_key(state, total)
    r = dict(input=i - cached - write, cache_read=cached, cache_write=write, cache_write_1h=0,
             output=count(last.get('output_tokens')), reasoning=count(last.get('reasoning_output_tokens')))
    provider = 'easycli' if state['provider'] == 'easycli' else 'codex'
    store(db, provider, None, key, at, state['session'], state['project'], state['model'], None, r)


def codex_key(state, total):
    return hashlib.sha256(json.dumps([state['turn'] or state['session'], total], sort_keys=True).encode()).hexdigest()


def repair_offsets(db):
    # Recheck only sessions that could have repeated a request across turns.
    # Keep cached requests even when their original log has since been removed.
    if db.execute("SELECT 1 FROM meta WHERE key='turnReplayScan'").fetchone(): return
    db.execute("""DELETE FROM files WHERE provider='codex' AND json_extract(state,'$.session') IN (
        SELECT session FROM requests WHERE provider='codex'
        GROUP BY session,input,cache_read,cache_write,output,reasoning HAVING COUNT(*)>1)""")
    db.execute("DELETE FROM requests WHERE provider='codex' AND input+cache_read+cache_write+output=0")
    db.execute("INSERT INTO meta VALUES ('turnReplayScan','1')")
    db.commit()


def claude_line(db, line, state, cutoff):
    if b'"usage"' not in line or b'"assistant"' not in line: return
    try: event = json.loads(line)
    except (ValueError, UnicodeDecodeError): return
    if not isinstance(event,dict) or event.get('type') != 'assistant': return
    m = event.get('message')
    if not isinstance(m, dict) or not isinstance(m.get('usage'), dict): return
    model = m.get('model')
    if not isinstance(model, str) or not model.startswith('claude'): return  # skips "<synthetic>" placeholders
    at = stamp(event.get('timestamp'))
    if at is None or at < cutoff: return
    u = m['usage']
    write = count(u.get('cache_creation_input_tokens'))
    split = u.get('cache_creation') if isinstance(u.get('cache_creation'), dict) else {}
    r = dict(input=count(u.get('input_tokens')), cache_read=count(u.get('cache_read_input_tokens')), cache_write=write,
             cache_write_1h=min(write, count(split.get('ephemeral_1h_input_tokens'))), output=count(u.get('output_tokens')),
             reasoning=count((u.get('output_tokens_details') or {}).get('thinking_tokens')))
    if not any(r.values()): return
    # Claude Code writes one line per content block with the same message usage: one request, counted once.
    ident = f"{m.get('id') or ''}:{event.get('requestId') or ''}"
    if ident == ':': ident = event.get('uuid') or line.decode('utf-8', 'replace')
    key = hashlib.sha256(('claude:' + ident).encode()).hexdigest()
    speed = 'fast' if u.get('speed') == 'fast' else 'standard'
    project = os.path.basename(str(event.get('cwd') or '').rstrip('/'))
    store(db, 'claude-code', state.get('account'), key, at, event.get('sessionId') or state['session'], project, model, speed, r, replace=True)


def claude_account(home):
    return 'claude:' + (home.name or 'default')


def sources(codex_home, claude_homes, now, extra_homes=()):
    found = []
    groups = [('codex', None, [home / folder for home in dict.fromkeys([codex_home, *extra_homes])
                               for folder in ('sessions', 'archived_sessions')])]
    groups += [('claude-code', claude_account(h), [h / 'projects']) for h in claude_homes]
    for provider, account, roots in groups:
        for base in roots:
            for root, dirs, names in os.walk(base):
                dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(root, d))]
                for name in names:
                    # Codex compresses finished rollouts to .jsonl.zst; those are read once, whole.
                    if not (name.endswith('.jsonl') or (provider == 'codex' and name.endswith('.jsonl.zst'))): continue
                    path = os.path.join(root, name)
                    try:
                        if os.path.islink(path): continue
                        stat = os.stat(path)
                    except OSError: continue  # moved or archived while walking
                    if stat.st_mtime < now - HORIZON: continue
                    found.append((stat.st_mtime, provider, path, stat, account))
    found.sort(reverse=True)  # recent activity first, then historical backfill
    return found


def index(db, codex_home, claude_homes, budget, now, extra_homes=(), opencode_paths=()):
    repair_offsets(db)
    cutoff = now - HORIZON
    consumed = pending = unreadable = 0
    zstd = True
    for _, provider, path, stat, account in sources(codex_home, claude_homes, now, extra_homes):
        fid = f'{stat.st_dev}:{stat.st_ino}'
        fresh = lambda: codex_initial(fid) if provider == 'codex' else {'session': fid, 'account': account}
        row = db.execute('SELECT offset,state FROM files WHERE id=?', (fid,)).fetchone()
        offset, state = (row[0], json.loads(row[1])) if row else (0, fresh())
        if stat.st_size < offset:  # rewritten: request IDs suppress anything already counted
            offset, state = 0, fresh()
        if stat.st_size == offset: continue
        if consumed >= budget or (path.endswith('.zst') and not zstd):
            pending += stat.st_size - offset; continue
        parse = codex_line if provider == 'codex' else claude_line
        try:
            if path.endswith('.zst'):
                consumed += decompressed(path, lambda line: parse(db, line, state, cutoff))
                offset = stat.st_size  # compressed rollouts are final: done
            else:
                with open(path, 'rb') as stream:
                    stream.seek(offset)
                    while consumed < budget:
                        line = stream.readline()
                        if not line or not line.endswith(b'\n'): break  # keep the offset before a partial write
                        consumed += len(line); offset = stream.tell()
                        parse(db, line, state, cutoff)
        except LookupError:
            zstd = False; unreadable += 1; pending += stat.st_size; continue
        except RuntimeError:
            unreadable += 1; offset = stat.st_size  # corrupt archive: skip it rather than retry forever
            db.rollback()
        except OSError: continue
        db.execute('INSERT OR REPLACE INTO files VALUES (?,?,?,?,?,?,?)', (fid, provider, path, offset, json.dumps(state), stat.st_size, stat.st_mtime))
        pending += max(0, stat.st_size - offset)
        db.commit()
    failed = 0
    for source in opencode_paths:
        try:
            with db: opencode(db, source, now)
        except (sqlite3.Error, OSError, ValueError):
            failed += 1
    db.execute("INSERT OR REPLACE INTO meta VALUES ('openCodeErrors',?)", (str(failed),))
    db.execute('DELETE FROM requests WHERE at<?', (cutoff,))
    db.execute("DELETE FROM files WHERE mtime<?", (cutoff,))
    for key, value in (('pendingBytes', pending), ('scannedAt', time.time()), ('unreadable', unreadable), ('zstd', int(zstd))):
        db.execute('INSERT OR REPLACE INTO meta VALUES (?,?)', (key, str(value)))
    db.commit()
    return {'pendingBytes': pending, 'consumed': consumed}


def opencode(db, path, now):
    """Read both OpenCode schema generations. Migrated messages keep the same ID."""
    if not path.is_file() or path.is_symlink(): return
    key_name = 'opencode:' + hashlib.sha256(str(path).encode()).hexdigest()
    wal = Path(str(path) + '-wal')
    signature = str((path.stat().st_mtime_ns, wal.stat().st_mtime_ns if wal.exists() else None))
    if db.execute('SELECT value FROM meta WHERE key=?', (key_name,)).fetchone() == (signature,): return
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=1)) as source:
        tables = {r[0] for r in source.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        source.execute('BEGIN')
        for table, sessions, model in [('message', 'session', '$.modelID'), ('session_message', 'session_v2', '$.model.id')]:
            if table not in tables: continue
            role = "m.type='assistant'" if table == 'session_message' else "json_extract(m.data,'$.role')='assistant'"
            directory, join = "''", ''
            if sessions in tables:
                directory, join = 's.directory', f'LEFT JOIN {sessions} s ON s.id=m.session_id'
            sql = f"""SELECT m.id,m.session_id,m.time_created,{directory},json_extract(m.data,'{model}'),
                          json_extract(m.data,'$.tokens'),json_extract(m.data,'$.cost') FROM {table} m {join}
                          WHERE m.time_created>=? AND {role}"""
            for mid, sid, created, cwd, name, raw, cost in source.execute(sql, (int((now-HORIZON)*1000),)):
                if not mid or not raw: continue
                u = json.loads(raw)
                if not isinstance(u, dict): continue
                cache = u['cache'] if isinstance(u.get('cache'), dict) else {}
                # OpenCode records reasoning separately from visible output.
                reasoning = count(u.get('reasoning'))
                r = dict(input=count(u.get('input')), cache_read=count(cache.get('read')),
                         cache_write=count(cache.get('write')), cache_write_1h=0,
                         output=count(u.get('output')) + reasoning, reasoning=reasoning)
                if not any(r.values()): continue
                if type(cost) in (float, int) and math.isfinite(cost) and cost > 0:
                    r['reported_cost'] = cost
                key = hashlib.sha256(('opencode:' + mid).encode()).hexdigest()
                store(db, 'opencode', None, key, created/1000, sid, os.path.basename((cwd or '').rstrip('/')),
                      name if isinstance(name, str) else None, None, r, replace=True)
        db.execute('INSERT OR REPLACE INTO meta VALUES (?,?)', (key_name, signature))


def buckets(span, unit, now):
    """Bucket start times in local time, oldest first, ending with the bucket containing now."""
    local = dt.datetime.fromtimestamp(now)
    if unit == 'day':
        day = local.replace(hour=0, minute=0, second=0, microsecond=0)
        days = span // 86400
        return [(day - dt.timedelta(days=i)).timestamp() for i in reversed(range(days))], 86400
    size = 3600 if unit == 'hour' else 4 * 3600
    hour = local.replace(minute=0, second=0, microsecond=0)
    if unit == 'hour4': hour -= dt.timedelta(hours=hour.hour % 4)
    # Fixed elapsed hours, including both partial clock intervals and DST transitions.
    end = hour.timestamp()
    return [end - i * size for i in reversed(range(span // size + 1))], size


def empty():
    return dict(cost=0.0, tokens=0, requests=0, input=0, cacheRead=0, cacheWrite=0, output=0, reasoning=0,
                costInput=0.0, costRead=0.0, costWrite=0.0, costOutput=0.0, costUnsplit=0.0, savings=0.0, unpriced=0, unpricedTokens=0)


def add(target, row):
    (n, i, cr, cw, o, rs, ci, cre, cwr, co, sv, unpriced, unpriced_tokens, unsplit) = row
    tokens = i + cr + cw + o
    target['requests'] += n; target['tokens'] += tokens; target['input'] += i; target['cacheRead'] += cr
    target['cacheWrite'] += cw; target['output'] += o; target['reasoning'] += rs
    target['costInput'] += ci; target['costRead'] += cre; target['costWrite'] += cwr; target['costOutput'] += co
    target['costUnsplit'] += unsplit
    target['cost'] += ci + cre + cwr + co + unsplit; target['savings'] += sv
    target['unpriced'] += unpriced; target['unpricedTokens'] += unpriced_tokens



def query(db, ledger_path, params, now):
    span, unit = RANGES.get(params.get('range'), RANGES['24h'])
    provider = params.get('provider') if params.get('provider') in PROVIDERS else 'all'
    account = params.get('account') or 'all'
    starts, size = buckets(span, unit, now)
    start = now - span if unit != 'day' else starts[0]
    attached = False
    if ledger_path and Path(ledger_path).exists():
        try:
            db.execute('ATTACH DATABASE ? AS ledger', (Path(ledger_path).as_uri() + '?mode=ro',))
            attached = True
        except sqlite3.Error: attached = False
    account_expr = ("CASE WHEN r.provider='codex' THEN COALESCE(e.account,'unassigned') ELSE COALESCE(r.account,r.provider) END" if attached
                    else "CASE WHEN r.provider='codex' THEN 'unassigned' ELSE COALESCE(r.account,r.provider) END")
    join = 'LEFT JOIN ledger.events e ON e.id=r.id' if attached else ''
    where, args = ['r.at>=?', 'r.at<=?'], [start, now]
    if provider != 'all': where.append('r.provider=?'); args.append(provider)
    if account != 'all':
        where.append(f'{account_expr}=?'); args.append(account)
    sql_where = ' AND '.join(where)
    measures = ('COUNT(*),SUM(r.input),SUM(r.cache_read),SUM(r.cache_write),SUM(r.output),SUM(r.reasoning),'
                'TOTAL(r.c_input),TOTAL(r.c_read),TOTAL(r.c_write),TOTAL(r.c_output),TOTAL(r.savings),'
                'SUM(r.priced=0),SUM(CASE WHEN r.priced=0 THEN r.input+r.cache_read+r.cache_write+r.output ELSE 0 END),'
                'TOTAL(CASE WHEN r.c_input IS NULL THEN r.reported_cost END)')
    # Keep request and session counts on the same snapshot during a background import.
    db.execute('SAVEPOINT usage_counts')
    try:
        rows = db.execute(f'''SELECT r.provider,CAST(r.at/900 AS INTEGER),r.model,{account_expr},r.project,COALESCE(r.speed,'unknown'),{measures}
                              FROM requests r {join} WHERE {sql_where}
                              GROUP BY 1,2,3,4,5,6''', args).fetchall()
        sessions = dict(db.execute(f'SELECT r.provider,COUNT(DISTINCT r.session) FROM requests r {join} WHERE {sql_where} GROUP BY 1', args).fetchall())
    finally:
        db.execute('RELEASE usage_counts')
    total = empty(); by_provider = {}; series = [{'t': t, 'providers': {}} for t in starts]
    groups = {'model': {}, 'account': {}, 'project': {}}; speeds = {}
    unpriced_models = set()
    for prov, quarter, model, acct, project, speed, *values in rows:
        values = [v or 0 for v in values]
        add(total, values)
        add(by_provider.setdefault(prov, empty()), values)
        i = bisect.bisect_right(starts, quarter * 900) - 1
        if i >= 0: add(series[i]['providers'].setdefault(prov, empty()), values)
        for kind, key in (('model', model or 'Unknown model'), ('account', acct), ('project', project or 'No project')):
            entry = groups[kind].setdefault((key, prov), empty())
            add(entry, values)
        add(speeds.setdefault(speed, empty()), values)
        if values[11]: unpriced_models.add(model or 'Unknown model')
    def ranked(kind):
        out = [dict(key=k, provider=p, **v) for (k, p), v in groups[kind].items()]
        return sorted(out, key=lambda r: (r['cost'], r['tokens']), reverse=True)
    meta = dict(db.execute('SELECT key,value FROM meta'))
    oldest = db.execute('SELECT MIN(at) FROM requests').fetchone()[0]
    if attached:
        try: accounts = [dict(id=a, label=l, email=e, connected=bool(c)) for a, l, e, c in db.execute('SELECT id,label,email,connected FROM ledger.accounts')]
        except sqlite3.Error: accounts = []
        db.execute('DETACH DATABASE ledger')
    else: accounts = []
    return dict(
        range=params.get('range') if params.get('range') in RANGES else '24h', provider=provider, account=account,
        start=start, end=now, bucket=unit, bucketSeconds=size,
        totals=dict(total, sessions=sum(sessions.values())),
        providers=[dict(id=p, name=PROVIDERS[p], sessions=sessions.get(p, 0), **v) for p, v in sorted(by_provider.items(), key=lambda kv: -kv[1]['cost'])],
        series=series, speeds=speeds,
        breakdown=dict(model=ranked('model'), account=ranked('account'), project=ranked('project')),
        unpricedModels=sorted(unpriced_models), accounts=accounts,
        otherAccounts=[p for (p,) in db.execute("SELECT DISTINCT provider FROM requests WHERE provider IN ('easycli','opencode') ORDER BY provider")],
        claudeAccounts=[a for (a,) in db.execute("SELECT DISTINCT account FROM requests WHERE provider='claude-code' AND account IS NOT NULL ORDER BY account")],
        index=dict(openCodeErrors=int(meta.get('openCodeErrors', 0)), pendingBytes=int(meta.get('pendingBytes', 0)), scannedAt=float(meta.get('scannedAt', 0)),
                   unreadable=int(meta.get('unreadable', 0)), zstd=meta.get('zstd', '1') == '1',
                   oldest=oldest, horizonDays=HORIZON // 86400),
        pricing=dict(openai=dict(checkedAt=PRICING['checkedAt'], source=PRICING['source']),
                     anthropic=dict(checkedAt=PRICING['anthropic']['checkedAt'], source=PRICING['anthropic']['source'])),
        generatedAt=time.time())


def main():
    os.umask(0o077)
    data = json.load(sys.stdin)
    root = Path(data['root']) / 'usage-index'
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    now = data.get('now') or time.time()
    path = str(root / 'usage.sqlite')

    def run(work):
        def go():
            db = connect(root)
            try: return work(db)
            finally: db.close()
        # Derived from local logs: a corrupt index is moved aside and rebuilt, not left failing.
        return recovering(path, go)

    if data.get('cmd') == 'query':
        print(json.dumps(run(lambda db: query(db, data.get('ledger'), data.get('params') or {}, now)))); return
    # Serialize index passes, including separate processes.
    with open(root / 'index.lock', 'a') as lock:
        exclusive(lock)
        homes = data.get('claudeHomes') or ([data['claudeHome']] if data.get('claudeHome') else [])
        print(json.dumps(run(lambda db: index(db, Path(data['codexHome']), [Path(h) for h in homes], data.get('budget', 256 * 1024 * 1024), now,
            [Path(h) for h in data.get('extraHomes', [])], [Path(p) for p in data.get('openCodePaths', [])]))))


if __name__ == '__main__': main()
