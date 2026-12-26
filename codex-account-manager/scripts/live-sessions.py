#!/usr/bin/env python3
"""Read local session metadata/counters. Never persist prompts or model reasoning text."""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import time

sys.path.insert(0, str(Path(__file__).parent))
from zstdlines import decompressed  # noqa: E402  (Codex compresses finished rollouts)
from rates import rates_for  # noqa: E402
from observed import account_at  # noqa: E402
from cachedb import recovering  # noqa: E402

PRICING = json.loads(Path(__file__).with_name('session-pricing.json').read_text())
FIELDS = ('input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens')

def stamp(s):
    try: return dt.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()
    except (ValueError, AttributeError, TypeError): return None

def estimate(model, usage):
    rates = rates_for(PRICING['models'], model)
    if not rates: return None
    for k in ('input_tokens', 'cached_input_tokens', 'output_tokens'):
        if type(usage.get(k)) is not int or usage[k] < 0: return None
    i, c, o = (usage[k] for k in ('input_tokens', 'cached_input_tokens', 'output_tokens'))
    w = usage.get('cache_write_input_tokens', 0)
    if type(w) is not int or w < 0 or c+w > i: return None
    if i + o == 0 and usage.get('total_tokens', 0) > 0: return None
    prices = rates['long'] if 'long' in rates and i > rates['threshold'] else rates['short']
    counts = (i-c-w, c, w, o)
    if any(n and p is None for n, p in zip(counts, prices)): return None
    return sum(n*(p or 0) for n,p in zip(counts, prices))/1e6

def connect(root):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    file = root/'sessions.sqlite'
    db = sqlite3.connect(file, timeout=10)
    os.chmod(file, 0o600)
    db.executescript('''
      CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,identity TEXT,offset INTEGER,state TEXT,live TEXT,size INTEGER,mtime REAL);
      CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,session TEXT,turn TEXT,at REAL,model TEXT,effort TEXT,usage TEXT,cost REAL);
      CREATE INDEX IF NOT EXISTS session_events ON events(session,at);
      CREATE TABLE IF NOT EXISTS summaries(session TEXT PRIMARY KEY, through INTEGER, turn TEXT, totals TEXT, latest TEXT);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT);
    ''')
    if not db.execute("SELECT 1 FROM meta WHERE key='format' AND value='2'").fetchone():
        # Rebuild this derived session index after the fork-metadata parser fix.
        # The independent durable local-usage ledger is never modified.
        db.executescript("DELETE FROM events; DELETE FROM files; DELETE FROM summaries; INSERT OR REPLACE INTO meta VALUES ('format','2');")
        db.commit()
    pricing = hashlib.sha256(json.dumps(PRICING['models'], sort_keys=True).encode()).hexdigest()
    if not db.execute("SELECT 1 FROM meta WHERE key='prices' AND value=?", (pricing,)).fetchone():
        db.execute('DELETE FROM summaries')
        db.execute("INSERT OR REPLACE INTO meta VALUES ('prices',?)", (pricing,))
        db.commit()
    return db


def reconcile_counters(db, root):
    # Some earlier scans saw a zero-split placeholder before a complete copy of
    # the same request. Repair only exact event IDs from the local request index.
    path = root / 'usage-index/usage.sqlite'
    if not path.is_file() or db.execute("SELECT 1 FROM meta WHERE key='matchedSplits'").fetchone(): return
    try:
        index = sqlite3.connect(path.resolve().as_uri()+'?mode=ro', uri=True, timeout=.5)
        try:
            if not index.execute("SELECT 1 FROM meta WHERE key='pendingBytes' AND value='0'").fetchone(): return
            rows = db.execute('''SELECT id, session FROM events WHERE json_extract(usage,'$.input_tokens')=0
                               AND json_extract(usage,'$.output_tokens')=0 AND json_extract(usage,'$.total_tokens')>0''').fetchall()
            for key, sid in rows:
                match = index.execute('''SELECT model, input, cache_read, cache_write, output, reasoning, at
                  FROM requests WHERE id=? AND session=? AND provider IN ('codex','easycli')''', (key, sid)).fetchone()
                if not match: continue
                model, i, read, write, o, reasoning, at = match
                tokens = i + read + write + o
                if tokens <= 0: continue
                usage = dict(zip(FIELDS, (i+read+write, read, write, o, reasoning, tokens)))
                db.execute('UPDATE events SET usage=?, cost=?, model=?, at=? WHERE id=?',
                           (json.dumps(usage), estimate(model, usage), model, at, key))
                db.execute('DELETE FROM summaries WHERE session=?', (sid,))
            db.execute("INSERT OR REPLACE INTO meta VALUES ('matchedSplits','1')")
            db.commit()
        finally: index.close()
    except sqlite3.Error:
        db.rollback()  # A busy or old usage index must not block live activity.


