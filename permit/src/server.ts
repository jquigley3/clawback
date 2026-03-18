import { createServer, IncomingMessage, ServerResponse } from 'http';
import crypto from 'crypto';
import { initDb, createRequest, getRequest, listRequests, approveRequest, denyRequest } from './db.js';
import {
  findSessionByIp,
  getOrCreatePortRoute,
  createInjector,
  assignInjector,
} from './ncg.js';
import type { HeaderSpec } from './types.js';

const AGENT_PORT = parseInt(process.env.AGENT_PORT || '5000', 10);
const ADMIN_PORT  = parseInt(process.env.ADMIN_PORT  || '5001', 10);
const HOST        = process.env.HOST || '0.0.0.0';
// How agents should address the NCG proxy (as seen from inside containers)
const NCG_INTERNAL_HOST = process.env.NCG_INTERNAL_HOST || 'ncg-proxy';

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
  });
}

function sourceIp(req: IncomingMessage): string {
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

// ── Agent-facing server (port 5000) ──────────────────────────────────────────
// POST /requests        — submit a permission request
// GET  /requests/:id    — poll status

async function handleAgentRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url || '/';
  const parts = url.split('?')[0].split('/').filter(Boolean);

  if (req.method === 'GET' && url === '/health') {
    json(res, 200, { ok: true });
    return;
  }

  if (parts[0] === 'requests') {
    const requestId = parts[1];

    // GET /requests/:id — poll status
    if (req.method === 'GET' && requestId) {
      const record = getRequest(requestId);
      if (!record) { json(res, 404, { error: 'not_found' }); return; }
      json(res, 200, {
        id: record.id,
        status: record.status,
        service_name: record.service_name,
        ...(record.status === 'approved' && record.assigned_port !== null ? {
          port: record.assigned_port,
          endpoint: `http://${NCG_INTERNAL_HOST}:${record.assigned_port}`,
        } : {}),
        ...(record.status === 'denied' ? { denied_reason: record.denied_reason } : {}),
        created_at: record.created_at,
        resolved_at: record.resolved_at,
      });
      return;
    }

    // POST /requests — submit
    if (req.method === 'POST' && !requestId) {
      const ip = sourceIp(req);
      if (!ip) { json(res, 400, { error: 'cannot_determine_source_ip' }); return; }

      let body: {
        service_name?: string;
        upstream_url?: string;
        description?: string;
        required_headers?: HeaderSpec[];
      };
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        json(res, 400, { error: 'invalid_json' }); return;
      }

      if (!body.service_name) { json(res, 400, { error: 'service_name is required' }); return; }
      if (!body.upstream_url) { json(res, 400, { error: 'upstream_url is required' }); return; }
      try { new URL(body.upstream_url); } catch {
        json(res, 400, { error: 'upstream_url must be a valid URL' }); return;
      }

      // Resolve NCG session by source IP
      let session: { id: string; name: string } | null = null;
      try { session = await findSessionByIp(ip); } catch { /* non-fatal */ }

      const id = crypto.randomUUID();
      const record = createRequest({
        id,
        container_ip: ip,
        session_id: session?.id ?? null,
        session_name: session?.name ?? null,
        service_name: body.service_name,
        upstream_url: body.upstream_url,
        description: body.description,
        required_headers: body.required_headers ?? [],
      });

      console.log(`[permit] New request ${id} from ${ip} (session: ${session?.name ?? 'unknown'}): ${body.service_name}`);

      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: record.id, status: 'pending' }));
      return;
    }
  }

  json(res, 404, { error: 'not_found' });
}

// ── Admin server (port 5001) ──────────────────────────────────────────────────
// GET  /api/requests[?status=]   — list requests
// GET  /api/requests/:id          — get single request
// POST /api/requests/:id/approve  — approve
// POST /api/requests/:id/deny     — deny

