#!/usr/bin/env node
// Echo server: requires Authorization: Bearer <ECHO_TOKEN>
// Returns 401 if missing/wrong, 200 with request echo if correct.

import http from 'http';

const PORT = parseInt(process.env.PORT || '8080', 10);
const TOKEN = process.env.ECHO_TOKEN || 'test-token-123';

const server = http.createServer((req, res) => {
  const auth = req.headers['authorization'];
  const expected = `Bearer ${TOKEN}`;

  if (!auth || auth !== expected) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      error: 'unauthorized',
      message: 'Authorization: Bearer <token> required',
      got: auth || '(none)',
    }));
    return;
  }

  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: body || null,
    }));
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`echo-server listening on :${PORT} (token: ${TOKEN})`);
});
