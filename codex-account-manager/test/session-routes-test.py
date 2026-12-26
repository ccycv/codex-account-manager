import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).parent / '../scripts'))
import session_routes as routes

REQUEST = [101, 'model', 120, 10, 90, 8, 3, 130]
EVENT = dict(timestamp_ms=97000, latency_ms=4000, source='test@example.test',
             provider='codex', auth_type='oauth', failed=0, canceled=0, model='model',
             input_tokens=120, output_tokens=10, cache_read_tokens=90, cache_creation_tokens=8,
             reasoning_tokens=3, total_tokens=130)


def session(provider='easycli', sid='s', request=REQUEST):
    return dict(provider=provider, nativeId=sid, request=request)


class RouteTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.proxy = Path(tmp.name) / 'usage.db'
        self.t3 = Path(tmp.name) / 'statev2.sqlite'
        self.db = sqlite3.connect(self.proxy)
        self.addCleanup(self.db.close)
        self.db.execute('CREATE TABLE usage_events(id INTEGER PRIMARY KEY,' + ','.join(EVENT) +
                        ",api_key_display DEFAULT 'private',failure_body DEFAULT 'secret')")
        self.db.commit()

    def add(self, **kw):
        fields = {**EVENT, **kw}
        self.db.execute('INSERT INTO usage_events (' + ','.join(fields) + ') VALUES (' +
                        ','.join('?' for _ in fields) + ')', tuple(fields.values()))
        self.db.commit()

    def proxy_result(self, *sessions):
        result = routes.lookup(dict(sessions=sessions or [session()], proxy=self.proxy))
        self.assertEqual(result['status'], {'proxy': 'ready'})
        self.assertNotIn('private', json.dumps(result))
        self.assertNotIn('secret', json.dumps(result))
        return {k:v['proxy'] for k,v in result['routes'].items()}

    def test_strict_success_cache_reasoning_model_latency_and_provider(self):
        for field in ('model', 'input_tokens', 'output_tokens', 'cache_read_tokens',
                      'cache_creation_tokens', 'reasoning_tokens', 'total_tokens', 'provider',
                      'auth_type', 'failed', 'canceled', 'latency_ms'):
            self.add(**{field: 1})
        self.add(timestamp_ms=94999)
        self.add(timestamp_ms=99001)
        self.assertEqual(self.proxy_result(), {})
        self.add(timestamp_ms=95000)  # inclusive 2s limit from the completion
        self.assertEqual(self.proxy_result(), {0: {'source': 'test@example.test'}})
        self.assertEqual(self.proxy_result(session('claude-code'), session('codex'), session('opencode')), {})
        self.add(provider='claude', source='claude@example.test')
        self.assertEqual(self.proxy_result(session('claude-code')), {0: {'source':'claude@example.test'}})
        self.assertEqual(self.db.execute("SELECT count(*) FROM usage_events").fetchone()[0],16)

    def test_invalid_or_partial_request_and_non_identity_are_ignored(self):
        self.add(source='secret')
        self.assertEqual(self.proxy_result(), {})
        self.add(source='valid@example.test')
        self.assertTrue(self.proxy_result()[0]['ambiguous'])
        self.db.execute('DELETE FROM usage_events WHERE id=1')
        self.db.commit()
        bad = [[], None, [1], REQUEST[:-1], [*REQUEST[:-1], 0], [*REQUEST[:-1], '130'],
               [*REQUEST[:4],None,*REQUEST[5:]], [*REQUEST[:6],False,130],
               [*REQUEST[:6],-1,130], [*REQUEST[:6],200,130]]
        self.assertEqual(self.proxy_result(*(session(request=r) for r in bad)), {})

    def test_ambiguous_either_direction_and_overlapping_candidates(self):
        self.add()
        two = {0:{'ambiguous':True},1:{'ambiguous':True}}
        self.assertEqual(self.proxy_result(session(), session(sid='b')), two)
        self.add(timestamp_ms=99000, source='b@example.test')
        self.assertEqual(self.proxy_result(), {0:{'ambiguous':True}})
        self.assertEqual(self.proxy_result(session(),session(sid='b', request=[100,*REQUEST[1:]])),two)

    def test_read_only_wal_and_source_failure_are_isolated(self):
        self.db.execute("PRAGMA journal_mode=WAL")
        self.add()
        with routes.reader(self.proxy) as db:
            with self.assertRaises(sqlite3.OperationalError):
                db.execute("DELETE FROM usage_events")
        result = routes.lookup(dict(sessions=[session()], t3=self.t3, proxy=self.proxy))
        self.assertEqual(result['status'], {'t3':'missing','proxy':'ready'})
        self.assertEqual(result['routes'][0]['proxy']['source'],EVENT['source'])
        self.t3.write_bytes(b'broken file')
        self.assertEqual(routes.lookup(dict(sessions=[session()],t3=self.t3))['status'],{'t3':'unavailable'})
        self.assertEqual(routes.lookup(dict(sessions=[session()])), {'routes':{}, 'status':{}})

    def test_only_exact_thread_and_driver_strong_refs_with_separate_ambiguity(self):
        db = sqlite3.connect(self.t3)
        db.execute('CREATE TABLE orchestration_v2_projection_provider_threads(payload_json,driver,provider_instance_id)')
        def insert(instance, native='s', driver='codex', strength='strong', inner=None):
            data=dict(nativeThreadRef=dict(nativeId=native, strength=strength, driver=inner or driver))
            db.execute('INSERT INTO orchestration_v2_projection_provider_threads VALUES(?,?,?)',
                       (json.dumps(data), driver, instance))
        insert('codex_easycli')
        insert('codex_easycli')
        insert('ignored', strength='weak')
        insert('ignored', inner='claudeAgent')
        insert('claudeAgent_01', driver='claudeAgent')
        insert('one',native='other')
        insert('two',native='other')
        db.execute("INSERT INTO orchestration_v2_projection_provider_threads VALUES('invalid','codex','ignored')")
        db.commit()
        db.close()
        self.add()
        rows = [session(), session('opencode'), session('claude-code'), session('codex','other'),session('codex','none')]
        result = routes.lookup(dict(sessions=rows, t3=self.t3, proxy=self.proxy))
        self.assertEqual(result['routes'], {
            0:{'t3':'codex_easycli','proxy':{'source':EVENT['source']}},
            2:{'t3':'claudeAgent_01'},3:{'t3':None},
        })

    def test_legacy_and_missing_sources(self):
        db=sqlite3.connect(self.t3)
        db.executescript("""CREATE TABLE projection_thread_sessions(provider_thread_id,provider_name,provider_instance_id);
                         INSERT INTO projection_thread_sessions VALUES ('s','codex','codex_2');""")
        db.close()
        result=routes.lookup(dict(sessions=[session()], t3=self.t3, proxy=self.proxy.parent/'missing.db'))
        self.assertEqual(result['status'],{'t3':'ready','proxy':'missing'})
        self.assertEqual(result['routes'],{0:{'t3':'codex_2'}})
        self.assertFalse((self.proxy.parent/'missing.db').exists())

    def test_proxy_history_is_a_partition_including_cross_session_conflicts(self):
        index=self.proxy.parent/'usage.sqlite'
        db=sqlite3.connect(index)
        db.executescript("""CREATE TABLE requests(id,session,at,provider,model,input,output,cache_read,cache_write,reasoning);
        INSERT INTO requests VALUES ('one','s',101,'easycli','model',22,10,90,8,3);
        INSERT INTO requests VALUES ('two','s',150,'easycli','model',22,10,90,8,3);
        INSERT INTO requests VALUES ('same-counts','other',151,'easycli','model',22,10,90,8,3);
        INSERT INTO requests VALUES ('no-match','s',170,'easycli','model',23,10,90,8,3);
        INSERT INTO requests VALUES ('three','s',200,'easycli','model',22,10,90,8,3);
        INSERT INTO requests VALUES ('old','s',-900000,'easycli','model',22,10,90,8,3);
        INSERT INTO requests VALUES ('wrong-tool','s',110,'claude-code','model',22,10,90,8,3);""")
        db.close()
        self.add()
        self.add(timestamp_ms=146000)
        self.add(timestamp_ms=196000, source='second@example.test')
        data=dict(index=index,proxy=self.proxy,session='s',provider='easycli',at=201)
        groups=routes.proxy_history(data)['groups']
        self.assertEqual(groups, [
            dict(source='second@example.test',requests=1,tokens=130,lastAt=200),
            dict(source=None,requests=2,tokens=261,lastAt=170),
            dict(source='test@example.test',requests=1,tokens=130,lastAt=101),
        ])
        self.assertEqual(sum(r['tokens'] for r in groups),521)
        self.assertEqual(groups, routes.proxy_history(data)['groups'])

    def test_direct_history_requires_matching_event_id_and_time_and_counts_missing_once(self):
        live,ledger=self.proxy.parent/'sessions.sqlite',self.proxy.parent/'ledger.sqlite'
        db=sqlite3.connect(live)
        db.executescript("""CREATE TABLE events(id,session,at,usage);
            INSERT INTO events VALUES ('2','s',110,'{"total_tokens":35}');
            INSERT INTO events VALUES ('1','s',100,'{"total_tokens":90}');
            INSERT INTO events VALUES ('3','s',112,'{"total_tokens":7}');
            INSERT INTO events VALUES ('4','other',113,'{"total_tokens":400}');""")
        db.close()
        db=sqlite3.connect(ledger)
        db.executescript("""CREATE TABLE events(id,at,account,turn_at);
            INSERT INTO events VALUES ('1',100,'account:a',50);
            INSERT INTO events VALUES ('2',111,'account:b',50);""")
        db.close()
        before=ledger.read_bytes()
        result=routes.codex_history(dict(live=live, ledger=ledger, at=200, session='s', provider='codex'))
        self.assertEqual(result['groups'], [
            dict(accountId=None,requests=2,tokens=42,lastAt=112),
            dict(accountId='account:a',requests=1,tokens=90,lastAt=100),
        ])
        self.assertEqual(ledger.read_bytes(),before)

    def test_missing_turn_login_can_use_a_bracketed_response_but_not_a_delayed_counter(self):
        root = self.proxy.parent
        live,ledger=root/'sessions.sqlite',root/'ledger.sqlite'
        folder=root/'sessions'
        folder.mkdir()
        log=folder/'session.jsonl'
        db=sqlite3.connect(live)
        db.executescript("""CREATE TABLE events(id,session,at,usage);
            CREATE TABLE files(path,state,mtime);""")
        db.execute('INSERT INTO files VALUES(?,?,1)',(str(log), json.dumps(dict(provider='openai',session='s'))))
        observed=sqlite3.connect(ledger)
        observed.executescript("""CREATE TABLE events(id,at,account,turn_at);
            CREATE TABLE intervals(start,end,account);
            INSERT INTO intervals VALUES(52,65,'account:a');
            INSERT INTO intervals VALUES(99,160,'account:b');""")
        with log.open('w') as stream:
            for i,held in enumerate((None,'account:b',None,None)):
                usage=dict(total_tokens=5+i)
                key=hashlib.sha256(json.dumps(['turn',usage],sort_keys=True).encode()).hexdigest()
                db.execute("INSERT INTO events VALUES(?,'s',?,?)",(key,100+i,json.dumps(usage)))
                observed.execute("INSERT INTO events VALUES(?,?,?,50)",(key,100+i,held))
                payload=dict(turn_id='turn',thread_id='s' if i!=2 else 'parent',usage=usage,
                             thread_token_usage=dict(total_tokens=999))
                for second in ([55,58] if i==3 else [55]):
                    event=dict(type='token_usage_record', timestamp=f'1970-01-01T00:00:{second}Z',payload=payload)
                    stream.write(json.dumps(event)+'\n')
                    info=dict(last_token_usage=usage,total_token_usage=usage)
                    stream.write(json.dumps(dict(type='event_msg', payload=dict(type='token_count',info=info)))+'\n')
        db.commit()
        db.close()
        observed.commit()
        observed.close()
        data=dict(live=live, ledger=ledger, at=200, session='s', provider='codex', homes=[root])
        self.assertEqual(routes.codex_history(data)['groups'], [
            dict(accountId=None,requests=3,tokens=21,lastAt=103),
            dict(accountId='account:a',requests=1,tokens=5,lastAt=100)])
        # A foreign path is never read, even when it points to a valid record.
        data['homes']=[root/'other']
        self.assertEqual(routes.codex_history(data)['groups'][1]['accountId'],'account:b')


if __name__ == '__main__': unittest.main()