async function handleAdminRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const urlObj = new URL(req.url || '/', `http://localhost`);
  const parts = urlObj.pathname.split('/').filter(Boolean);

  if (req.method === 'GET' && urlObj.pathname === '/health') {
    json(res, 200, { ok: true });
    return;
  }

  if (parts[0] !== 'api' || parts[1] !== 'requests') {
    json(res, 404, { error: 'not_found' });
    return;
  }

  const requestId = parts[2];
  const action    = parts[3]; // 'approve' | 'deny' | undefined

  // GET /api/requests
  if (req.method === 'GET' && !requestId) {
    const status = urlObj.searchParams.get('status') ?? undefined;
    json(res, 200, listRequests(status));
    return;
  }

  // GET /api/requests/:id
  if (req.method === 'GET' && requestId && !action) {
    const record = getRequest(requestId);
    if (!record) { json(res, 404, { error: 'not_found' }); return; }
    json(res, 200, record);
    return;
  }

  // POST /api/requests/:id/approve
  if (req.method === 'POST' && requestId && action === 'approve') {
    const record = getRequest(requestId);
    if (!record) { json(res, 404, { error: 'not_found' }); return; }
    if (record.status !== 'pending') {
      json(res, 409, { error: `request is already ${record.status}` }); return;
    }

    let body: { header_values?: Record<string, string> };
    try { body = JSON.parse(await readBody(req)); } catch { body = {}; }

    const headerValues = body.header_values ?? {};

    try {
      // 1. Get or create port route in NCG (returns actual route name, not recomputed)
      const route = await getOrCreatePortRoute(record.service_name, record.upstream_url);
      const routeName = route.name;

      // 2. Create injectors for each required header that has a value
      for (const spec of record.required_headers) {
        const value = headerValues[spec.name];
        if (!value) continue; // skip if operator didn't provide a value
        const injectorName = `${routeName}-${spec.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
        await createInjector(injectorName, routeName, spec.name, value, spec.description);

        // 3. Assign to session (if known)
        if (record.session_id) {
          await assignInjector(injectorName, record.session_id);
        }
      }

      // If no required_headers were provided but the operator gave values anyway
      for (const [header, value] of Object.entries(headerValues)) {
        const alreadyHandled = record.required_headers.some((s) => s.name === header);
        if (alreadyHandled) continue;
        const injectorName = `${routeName}-${header.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
        await createInjector(injectorName, routeName, header, value);
        if (record.session_id) {
          await assignInjector(injectorName, record.session_id);
        }
      }

      approveRequest(requestId, route.port);
      console.log(`[permit] Approved ${requestId}: port ${route.port} → ${record.upstream_url}`);
      json(res, 200, {
        ok: true,
        port: route.port,
        endpoint: `http://${NCG_INTERNAL_HOST}:${route.port}`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[permit] Approval failed for ${requestId}:`, msg);
      json(res, 500, { error: msg });
    }
    return;
  }

  // POST /api/requests/:id/deny
  if (req.method === 'POST' && requestId && action === 'deny') {
    const record = getRequest(requestId);
    if (!record) { json(res, 404, { error: 'not_found' }); return; }
    if (record.status !== 'pending') {
      json(res, 409, { error: `request is already ${record.status}` }); return;
    }

    let body: { reason?: string };
    try { body = JSON.parse(await readBody(req)); } catch { body = {}; }

    denyRequest(requestId, body.reason);
    console.log(`[permit] Denied ${requestId}: ${body.reason ?? '(no reason)'}`);
    json(res, 200, { ok: true });
    return;
  }

  json(res, 404, { error: 'not_found' });
}

function wrap(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  return (req: IncomingMessage, res: ServerResponse) => {
    handler(req, res).catch((err) => {
      console.error('Unhandled error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal_server_error' }));
      }
    });
  };
}

export function startServer(): Promise<void> {
  initDb();

  return new Promise((resolve) => {
    const agentServer = createServer(wrap(handleAgentRequest));
    agentServer.listen(AGENT_PORT, HOST, () => {
      console.log(`Permit agent API listening on ${HOST}:${AGENT_PORT}`);

      const adminServer = createServer(wrap(handleAdminRequest));
      adminServer.listen(ADMIN_PORT, HOST, () => {
        console.log(`Permit admin API listening on ${HOST}:${ADMIN_PORT}`);
        resolve();
      });
    });
  });
}

const isMain =
  process.argv[1]?.endsWith('server.js') ||
  process.argv[1]?.endsWith('server.ts');
if (isMain) {
  process.on('uncaughtException', (err) => console.error('Uncaught:', err));
  startServer();
}
