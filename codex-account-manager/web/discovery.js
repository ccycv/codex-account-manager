'use strict';

window.Discovery = (() => {
  const sources = ['t3', 'proxy'];
  const names = {t3: 'T3', proxy: 'CLI Proxy'};
  let result = null, pending = false, error = '', seq = 0, signature;
  const enabled = () => sources.filter(id => $('scan-' + id).checked);
  const numberOf = (n, term) => n + ' ' + term + (n === 1 ? '' : 's');

  function render() {
    const chosen = enabled();
    $('rescan').disabled = pending || !chosen.length;
    for (const id of sources) {
      const summary = result?.sources[id];
      $('source-' + id).textContent = !chosen.includes(id) ? 'Off' : pending ? 'Scanning…' :
        !summary ? 'Ready to scan' : !summary.found && !summary.unreadable ? 'No folder found' :
          numberOf(summary.profiles, 'profile') + (summary.unreadable ? ' · ' + summary.unreadable + ' skipped' : '');
    }
    const rows = result?.accounts || [];
    const count = rows.filter(row => row.savedId).length;
    const references = rows.reduce((sum, row) => sum + Object.values(row.sources).reduce((a, b) => a+b, 0), 0);
    $('discovered-count').textContent = result ? rows.length + (rows.length === 1 ? ' identity' : ' identities') +
      ' · ' + count + ' saved' : 'Detected accounts';
    $('discovery-status').textContent = error || (result ? numberOf(references, 'profile') + ' · ' +
      new Date(result.scannedAt).toLocaleTimeString() : '');
    const items = rows.map((row, i) => {
      const saved = state?.accounts?.find(a => a.id === row.savedId);
      const codex = row.provider === 'codex';
      const provider = codex ? 'Codex' : 'Claude';
      const item = el('div', null, 'match');
      const identity = el('div', null, 'match-name');
      const title = saved ? name(saved) : privacy ? provider + ' profile ' + (i + 1) : row.email;
      identity.append(el('b', title), el('small', provider + (privacy ? ' · Email hidden' : saved ? ' · ' + row.email : '')));
      const chips = el('div', null, 'chips');
      for (const [source, n] of Object.entries(row.sources)) {
        const tag = el('span', names[source] + (n > 1 ? ' × ' + n : ''));
        if (row.checkedAt && source === 't3') tag.title = 'Cached ' + new Date(row.checkedAt).toLocaleString();
        chips.append(tag);
      }
      const status = el('span', row.ambiguous ? 'Check workspace' : saved ? 'Saved' : codex ? 'New' : 'Read-only', 'match-status');
      const action = el('button', saved ? 'View' : codex ? 'Connect' : 'Usage');
      action.onclick = () => {
        if (saved) return select(saved.id);
        if (!codex) return window.UsagePage.filterTool('claude-code');
        form('connect');
        $('form-copy').textContent = 'Sign in to the correct ChatGPT workspace to save a fresh session. The source login stays in place.';
        if (!privacy) $('label').value = row.email.split('@')[0].slice(0, 64);
      };
      action.setAttribute('aria-label', action.textContent + ' · ' + title);
      if (row.ambiguous || !codex) {
        action.title = row.ambiguous ? 'Multiple workspaces could match this profile' : 'See usage for all local Claude Code profiles';
      }
      item.append(el('span', codex ? 'C' : 'A', 'match-logo ' + row.provider), identity, chips, status, action);
      return item;
    });
    if (!items.length) items.push(el('p', pending ? 'Looking for profiles…' : error ||
      (result ? 'No matching profiles in the selected locations.' :
        chosen.length ? 'Select Scan now to read the selected locations.' : 'Enable a source above to look for accounts.'), 'source-empty'));
    $('matches').replaceChildren(...items);
  }

  async function scan() {
    const sources = enabled();
    const id = ++seq;
    pending = !!sources.length;
    result = null;
    error = '';
    render();
    if (!pending) return;
    try {
      const next = await request('discover', {sources});
      if (id === seq) result = next;
    } catch {
      if (id === seq) error = 'Could not scan local profiles. Try again.';
    } finally {
      if (id === seq) {pending = false; render();}
    }
  }

  for (const source of sources) {
    const toggle = $('scan-' + source);
    toggle.checked = readPref('discovery-' + source, 'off') === 'on';
    toggle.onchange = () => {
      pref('discovery-' + source, toggle.checked ? 'on' : 'off');
      scan();
    };
  }
  $('rescan').onclick = scan;
  function show(visible) {
    if (visible) return scan();
    ++seq;
    result = null;
    error = '';
    pending = false;
    render();
  }
  function onState() {
    const next = JSON.stringify(state?.accounts.map(a => [a.id, a.label, a.usage?.accountId, a.identity?.email]));
    if (signature !== next && page === 'discover') {
      if (signature && enabled().length) scan();
      else render();
    }
    signature = next;
  }
  show(page === 'discover');
  return {show, render, onState};
})();