def initial(sid):
    return dict(session=sid,created=0,provider='unknown',turn=None,turnAt=None,model=None,effort=None,previous=None,at=0,status='unknown', response=None, resetHint=None)


def weekly_reset(payload):
    limits = payload.get('rate_limits')
    if not isinstance(limits, dict) or limits.get('limit_id') != 'codex': return None
    for key in ('primary', 'secondary'):
        window = limits.get(key)
        if not isinstance(window, dict) or window.get('window_minutes') != 10080: continue
        reset = window.get('resets_at')
        if type(reset) is int and reset > 0: return reset
    return None


def response_key(at, model, usage):
    return [at, model, usage.get('input_tokens'), usage.get('output_tokens'),
            usage.get('cached_input_tokens'), usage.get('cache_write_input_tokens', 0),
            usage.get('reasoning_output_tokens'), usage.get('total_tokens')]


def consume(line, state, db=None):
    # Fast reject content lines. Parsed payloads are restricted to metadata only.
    if not any(x in line for x in (b'"session_meta"',b'"turn_context"',b'"token_count"',b'"token_usage_record"',b'"task_started"',b'"task_complete"',b'"turn_aborted"')): return
    try: r=json.loads(line)
    except (ValueError, UnicodeDecodeError): return
    if not isinstance(r,dict): return
    p=r.get('payload')
    if not isinstance(p,dict): return
    kind=r.get('type'); at=stamp(r.get('timestamp')) or 0
    if kind=='session_meta':
        if state.get('metadataSeen'): return # Forks embed the parent session_meta after their own.
        state['metadataSeen']=True
        creator = p.get('creator_account_id')
        if isinstance(creator, str) and len(creator) <= 128: state['creator'] = creator
        state['fromT3'] = p.get('originator') == 'T3 Code'
        state.update(session=p.get('id') or p.get('session_id') or state['session'],created=stamp(p.get('timestamp')) or at,provider=p.get('model_provider') or 'unknown',project=Path(p.get('cwd') or '').name)
        return
    if at < state['created']: return
    if kind == 'token_usage_record':
        # This event precedes tool execution, which can delay token_count by minutes.
        # Use the real response time for matching only. Never count the tokens again.
        if (at and p.get('thread_id') == state['session'] and p.get('turn_id') and
                isinstance(p.get('usage'), dict) and isinstance(p.get('model'), str)):
            u = {k:v for k,v in p['usage'].items() if k in FIELDS and type(v) is int and v >= 0}
            state['response'] = [p['turn_id'], response_key(at, p['model'], u)]
        return
    if kind=='turn_context':
        turn=p.get('turn_id')
        if turn and turn!=state['turn']:
            state.update(turn=turn,turnAt=at,status='active')
        state.update(model=p.get('model'),effort=p.get('effort'),at=max(state['at'],at))
        return
    if kind!='event_msg': return
    event=p.get('type')
    if event=='task_started':
        state.update(turn=p.get('turn_id'),turnAt=stamp(p.get('started_at')) or at,status='active',at=at)
        return
    if event in ('task_complete','turn_aborted'):
        if not p.get('turn_id') or not state['turn'] or p['turn_id']==state['turn']:
            state.update(status='finished' if event=='task_complete' else 'interrupted',at=at)
        return
    if event!='token_count': return
    state['at']=max(state['at'],at)
    info=p.get('info') or {}
    if not isinstance(info,dict): return
    total=info.get('total_token_usage') or {};usage=info.get('last_token_usage') or {}
    if not isinstance(total,dict) or not isinstance(usage,dict): return
    counter=total.get('total_tokens');n=usage.get('total_tokens')
    if type(counter) is not int or counter<0: return
    if usage.get('input_tokens') == 0 and usage.get('output_tokens') == 0 and n: return
    previous=state['previous'];state['previous']=counter
    if previous==counter or type(n) is not int or not 0<n<=counter or state['provider'] not in ('openai','easycli'): return
    if state['provider']=='openai':
        state['resetHint'] = [at, weekly_reset(p)]
    if db is None: return
    key=hashlib.sha256(json.dumps([state['turn'] or state['session'],total],sort_keys=True).encode()).hexdigest()
    usage={k:usage[k] for k in FIELDS if type(usage.get(k)) is int and usage[k]>=0}
    db.execute('INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?,?,?)',(key,state['session'],state['turn'],at,state['model'],state['effort'],json.dumps(usage),estimate(state['model'],usage)))

