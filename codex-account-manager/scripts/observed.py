"""Look up an observed account without guessing across gaps or conflicting intervals."""
MAX_OBSERVATION_GAP = 3600


def account_at(db, at):
    if at is None: return None
    # The recorder only brackets a turn when two observations within an hour
    # agree. Bound the indexed lookup even when *no* interval covers this time.
    rows = db.execute('''SELECT DISTINCT account FROM intervals
                         WHERE start BETWEEN ? AND ? AND end>=? AND end-start<=?
                         LIMIT 2''', (at-MAX_OBSERVATION_GAP, at, at, MAX_OBSERVATION_GAP)).fetchall()
    return rows[0][0] if len(rows) == 1 else None
