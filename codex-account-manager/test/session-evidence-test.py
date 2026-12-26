"""Integration with local rollouts, account observations and pre-upgrade cursors."""
import datetime as dt
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest

spec = importlib.util.spec_from_file_location('sessions', Path(__file__).parent/'../scripts/live-sessions.py')
sessions = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sessions)

AT = int(time.time())
COUNTS = dict(input_tokens=120, cached_input_tokens=90, cache_write_input_tokens=8,
              output_tokens=10, reasoning_output_tokens=3, total_tokens=130)


def event(kind, at, **payload):
    timestamp = dt.datetime.fromtimestamp(AT+at, dt.timezone.utc).isoformat()
    return json.dumps(dict(type=kind, timestamp=timestamp, payload=payload)) + '\n'


def response(at, turn='turn', sid='s'):
    return event('token_usage_record', at, thread_id=sid, session_id='different', turn_id=turn,
                 model='gpt-6-astra', usage=COUNTS, response_id='SECRET_RESPONSE')


def counters(at, total=130, reset=AT+800, bucket='codex'):
    limits = dict(limit_id=bucket, secondary=dict(window_minutes=10080, resets_at=reset))
    return event('event_msg', at, type='token_count', rate_limits=limits,
                 info=dict(last_token_usage=COUNTS, total_token_usage=dict(total_tokens=total)))


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.db = sessions.connect(self.root / 'live-sessions')
        self.addCleanup(self.db.close)
        self.home = self.root/'codex'
        self.file = self.home/'sessions'/'rollout.jsonl'
        self.file.parent.mkdir(parents=True)
        self.ledger = self.root/'local-tracking'/'local-usage.sqlite'
        self.ledger.parent.mkdir()
        conn = sqlite3.connect(self.ledger)
        conn.execute("CREATE TABLE intervals(start, end, account)")
        conn.execute("INSERT INTO intervals VALUES(?,?,'account:b')", (AT-65, AT-50))
        conn.execute("INSERT INTO intervals VALUES(?,?,'account:c')", (AT-20, AT))
        conn.commit()
        conn.close()
        self.before = self.ledger.read_bytes()

    def header(self, provider='openai', originator='Codex Desktop'):
        return (event('session_meta',-160,id='s',model_provider=provider,creator_account_id='a',
                      originator=originator, cwd='/test') +
                event('event_msg',-155,type='task_started',turn_id='turn') +
                event('turn_context',-154,turn_id='turn',model='gpt-6-astra'))

    def row(self, home=None, extras=(), now=AT):
        rows = sessions.snapshot(self.db, home or self.home, self.root, now, extra_homes=extras)['sessions']
        self.assertEqual(len(rows), 1)
        self.assertEqual(self.ledger.read_bytes(), self.before)
        self.assertNotIn('SECRET_RESPONSE', json.dumps(rows))
        self.assertNotIn('SECRET_RESPONSE', self.db.execute('SELECT state FROM files').fetchone()[0])
        return rows[0]

    def test_completion_timestamp_beats_delayed_tool_and_never_charges_twice(self):
        self.file.write_text(self.header()+response(-60)+counters(-1)+counters(-1,bucket='premium'))
        row = self.row()
        self.assertEqual(row['creator'], 'a')
        self.assertIsNone(row['accountId'])
        self.assertEqual(row['requestAt'], AT-60)
        self.assertEqual(row['requestAccount'], 'account:b')
        self.assertEqual(row['weeklyReset'], AT+800)
        self.assertEqual(row['usage']['requests'],1)
        self.assertEqual(row['usage']['tokens']['total_tokens'],130)
        self.assertEqual(row['usage'],self.row()['usage'])

    def test_subsequent_response_without_counters_drops_previous_quota_and_new_turn_clears_all(self):
        self.file.write_text(self.header('easycli')+response(-60)+counters(-30)+response(-4))
        row = self.row()
        self.assertEqual(row['request'], [AT-4,'gpt-6-astra',120,10,90,8,3,130])
        self.assertNotIn('requestAccount',row)
        self.assertEqual(row['usage']['requests'],1)
        with self.file.open('a') as log:
            log.write(event('event_msg',-3,type='task_started',turn_id='next')+counters(-2))
        row = self.row()
        self.assertNotIn('request',row)
        self.assertNotIn('requestAt',row)
        self.assertEqual(row['turnUsage']['requests'],0)
        self.assertEqual(row['usage']['requests'],1)

    def test_different_thread_does_not_override_time_new_request_does_not_reuse_quota(self):
        self.file.write_text(self.header()+counters(-60)+response(-50,sid='parent'))
        self.assertEqual(self.row()['requestAt'],AT-60)
        with self.file.open('a') as log:
            log.write(response(-4))
        row = self.row()
        self.assertEqual(row['requestAt'],AT-4)
        self.assertEqual(row['requestAccount'],'account:c')
        self.assertNotIn('weeklyReset',row)
        self.assertEqual(row['usage']['requests'],1)

    def test_observation_is_separate_and_expires_before_the_next_response(self):
        self.file.write_text(self.header()+counters(-60)+response(-35))
        row = self.row()
        self.assertIsNone(row['requestAccount'])
        self.assertEqual(row['lastObserved'], [AT-60,'account:b'])
        self.assertNotIn('lastObserved', self.row(now=AT+90))

    def test_t3_and_secondary_homes_never_inherit_desktop_observations(self):
        self.file.write_text(self.header(originator='T3 Code')+response(-60)+counters(-1))
        row=self.row()
        self.assertTrue(row['fromT3'])
        self.assertNotIn('requestAccount',row)
        self.assertIsNone(row['accountId'])
        self.assertEqual(row['weeklyReset'],AT+800)
        file=self.file.parent/'other.jsonl'
        self.file.rename(file)
        file.write_text(self.header()+response(-60)+counters(-1))
        row=self.row(self.root/'primary',(self.home,))
        self.assertFalse(row['fromT3'])
        self.assertNotIn('requestAccount',row)

    def test_upgrade_refreshes_old_offsets_without_replay(self):
        self.file.write_text(self.header()+response(-60)+counters(-1))
        original=self.row()
        old=json.loads(self.db.execute("SELECT state FROM files").fetchone()[0])
        for key in ('resetHint','creator','response','fromT3'): old.pop(key)
        self.db.execute('UPDATE files SET state=?,live=?',(json.dumps(old),json.dumps(old)))
        self.db.commit()
        self.assertEqual(original,self.row())
        self.assertEqual(self.db.execute('SELECT count(*) FROM events').fetchone()[0],1)

    def test_shorter_windows_and_other_buckets_do_not_identify_a_login(self):
        for limit,window,reset in [('codex',300,AT+500),('premium',10080,AT+500),('codex',10080,None)]:
            payload = dict(rate_limits=dict(limit_id=limit,primary=dict(window_minutes=window,resets_at=reset)))
            self.assertIsNone(sessions.weekly_reset(payload))


if __name__ == '__main__': unittest.main()