def candidates(home, now):
    # The app's index supplies titles/settings; no first_user_message or preview is read.
    result={}
    for file in sorted(home.glob('state_*.sqlite'),reverse=True):
        try:
            db=sqlite3.connect(file.as_uri()+'?mode=ro',uri=True,timeout=2);db.row_factory=sqlite3.Row
            columns = {r[1] for r in db.execute('PRAGMA table_info(threads)')}
            extra = ''.join(',' + field for field in ('creator_account_id','originator') if field in columns)
            for row in db.execute('SELECT id,rollout_path,title,cwd,model,reasoning_effort,updated_at' + extra + ' FROM threads WHERE model_provider IN (?,?) AND updated_at>=? ORDER BY updated_at DESC LIMIT 100',('openai','easycli',now-7*86400)):
                r=dict(row);path=r['rollout_path'] or ''
                # Codex compresses finished rollouts in place; follow the index to the .zst file.
                if path and not os.path.exists(path) and os.path.exists(path+'.zst'):path+='.zst'
                result[path]=r
            db.close();break
        except sqlite3.Error: continue
    # Include CLI sessions and files that have not reached the app index yet.
    for folder in ('sessions','archived_sessions'):
        for root,dirs,names in os.walk(home/folder):
            dirs[:]=[d for d in dirs if not os.path.islink(os.path.join(root,d))]
            for name in names:
                if not (name.endswith('.jsonl') or name.endswith('.jsonl.zst')): continue
                path=Path(root)/name
                try:
                    if path.is_symlink() or path.stat().st_mtime<now-7*86400: continue
                    if str(path) not in result: result[str(path)]={'id':name.removesuffix('.zst')[-42:-6],'title':None,'cwd':'','model':None,'reasoning_effort':None}
                except OSError: continue
    safe=[]
    for path,r in result.items():
        try:
            p=Path(path)
            if p.is_symlink() or not any(p.resolve().is_relative_to((home/f).resolve()) for f in ('sessions','archived_sessions')): continue
            stat=p.stat()
            if stat.st_mtime<now-7*86400: continue
            safe.append((stat.st_mtime,p,r))
        except OSError: continue
    return sorted(safe,key=lambda r:r[0],reverse=True)[:100]

def scan_compressed(db,path,info,stat,identity,row,budget):
    # Compressed rollouts are final: read once, whole, then reuse the stored result.
    cached = row and row[0]==identity and row[1]==stat.st_size
    if cached:
        live = json.loads(row[3])
        if 'response' in live or budget <= 0: return live,0,0
    if budget<=0:return initial(info['id']),stat.st_size,0
    state=initial(info['id'])
    try:spent=decompressed(str(path),lambda line:consume(line,state,None if cached else db))
    except (LookupError,RuntimeError):return (live,0,0) if cached else (state,stat.st_size,0)
    db.execute('INSERT OR REPLACE INTO files VALUES (?,?,?,?,?,?,?)',(str(path),identity,stat.st_size,json.dumps(state),json.dumps(state),stat.st_size,stat.st_mtime))
    return state,0,spent

