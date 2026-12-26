'use strict';

const GET = new Set(['/api/state', '/api/sessions', '/api/usage']);
const POST = new Set(['/api/save', '/api/discover', '/api/matching', '/api/rename', '/api/remove', '/api/connect',
  '/api/login/open', '/api/login/cancel', '/api/switch', '/api/refresh']);

// Stable, isolated renderer origin. No server token, filesystem bridge or generic external opener.
function bridge({service, asset, headers, disconnected = () => {}}) {
  const error = (status, message) => Response.json({error: message}, {status, headers});
  return async request => {
    const url = new URL(request.url);
    if (url.protocol !== 'account:' || url.host !== 'studio' || url.username || url.password) {
      return error(403, 'Invalid application host.');
    }
    if (!url.pathname.startsWith('/api/')) {
      const file = request.method === 'GET' && await asset(url.pathname);
      return file ? new Response(file.body, {headers: {...headers, 'Content-Type': file.type}})
        : error(404, 'Unknown asset.');
    }
    const post = request.method === 'POST';
    const allowed = post ? POST.has(url.pathname) : request.method === 'GET' && GET.has(url.pathname);
    if (!allowed ||
        (post && !request.headers.get('Content-Type')?.startsWith('application/json'))) {
      return error(405, 'Unsupported request.');
    }
    try {
      const data = post ? await request.text() : undefined;
      if (data?.length > 8192) return error(413, 'Request too large.');
      const {origin, token} = await service();
      const response = await fetch(origin + url.pathname + url.search, {
        method: request.method, redirect: 'error', body: data, signal: AbortSignal.timeout(75000),
        headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
      });
      const result = await response.json();
      // Sign-in is handled entirely by the service and the chosen external browser.
      if (result.login) delete result.login.authUrl;
      delete result.authUrl;
      return Response.json(result, {status: response.status, headers});
    } catch {
      disconnected();
      return error(503, 'Local service unavailable. Reconnecting…');
    }
  };
}
module.exports = {bridge};
