'use strict';

function liveSummary(snapshot, {now = Date.now() / 1000, tool = 'all', onlyActive = false, sort = 'active'} = {}) {
  const age = now - snapshot.scannedAt;
  const fresh = !!snapshot.scannedAt && age >= -5 && age <= 30 && !snapshot.error;
  const sessions = snapshot.sessions || [];
  const isActive = s => fresh && s.status === 'active' && now >= s.updatedAt && now - s.updatedAt <= 120;
  const listed = sessions.filter(s => tool === 'all' || s.provider === tool);
  const active = listed.filter(isActive);
  const tokens = s => s.pendingBytes && !s.usage?.requests ? -1 : s.usage?.tokens?.total_tokens ?? -1;
  const rows = [...(onlyActive ? active : listed)].sort((a, b) =>
    (sort === 'active' && (Number(isActive(b)) - Number(isActive(a)))) ||
    tokens(b) - tokens(a) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const history = Array(30).fill(0);
  let total = 0, cached = 0, cost = null, unpriced = 0, partial = false;
  for (const row of rows) {
    total += Math.max(0, tokens(row));
    cached += row.usage.tokens.cached_input_tokens;
    if (row.usage.cost != null) cost = (cost || 0) + row.usage.cost;
    unpriced += row.usage.unpricedRequests;
    partial ||= !!row.pendingBytes;
    if (fresh) row.activity?.forEach((value, i) => {if (i < history.length) history[i] += value;});
  }
  return {fresh, isActive, rows, active, isEmpty: !rows.length, total, cached, cost, unpriced,
    globalActive: sessions.filter(isActive).length, partial, history, recent: history.reduce((a,b) => a+b, 0)};
}

// Keep a session's light and row marker in the same slot across scans, even
// when recent activity reorders the feed. A focused live session gets priority.
function signalSlots(previous, ids, selected, limit = 8) {
  const wanted = ids.slice(0, limit);
  if (ids.includes(selected) && !wanted.includes(selected)) wanted[limit - 1] = selected;
  const slots = Array.from({length: limit}, (_, i) => wanted.includes(previous[i]) ? previous[i] : null);
  for (const id of wanted) if (!slots.includes(id)) slots[slots.indexOf(null)] = id;
  return slots;
}

if (typeof module !== 'undefined') module.exports = {liveSummary, signalSlots};
else window.Live = (() => {
  const money = Analytics.money;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const tool = $('tool-filter');
  const scene = $('scene');
  let visible = false, started = false, paused = readPref('studio-motion', 'auto') === 'pause';
  let expanded = false, onlyActive = readPref('studio-filter', 'recent') === 'active';
  let sort = readPref('account-manager-session-sort','active') === 'tokens' ? 'tokens' : 'active';
  let focused = null, lastDraw = '', previousRequests = new Map(), controller, slots = [];
  const aliases = new Map();
  const external = new Map();
  const sources = ['t3', 'proxy'];
  let saving = false;
  for (const id of sources) {
    const toggle = $('match-' + id);
    toggle.onchange = async () => {
      saving = true;
      $('matching-error').hidden = true;
      matchingStatus();
      try {
        await request('matching', {[id]:toggle.checked});
        // Discard the old result before another poll can use a disabled source.
        sessionData = null;
        render(true);
        await load();
      } catch {
        $('matching-error').hidden = false;
      } finally {
        saving = false;
        matchingStatus();
      }
    };
  }
  const route = () => visible ? 'sessions?matching=1' : 'sessions';
  function matchingStatus() {
    const prefs = sessionData?.preferences;
    $('account-matching').classList.toggle('enabled', sources.some(id => prefs?.[id]));
    for (const id of sources) {
      const toggle = $('match-' + id);
      toggle.disabled = saving || !prefs;
      if (!saving) toggle.checked = !!prefs?.[id];
      const read = sessionData?.matching?.[id];
      const count = sessionData?.sessions?.filter(s => id === 't3' ? s.attribution?.linked : s.attribution?.source === 'proxy').length;
      const noun = id === 't3' ? 'thread' : 'request';
      $('match-status-' + id).textContent = saving ? 'Saving…' : !prefs && sessionData?.scannedAt ?
        'Restart the local recorder to enable matching' : !prefs ? 'Checking…' : !toggle.checked ? 'Off' :
        read === 'ready' ? count + ' ' + noun + (count === 1 ? '' : 's') + ' linked' :
        read === 'missing' ? 'No local database found' : read === 'unavailable' ? 'Database unavailable' :
        sessionData?.error ? 'Recorder unavailable' : !sessionData || sessionData.loading ? 'Checking…' :
        !sessionData.sessions?.length ? 'Waiting for sessions' : 'Checking…';
    }
  }
  function matchingDialog() {
    matchingStatus();
    $('matching-dialog').showModal();
  }
  $('account-matching').onclick = matchingDialog;
  $('matching-done').onclick = () => $('matching-dialog').close();
  const labels = {active:'Active', recent:'Recent', finished:'Finished', interrupted:'Stopped', stale:'Quiet', unknown:'Unknown'};
  tool.value = readPref('studio-tool', 'all');
  if (!tool.value) tool.value = 'all';

  function sessionTitle(s) {
    if (!privacy) return s.title || 'Untitled session';
    if (!aliases.has(s.id)) aliases.set(s.id, aliases.size + 1);
    return 'Session ' + aliases.get(s.id);
  }

  function account(s) {
    const info = s.attribution || {};
    if (info.source === 'conflict') return 'Conflicting evidence';
    if (info.externalEmail) {
      if (!privacy) return info.externalEmail;
      if (!external.has(info.externalEmail)) external.set(info.externalEmail, external.size + 1);
      return 'Proxy profile ' + external.get(info.externalEmail);
    }
    const saved = info.savedId ? savedById(info.savedId) : state?.accounts?.find(a => Usage.localId(a) === s.accountId);
    if (saved) return (info.source === 'quota' ? 'Likely ' : info.source === 'previous' ? 'Last seen · ' : '') + name(saved);
    const old = state?.localUsage?.accounts?.find(a => a.id === s.accountId);
    if (old) return name(old);
    if (s.provider === 'claude-code') return privacy ? 'Claude profile' : s.accountId?.slice(7) || 'Claude profile';
    if (info.reason === 'pending') return 'Awaiting request';
    if (info.reason === 'ambiguous') return 'Multiple matches';
    return 'Unassigned';
  }

  const savedById = id => id && state?.accounts?.find(a => a.id === id);
  const provider = s => s.provider === 'easycli' ? 'EasyCLI' : Analytics.PROVIDERS[s.provider]?.name || 'Other';
  const origin = s => (s.attribution?.t3 ? 'T3 → ' : '') + provider(s);
  const caption = s => account(s) + ' · ' + origin(s);
  const explanations = {
    request:'The same Codex login was observed before and after the latest completed request.',
    turn:'The same Codex login was observed before and after this turn started.',
    previous:'A recent request in this turn had an observed login. The latest one is still unverified.',
    proxy:'One successful CLI Proxy request matched the model, token breakdown and completion time within two seconds.',
    quota:'Only one saved account has the same weekly reset time as the latest request. This is an estimate.',
    conflict:'The observed login and the weekly reset point to different accounts.',
    pending:'Waiting for the first completed request in this turn. An earlier turn may have used a different account.',
    ambiguous:'Several records could match. No single account can be identified.',
    importing:'Session history is still importing. Matching resumes once it catches up.',
    disabled:'Turn on CLI Proxy matching to identify the login that served this request.',
    unavailable:'The local CLI Proxy usage database is missing or unavailable.',
    unmatched:'No unique successful proxy request matched the latest model, token counts and completion time.',
    t3:'T3 identifies the thread. Its provider can change accounts, so a cached login alone cannot identify this request.',
    gap:'There is no recorded login covering this turn or request, and no unique weekly reset match.',
    profile:'The local Claude profile identifies a folder. The login that handled this request could not be verified.',
    unsupported:'This tool did not record an account for the request.',
  };
  function accountHistory(s) {
    const box = el('div', null, 'proxy-history');
    const button = el('button', 'Show accounts used · 7 days');
    box.append(button);
    button.onclick = async () => {
      button.disabled = true;
      button.textContent = 'Matching recent requests…';
      try {
        const path = route();
        const {groups} = await request(path + (path.includes('?') ? '&' : '?') + new URLSearchParams({history:s.id}));
        if (!box.isConnected || !$('info-dialog').open) return;
        if (!groups.length) {
          box.replaceChildren(el('small', 'No requests indexed in the last seven days. The local index may still be catching up.'));
          return;
        }
        const list = el('dl');
        const total = groups.reduce((n,g) => n + g.requests, 0);
        const matched = groups.reduce((n,g) => n + (g.attribution ? g.requests : 0), 0);
        for (const {attribution,requests,tokens,lastAt} of groups.sort((a,b) => !!b.attribution - !!a.attribution)) {
          const label = el('dt', attribution ? account({provider:s.provider,attribution}) : 'Unmatched');
          const value = el('dd', full(requests) + (requests === 1 ? ' call' : ' calls') + ' · ' + compact(tokens) + ' tokens');
          value.title = full(tokens) + ' tokens · Last seen ' + date(lastAt);
          list.append(label, value);
        }
        box.replaceChildren(el('strong', 'Last 7 days · ' + full(matched) + ' of ' + full(total) + ' calls matched'), list,
          el('small', s.provider === 'codex' ?
            'Only calls with an observed response or turn login and one saved account are named. Estimates and conflicts stay unmatched.' :
            'Uses indexed requests in this session. Delayed or ambiguous records stay unmatched. The index may lag the live view.'));
      } catch {
        button.disabled = false;
        button.textContent = 'History unavailable · Retry';
      }
    };
    return box;
  }
  function evidence(s) {
    const info = s.attribution || {};
    const kind = info.source === 'unknown' ? info.reason : info.source;
    const source = {request:'Observed login', turn:'Turn start', proxy:'CLI Proxy match', quota:'Weekly reset', previous:'Earlier request'}[kind];
    const block = el('section', null, 'account-evidence' + (!source || ['quota','previous'].includes(kind) ? ' uncertain' : ''));
    block.append(el('strong', account(s) + (source ? ' · ' + source : '')),
      el('p', explanations[kind] || 'The recorder did not supply account evidence for this session.'));
    if (info.reason === 'workspace') block.append(el('p', 'This email belongs to multiple saved workspaces.'));
    if (kind === 'conflict') {
      const observed = savedById(info.savedId), quota = savedById(info.quotaId);
      if (observed && quota) block.append(el('small', 'Observed ' + name(observed) + ' · Reset matches ' + name(quota)));
    }
    if (kind === 'previous') block.append(el('small', 'Last observed ' + date(info.observedAt)));
    else if (kind === 'turn') block.append(el('small', 'Turn started ' + date(s.turnStartedAt)));
    else if (source && s.requestAt) block.append(el('small', 'Latest request ' + date(s.requestAt)));
    const creator = savedById(info.creatorId);
    if (creator && (info.creatorId !== info.savedId || kind === 'conflict')) {
      block.append(el('small', 'Thread created by ' + name(creator) + '. Later requests can use another account.'));
    }
    const cached = savedById(info.cached?.id);
    if (info.linked) block.append(el('small', 'T3 linked this session by its native thread ID.'));
    if (info.cached) {
      const profile = cached ? name(cached) : privacy ? 'Email hidden' : info.cached.email;
      if (profile) block.append(el('small', 'T3 profile at last check · ' + profile + ' · ' + date(info.cached.checkedAt / 1000)));
    }
    if (['disabled','unavailable','unmatched','profile','t3'].includes(kind)) {
      const settings = el('button', 'Account matching');
      settings.onclick = () => {$('info-dialog').close(); matchingDialog();};
      block.append(settings);
    }
    if (info.history) block.append(accountHistory(s));
    return block;
  }
  const last = s => s.pendingBytes && !s.usage.requests ? null : s.usage.tokens.total_tokens;
  const displayCost = s => money(s.usage.cost) + (s.usage.unpricedRequests && s.usage.cost != null ? '*' : '');
  function indicator(node, id) {
    const color = controller?.colors[slots.indexOf(id)];
    if (color) node.style.setProperty('--signal-color', color);
    else node.style.removeProperty('--signal-color');
  }

  function details(s) {
    const u = s.usage;
    const nodes = [el('p', [origin(s), privacy ? 'Project hidden' : s.project || 'No project'].join(' · ')),
      el('p', [s.model || 'Unknown model', s.reasoning || 'Reasoning unavailable', date(s.updatedAt)].join(' · ')), evidence(s)];
    const pairs = [[s.windowDays ? 'Last 7 days' : 'Session total', full(last(s))], ['Requests', full(u.requests)],
      ['Input including cache', full(u.tokens.input_tokens)], ['Cached input', full(u.tokens.cached_input_tokens)],
      ['Cache writes', full(u.tokens.cache_write_input_tokens)], ['Output including reasoning', full(u.tokens.output_tokens)],
      ['Reasoning output', full(u.tokens.reasoning_output_tokens)], ['Estimated cost', displayCost(s)]];
    if (s.turnUsage) pairs.push(['Latest turn', full(s.pendingBytes && !s.turnUsage.requests ? null : s.turnUsage.tokens.total_tokens)],
      ['Latest turn estimate', money(s.turnUsage.cost)]);
    const list = el('dl', null, 'detail-stats');
    for (const [label, value] of pairs) list.append(el('dt', label), el('dd', value));
    nodes.push(list);
    if (u.unpricedRequests) nodes.push(el('p', '* ' + full(u.unpricedRequests) + ' requests have no known price.'));
    if (s.pendingBytes) nodes.push(el('p', 'History is still importing. These counts are partial.'));
    for (const [model, n] of Object.entries(u.models)) nodes.push(el('p', model + ' · ' + full(n) + ' tokens'));
    nodes.push(el('p', s.windowDays ? 'Totals cover seven days of indexed requests.' :
      'Session totals can span models and accounts. Matching a request leaves these totals unchanged.'));
    showInfo(sessionTitle(s), nodes);
  }

  function spark(values, large = false) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const height = large ? 48 : 25;
    svg.setAttribute('viewBox', '0 0 180 ' + height);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role','img');
    svg.setAttribute('aria-label', full(values.reduce((sum,n) => sum+n, 0)) + ' tokens in the last five minutes');
    const max = Math.max(...values, 1);
    values.forEach((value, i) => {
      const bar = document.createElementNS(ns, 'rect');
      const h = Math.max(value ? 2 : 1, value / max * (height-2));
      for (const [key, val] of Object.entries({x:i*6, y:height-h, width:4, height:h, rx:1.35,
        fill:value ? 'currentColor' : '#354648'})) bar.setAttribute(key, val);
      if (large) {
        const title = document.createElementNS(ns, 'title');
        title.textContent = full(value) + ' tokens · ' + ((30-i)*10) + '–' + ((29-i)*10) + 's ago';
        bar.append(title);
      }
      svg.append(bar);
    });
    return svg;
  }

  function metric(label, value, note) {
    const item = el('div');
    item.append(el('span', label), el('strong', value), el('small', note));
    return item;
  }

  function updateFocus(row, summary) {
    const body = $('focus-contents');
    $('next-signal').disabled = $('previous-signal').disabled = summary.rows.length < 2;
    if (!row) {
      body.replaceChildren(el('h3', summary.fresh ? 'Standing by' : 'Listening…'),
        el('p', summary.fresh ? 'New sessions will appear here.' : 'Waiting for a fresh scan.'));
      return;
    }
    const selected = el('button', sessionTitle(row), 'focus-name');
    selected.title = sessionTitle(row);
    selected.append(icon('arrow'));
    selected.onclick = () => details(row);
    const meta = el('span', caption(row), 'focus-meta');
    meta.title = meta.textContent;
    const fields = el('dl');
    const status = summary.isActive(row) ? 'Active' : row.status === 'active' ? 'Quiet' : labels[row.status];
    for (const [key, value] of [['Status', status], ['Model', row.model], ['Reasoning', row.reasoning],
      [row.windowDays ? '7d tokens' : 'Tokens', compact(last(row))], ['Est. cost', displayCost(row)]]) {
      const v = el('dd', value || 'N/A');
      if (value) v.title = value;
      if (summary.isActive(row) && key === 'Status') {
        v.className = 'online';
        indicator(v, row.id);
      }
      fields.append(el('dt', key), v);
    }
    body.replaceChildren(selected, meta, fields);
  }

  function sessionRow(s, summary, current) {
    const tr = el('tr');
    const status = summary.isActive(s) ? 'active' : s.status === 'active' ? 'stale' : s.status;
    tr.className = status + (s === current ? ' is-selected' : '');
    if (status === 'active') indicator(tr, s.id);
    const id = el('td'), pick = el('button', null, 'pick-session');
    pick.setAttribute('aria-pressed', String(s === current));
    pick.title = sessionTitle(s);
    const label = el('small', null, 'session-caption');
    label.append(el('span', account(s)), el('span', ' · ' + origin(s)));
    label.title = safe(caption(s));
    pick.append(el('span', sessionTitle(s)), label);
    const focus = () => {focused = s.id; render();};
    pick.onclick = focus;
    id.append(pick);
    const signal = el('td');
    signal.append(el('span', labels[status] || 'Unknown', 'state-pill'));
    signal.title = 'Last signal · ' + date(s.updatedAt);
    const model = el('td');
    model.append(el('span', s.model || 'N/A'), el('small', s.reasoning || '—'));
    model.title = s.model || '';
    const activity = el('td', null, 'row-activity');
    if (summary.fresh && s.activity?.some(Boolean)) activity.append(spark(s.activity));
    else activity.textContent = '—';
    const io = el('td');
    const u = s.usage;
    const unavailable = last(s) == null;
    io.append(el('span', compact(unavailable ? null : u.tokens.input_tokens)), el('small', compact(unavailable ? null : u.tokens.output_tokens)));
    const count = el('td', compact(last(s)) + (s.pendingBytes ? '…' : ''));
    count.title = full(last(s)) + ' tokens' + (s.windowDays ? ' · Last 7 days' : '');
    const price = el('td', displayCost(s));
    if (u.unpricedRequests) price.title = full(u.unpricedRequests) + ' requests without prices';
    const more = el('td'), button = el('button', null, 'session-detail');
    button.setAttribute('aria-label', 'Details for ' + sessionTitle(s));
    button.append(icon('chevron'));
    button.onclick = () => details(s);
    more.append(button);
    tr.onclick = e => {if (!e.target.closest('button')) focus();};
    tr.append(id, signal, model, activity, io, count, price, more);
    return tr;
  }

  function loadScene() {
    if (started || !visible) return;
    started = true;
    const script = document.createElement('script');
    script.src = '/scene.bundle.js';
    script.onload = async () => {
      try {
        controller = await window.createRelay(scene);
        scene.classList.add('ready');
        render(true);
      } catch {fallback();}
    };
    function fallback() {
      scene.classList.remove('ready');
      $('live-pause').hidden = true;
      scene.dataset.fallback = 'true';
    }
    script.onerror = fallback;
    document.head.append(script);
  }

  function motion() {
    const stopped = paused || reduce.matches;
    $('live-pause').replaceChildren(icon(stopped ? 'play' : 'pause'));
    $('live-pause').setAttribute('aria-pressed', String(stopped));
    $('live-pause').disabled = reduce.matches;
    const label = reduce.matches ? 'Reduced motion enabled on this device' : stopped ? 'Resume animation' : 'Pause animation';
    $('live-pause').title = label;
    $('live-pause').setAttribute('aria-label', label);
    controller?.motion(visible && !document.hidden, stopped);
  }

  function render(force = false) {
    const data = sessionData || {loading:true};
    const s = liveSummary(data, {sort, onlyActive, tool:tool.value});
    $('live-count').textContent = s.fresh ? s.globalActive : '—';
    if (!visible) {
      // Remove titles from hidden tables as soon as screenshot mode is enabled.
      if (privacy) {
        $('session-rows').replaceChildren();
        $('focus-contents').replaceChildren();
        lastDraw = '';
      }
      return;
    }
    if (force) motion();
    const current = s.rows.find(r => r.id === focused) || s.rows.find(s.isActive) || s.rows[0];
    matchingStatus();
    const stamp = [data.scannedAt, s.fresh, s.globalActive, current?.id, sort, onlyActive, tool.value, privacy,
      state?.accounts.map(a=>[a.id,a.label,a.usage?.checkedAt]), JSON.stringify(data.matching), data.error].join('|');
    if (!force && stamp === lastDraw) return;
    lastDraw = stamp;
    const newRequest = s.rows.some(r => previousRequests.has(r.id) && previousRequests.get(r.id) < r.usage.requests &&
      r.activity?.slice(-2).some(Boolean));
    previousRequests = new Map(data.sessions?.map(row => [row.id, row.usage.requests]));
    slots = signalSlots(slots, s.active.map(r => r.id), current?.id);
    controller?.update(slots, current?.id, s.fresh && newRequest, s.recent);
    $('session-sync').textContent = data.scannedAt ? 'Updated ' + new Date(data.scannedAt*1000).toLocaleTimeString() : 'Syncing…';
    $('live-indicator').textContent = s.fresh ? 'Live' : data.loading ? 'Starting' : 'Delayed';
    $('live-indicator').classList.toggle('on', s.fresh);
    const warning = data.error || data.warning || (data.scannedAt && !s.fresh ? 'Updates delayed. Values reflect the last scan.' :
      data.pendingBytes ? 'Importing session history. Some totals are partial.' : '');
    $('feed-warning').hidden = !warning;
    $('feed-warning').textContent = warning;
    $('active-now').textContent = s.fresh ? s.active.length : '—';
    $('flow-value').textContent = s.fresh ? compact(s.recent) : '—';
    $('flow-chart').replaceChildren(spark(s.history, true));
    updateFocus(current, s);
    const count = s.rows.length;
    $('active-label').textContent = s.active.length === 1 ? 'session' :
      controller && s.active.length > 8 ? 'sessions · 8 lights' : 'sessions';
    const total = data.loading || (s.partial && s.rows.every(r => last(r) == null)) ? null : s.total;
    $('session-metrics').replaceChildren(
      metric('Session tokens', compact(total), s.partial ? 'Partial history' : count + ' shown'),
      metric('Cached input', compact(total == null ? null : s.cached), 'Included in total'),
      metric('Requests', data.loading ? '—' : full(s.rows.reduce((n,r) => n+r.usage.requests,0)), 'Recorded calls'),
      metric('Est. API cost', money(s.cost), s.unpriced || s.partial ? 'Partial estimate · USD' : 'USD'));
    $('feed-count').textContent = s.fresh ? s.active.length : '—';
    for (const [id, on] of Object.entries({'sessions-recent': !onlyActive, 'sessions-active':onlyActive,
      'sort-active':sort==='active', 'sort-tokens':sort==='tokens'})) $(id).setAttribute('aria-pressed', String(on));
    document.querySelector('.live-table th:nth-child(6)').setAttribute('aria-sort', sort === 'tokens' ? 'descending' : 'none');
    document.querySelector('.live-table th:nth-child(2)').setAttribute('aria-sort', sort === 'active' ? 'other' : 'none');
    const body = $('session-rows');
    const keyboardFocus = body.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') || document.activeElement.title : null;
    const children = s.rows.map(row => sessionRow(row, s, current));
    if (!count) {
      const tr = el('tr'), td = el('td', data.loading ? 'Reading local sessions…' :
        onlyActive ? 'No confirmed active sessions. Select Recent for recorded requests.' : 'No sessions in this view yet.', 'empty-feed');
      td.colSpan = 8; tr.append(td); children.push(tr);
    }
    body.replaceChildren(...children);
    if (keyboardFocus) [...body.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || b.title) === keyboardFocus)?.focus({preventScroll:true});
    $('session-scope').textContent = data.scope || '';
    $('session-status-note').textContent = data.statusNote || '';
    function shift(direction) {
      focused = s.rows[(s.rows.indexOf(current) + direction + count) % count]?.id;
      render();
    }
    $('previous-signal').onclick = () => shift(-1);
    $('next-signal').onclick = () => shift(1);
    if (controller) controller.onSelect = id => {focused = id; render();};
  }

  function expand(value) {
    expanded = value;
    $('sessions-view').classList.toggle('expanded', value);
    $('live-expand').setAttribute('aria-pressed', String(value));
    $('live-expand').title = value ? 'Restore scene' : 'Expand scene';
    $('live-expand').setAttribute('aria-label', $('live-expand').title);
    $('live-expand').replaceChildren(icon(value ? 'collapse' : 'expand'));
  }

  $('live-expand').onclick = () => expand(!expanded);
  document.addEventListener('keydown', e => {if (e.key === 'Escape' && expanded && !document.querySelector('dialog[open]')) expand(false);});
  $('live-pause').onclick = () => {paused = !paused; pref('studio-motion',paused ? 'pause' : 'auto'); motion();};
  for (const id of ['active','tokens']) $('sort-' + id).onclick = () => {sort=id;pref('account-manager-session-sort',id);render();};
  for (const id of ['active','recent']) $('sessions-' + id).onclick = () => {onlyActive=id==='active';pref('studio-filter',id);render();};
  tool.onchange = () => {focused = null;pref('studio-tool',tool.value);render();};
  reduce.addEventListener('change', motion);
  document.addEventListener('visibilitychange', motion);
  function show(on) {
    const entering = !visible && on;
    visible = on;
    if (!on) {expand(false); motion();}
    else {
      loadScene(); render(true);
      if (entering && window.Live) load();
    }
  }
  show(page === 'sessions');
  return {show, render, route};
})();
