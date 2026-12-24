const http = require('node:http');
const polls = require('./lib/polls');

const KEY = process.env.POLLS_KEY || 'demo-only';
const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
};
const view = (p) => ({ id: p.id, question: p.question, options: p.options, closed: p.closed });

function read(req) {
  return new Promise((done) => {
    let text = '';
    req.on('data', (c) => (text += c));
    req.on('end', () => {
      try {
        done(text ? JSON.parse(text) : {});
      } catch {
        done(undefined);
      }
    });
  });
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const [, root, id, action] = url.pathname.split('/');
    if (root === 'encuestas') return send(res, 301, undefined, { location: '/polls' + (id ? '/' + id : '') });
    if (root !== 'polls') return send(res, 404, { error: 'not_found' });
    if (!id && req.method === 'GET') {
      const open = url.searchParams.get('open');
      return send(res, 200, polls.all(open === null ? undefined : open === '1').map(view));
    }
    const body = req.method === 'POST' ? await read(req) : {};
    if (body === undefined) return send(res, 400, { error: 'bad_json' });
    if (!id && req.method === 'POST') {
      if (req.headers['x-key'] !== KEY) return send(res, 401, { error: 'key' });
      const question = String(body.question ?? '').trim();
      const options = [...new Set((Array.isArray(body.options) ? body.options : []).map((o) => String(o).trim()).filter(Boolean))];
      if (!question || options.length < 2) return send(res, 422, { error: 'question_or_options' });
      const poll = polls.add(question, options);
      return send(res, 201, view(poll), { location: '/polls/' + poll.id });
    }
    const poll = polls.get(Number(id));
    if (!poll) return send(res, 404, { error: 'not_found' });
    if (!action && req.method === 'GET') return send(res, 200, view(poll));
    if (action === 'results' && req.method === 'GET') return send(res, 200, { total: poll.votes.size, results: polls.results(poll) });
    if (action === 'votes' && req.method === 'POST') {
      if (poll.closed) return send(res, 409, { error: 'closed' });
      const voter = String(body.voter ?? '').trim().toLowerCase();
      const option = poll.options.indexOf(body.option);
      if (!voter || option < 0) return send(res, 422, { error: 'vote' });
      const moved = poll.votes.has(voter);
      poll.votes.set(voter, option);
      return send(res, moved ? 200 : 201, { moved });
    }
    if (action === 'close' && req.method === 'POST') {
      if (req.headers['x-key'] !== KEY) return send(res, 401, { error: 'key' });
      poll.closed = true;
      return send(res, 200, view(poll));
    }
    return send(res, 405, { error: 'method' });
  })
  .listen(Number(process.env.PORT || 3000), '127.0.0.1');