def scan_file(db,path,info,budget):
    stat=path.stat();identity=f'{stat.st_dev}:{stat.st_ino}'
    row=db.execute('SELECT identity,offset,state,live,size,mtime FROM files WHERE path=?',(str(path),)).fetchone()
    if path.name.endswith('.zst'):return scan_compressed(db,path,info,stat,identity,row,budget)
    if row and row[0]==identity and row[1]<=stat.st_size:
        offset=row[1];state=json.loads(row[2]);live=json.loads(row[3])
    else:
        offset=0;state=initial(info['id']);live=initial(info['id']);row=None
    if row and 'response' not in state:
        # Upgrade pre-attribution cursors once. Never replay requests into the index.
        hint = initial(info['id'])
        with path.open('rb') as stream:
            consume(stream.readline(1024*1024), hint)
            if hint['provider'] in ('openai', 'easycli'):
                start = max(0, offset - 2*1024*1024)
                stream.seek(start)
                if start: stream.readline(offset - start)
                while stream.tell() < offset:
                    line = stream.readline(offset - stream.tell())
                    if not line: break
                    if b'"token_count"' in line[:512] or b'"token_usage_record"' in line[:512]: consume(line, hint)
        for key in ('resetHint', 'response', 'creator', 'fromT3'):
            state[key] = live[key] = hint.get(key)
        db.execute('UPDATE files SET state=?,live=? WHERE path=?', (json.dumps(state),json.dumps(live),str(path)))
    # Tail gives immediate lifecycle/model visibility during the bounded historical import.
    if row and row[0]==identity and offset==stat.st_size and row[5]==stat.st_mtime and ('project' in state or info.get('cwd')):
        return live, 0, 0
    if (not row or row[4]!=stat.st_size or row[5]!=stat.st_mtime) and stat.st_size-offset>budget:
        with path.open('rb') as f:
            tail=initial(info['id'])
            consume(f.readline(1024*1024),tail)
            start=max(0,stat.st_size-2*1024*1024)
            f.seek(start)
            if start: f.readline()
            for line in f:
                if line.endswith(b'\n'):
                    # Recent complete turns can count immediately while the older
                    # file imports. The same event IDs deduplicate the later pass.
                    # A clipped tail may start with a replay from a previous
                    # turn. Use that first counter only as a baseline until the
                    # full pass reaches it and can prove whether it was new.
                    known = not start or tail['previous'] is not None
                    consume(line,tail,db if known and tail['turn'] and tail['model'] else None)
            if tail['turn']: live=tail
            else:
                live.update(session=tail['session'],created=tail['created'],provider=tail['provider'],at=max(live['at'],tail['at']))
                if tail['status']!='unknown': live['status']=tail['status']
    if row and 'project' not in state and not info.get('cwd'):
        # Upgrade existing saved cursors without replaying the conversation.
        with path.open('rb') as stream:
            head = initial(info['id'])
            consume(stream.readline(1024 * 1024), head)
            state['project'] = head.get('project', '')
    spent=0
    with path.open('rb') as f:
        f.seek(offset)
        while spent<budget:
            line=f.readline()
            if not line or not line.endswith(b'\n'): break
            spent+=len(line);offset=f.tell();consume(line,state,db)
    if offset==stat.st_size or state['at']>live['at']: live=dict(state)
    db.execute('INSERT OR REPLACE INTO files VALUES (?,?,?,?,?,?,?)',(str(path),identity,offset,json.dumps(state),json.dumps(live),stat.st_size,stat.st_mtime))
    return live,stat.st_size-offset,spent

def empty_metrics():
    return dict(tokens=dict.fromkeys(FIELDS, 0), cost=None, unpricedRequests=0, requests=0, models={})


def add_event(summary, model, usage):
    summary['requests'] += 1
    price = estimate(model, usage)
    for k in FIELDS: summary['tokens'][k] += usage.get(k, 0)
    if price is None: summary['unpricedRequests'] += 1
    else: summary['cost'] = (summary['cost'] or 0) + price
    models = summary['models']
    models[model or 'Unknown'] = models.get(model or 'Unknown', 0) + usage.get('total_tokens', 0)


def metrics(db, sid, turn=None):
    summary = empty_metrics()
    sql = 'SELECT model, usage FROM events WHERE session=?'
    args = [sid]
    if turn is not None:
        sql += ' AND turn=?'
        args.append(turn)
    for model, usage in db.execute(sql, args):
        add_event(summary, model, json.loads(usage))
    return summary


def session_metrics(db, sid, turn):
    # Event IDs are immutable and append-only. A later import can contain older
    # timestamps, so use the insertion cursor, never a wall-clock cutoff.
    row = db.execute('SELECT through, turn, totals, latest FROM summaries WHERE session=?', (sid,)).fetchone()
    through = row[0] if row else 0
    totals = json.loads(row[2]) if row else empty_metrics()
    latest = json.loads(row[3]) if row and row[1] == turn else empty_metrics()
    advance = row and row[1] != turn
    if advance and turn:
        latest = metrics(db, sid, turn)
    for cursor, model, raw, event_turn in db.execute(
            'SELECT rowid, model, usage, turn FROM events WHERE session=? AND rowid>?', (sid, through)):
        usage = json.loads(raw)
        add_event(totals, model, usage)
        if not advance and turn and event_turn == turn:
            add_event(latest, model, usage)
        through = max(through, cursor)
    if not row or advance or row[0] != through:
        db.execute('INSERT OR REPLACE INTO summaries VALUES (?,?,?,?,?)',
                   (sid, through, turn, json.dumps(totals), json.dumps(latest)))
    return totals, latest if turn else None


# 30 consecutive 10-second buckets, aligned to the same scan for all sessions.
def recent_counts(now, rows):
    counts = [0] * 30
    for at, tokens in rows:
        if now - 300 < at <= now:
            counts[29 - int((now - at) // 10)] += tokens
    return counts


def recent_tools(root, now):
    """Reuse the request index once. Claude and OpenCode have no Codex turn lifecycle."""
    path = root / 'usage-index/usage.sqlite'
    if not path.is_file():
        return [], None
    try:
        db = sqlite3.connect(path.resolve().as_uri()+'?mode=ro', uri=True, timeout=.5)
        try:
            # One indexed range read; no join with Codex requests or proxy mirrors.
            sql = """SELECT provider, session, project, account, model, at,
                            input, cache_read, cache_write, output, reasoning,
                            COALESCE(reported_cost, c_input+c_read+c_write+c_output)
                     FROM requests WHERE at>? AND at<=? AND provider IN ('opencode','claude-code')
                     AND session IS NOT NULL AND session<>'' ORDER BY at DESC"""
            groups = {}
            activity = {}
            for provider, sid, project, account, model, at, i, read, write, o, reasoning, cost in db.execute(sql, (now-7*86400, now)):
                key = provider + ':' + sid
                if key not in groups:
                    if len(groups) >= 100:
                        continue
                    groups[key] = dict(id=key, provider=provider, title=project or ('OpenCode' if provider == 'opencode' else 'Claude Code'),
                        project=project, model=model, reasoning=None, status='recent', updatedAt=at,
                        accountId=account, pendingBytes=0, turnUsage=None, windowDays=7,
                        usage=empty_metrics())
                    if provider == 'claude-code':
                        groups[key]['requestAt'] = at
                        groups[key]['request'] = [at, model, i+read+write, o, read, write, reasoning, i+read+write+o]
                    activity[key] = []
                u = groups[key]['usage']
                total = i + read + write + o
                for field, value in zip(FIELDS, (i+read+write, read, write, o, reasoning, total)):
                    u['tokens'][field] += value
                u['requests'] += 1
                u['models'][model or 'Unknown'] = u['models'].get(model or 'Unknown', 0) + total
                if cost is None: u['unpricedRequests'] += 1
                else: u['cost'] = (u['cost'] or 0) + cost
                if at > now-300: activity[key].append((at, total))
            for key, row in groups.items():
                row['activity'] = recent_counts(now, activity[key])
            return list(groups.values()), None
        finally:
            db.close()
    except sqlite3.Error:
        return [], 'The Claude Code and OpenCode index is unavailable.'


def snapshot(db, home, root, now, budget=64*1024*1024, extra_homes=()):
    rows = []
    pending = spent = 0
    ledger = None
    ledger_path = root/'local-tracking/local-usage.sqlite'
    if ledger_path.exists():
        try: ledger = sqlite3.connect(ledger_path.as_uri()+'?mode=ro', uri=True, timeout=2)
        except sqlite3.Error: pass
    primary = home.resolve()
    homes = dict.fromkeys([primary, *(h.resolve() for h in extra_homes)])
    files = [(mtime, path, info, folder == primary) for folder in homes
             for mtime, path, info in candidates(folder, now)]
    for _, path, info, local in sorted(files, key=lambda x: x[0], reverse=True)[:100]:
        try:
            live, left, used = scan_file(db, path, info, max(0, min(8*1024*1024, budget-spent)))
            spent += used
            pending += left
            db.commit()
            status = live['status']
            if status == 'active' and (not 0 <= now-live['at'] <= 120): status = 'stale'
            account = None
            from_t3 = bool(live.get('fromT3') or info.get('originator') == 'T3 Code')
            local_login = local and not from_t3 and live['provider'] == 'openai'
            if ledger and local_login and live.get('turnAt'):
                try: account = account_at(ledger, live['turnAt'])
                except sqlite3.Error: pass
            rows.append(dict(id=live['session'], title=info.get('title') or live.get('project') or Path(info.get('cwd') or '').name or 'Untitled session',
                project=Path(info.get('cwd') or live.get('project') or '').name,
                provider={'openai': 'codex', 'easycli': 'easycli'}.get(live['provider'], 'other'),
                model=live.get('model') or info.get('model'), reasoning=live.get('effort') or info.get('reasoning_effort'),
                status=status, updatedAt=live['at'] or path.stat().st_mtime, turnStartedAt=live.get('turnAt'),
                accountId=account, pendingBytes=left, turn=live.get('turn'), localLogin=local_login,
                fromT3=from_t3, creator=live.get('creator') or info.get('creator_account_id'),
                resetHint=live.get('resetHint'), response=live.get('response')))
        except OSError: continue
    db.commit()
    unique = {}
    for row in sorted(rows, key=lambda r: r['updatedAt'], reverse=True):
        unique.setdefault(row['id'], row)
    # Calculate after all copies import to avoid partial totals for a session in two homes.
    for sid, row in unique.items():
        turn = row.pop('turn')
        local_login = row['localLogin']
        hint = row.pop('resetHint')
        response = row.pop('response')
        row['usage'], row['turnUsage'] = session_metrics(db, sid, turn)
        # Only the last completed request in this turn can supply an account hint.
        # Older requests never fill a newly started turn.
        request = last = None
        if turn and not row['pendingBytes']:
            if row['turnUsage']['requests']:
                last = db.execute('''SELECT at,model,usage FROM events WHERE session=? AND turn=?
                                     ORDER BY at DESC,rowid DESC LIMIT 1''',(sid,turn)).fetchone()
                if last: request = response_key(last[0], last[1], json.loads(last[2]))
            if response and response[0] == turn:
                # The event may be newer than the latest counters or carry their
                # earlier completion time. Never reuse the previous response's quota.
                if not request or response[1][0] > request[0]:
                    hint = None
                    request = response[1]
                elif response[1][2:] == request[2:]:
                    request = response[1]
        if request and request[0] >= (row.get('turnStartedAt') or 0):
            at = row['requestAt'] = request[0]
            if row['provider'] == 'easycli': row['request'] = request
            if row['provider'] == 'codex' and hint and last and hint[0] == last[0]:
                row['weeklyReset'] = hint[1]
            if local_login and ledger:
                try:
                    row['requestAccount'] = account_at(ledger, at)
                    if not row['requestAccount'] and not row['accountId'] and not row.get('weeklyReset'):
                        # The newest response may predate the next recorder poll. A
                        # prior observation is labelled separately and expires quickly.
                        previous = db.execute('''SELECT at FROM events WHERE session=? AND turn=?
                            AND at BETWEEN ? AND ? ORDER BY at DESC LIMIT 20''',
                            (sid,turn,max(now-120,row.get('turnStartedAt') or 0),at-0.001))
                        for item, in previous:
                            seen = account_at(ledger, item)
                            if seen:
                                row['lastObserved'] = [item, seen]
                                break
                except sqlite3.Error: pass
        row['activity'] = recent_counts(now, ((at, json.loads(u)['total_tokens']) for at, u in
            db.execute('SELECT at,usage FROM events WHERE session=? AND at>? AND at<=?', (sid, now-300, now))))
    if ledger: ledger.close()
    # Each poll has its own process. Persist summary cursors before it exits.
    db.commit()
    tools, warning = recent_tools(root, now)
    sessions = sorted([*unique.values(), *tools], key=lambda r: (r['status']=='active', r['updatedAt']), reverse=True)
    return dict(sessions=sessions, scannedAt=now, pendingBytes=pending, warning=warning,
        pricing={k: PRICING[k] for k in ('checkedAt','source','basis')},
        scope='Up to 100 recent Codex sessions, including EasyCLI, and 100 Claude Code or OpenCode sessions. Codex totals cover imported session history. Other tools show seven days.',
        statusNote='Active means an open turn with a signal in the last two minutes. Recent means a recorded request without a known turn state. Counts update when requests complete.')


def main():
    os.umask(0o077);data=json.load(sys.stdin);root=Path(data['root']);home=Path(data['codexHome'])
    def run():
        db=connect(root/'live-sessions')
        try:
            reconcile_counters(db, root)
            return snapshot(db,home,root,time.time(),extra_homes=[Path(h) for h in data.get('extraHomes', [])])
        finally:db.close()
    # This index is derived from local logs: a corrupt file is rebuilt rather than failing every scan.
    print(json.dumps(recovering(str(root/'live-sessions'/'sessions.sqlite'),run)))
if __name__=='__main__':main()
