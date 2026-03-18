// NCG admin API client
import http from 'http';

const NCG_URL = process.env.NCG_URL || 'http://ncg-proxy:3100';

function ncgRequest(method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, NCG_URL);
    const payload = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: url.hostname,
        port: parseInt(url.port, 10) || 80,
        path: url.pathname + url.search,
        method,
        headers: {
          'content-type': 'application/json',
          ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode!, data: JSON.parse(Buffer.concat(chunks).toString()) });
          } catch {
            resolve({ status: res.statusCode!, data: null });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export interface NcgSession {
  id: string;
  name: string;
  container_ip: string | null;
  status: string;
}

export async function findSessionByIp(ip: string): Promise<NcgSession | null> {
  const normalized = ip.replace(/^::ffff:/, '');
  const { data } = await ncgRequest('GET', '/api/sessions?status=active');
  const sessions = data as NcgSession[];
  return sessions.find((s) => s.container_ip === normalized) ?? null;
}

export async function getOrCreatePortRoute(serviceName: string, upstreamUrl: string): Promise<{ id: string; port: number; name: string }> {
  // Check if a port route already exists for this upstream
  const { data: routes } = await ncgRequest('GET', '/api/routes?type=port');
  const existing = (routes as Array<{ id: string; name: string; upstream_url: string; port: number }>)
    .find((r) => r.upstream_url === upstreamUrl);
  if (existing) return { id: existing.id, port: existing.port, name: existing.name };

  // Create a new one (port auto-assigned by NCG)
  const routeName = `${serviceName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-port`;
  const { status, data } = await ncgRequest('POST', '/api/routes', {
    name: routeName,
    type: 'port',
    upstream_url: upstreamUrl,
    description: `Port route for ${serviceName} (auto-created by permit)`,
  });
  if (status !== 201) {
    throw new Error(`NCG route creation failed (${status}): ${JSON.stringify(data)}`);
  }
  const created = data as { id: string; name: string; port: number };
  return { id: created.id, port: created.port, name: created.name };
}

export async function createInjector(
  name: string,
  routeName: string,
  header: string,
  value: string,
  description?: string,
): Promise<string> {
  // Idempotent: delete and recreate if exists (value may have changed)
  await ncgRequest('DELETE', `/api/injectors/${encodeURIComponent(name)}`);

  const { status, data } = await ncgRequest('POST', '/api/injectors', {
    name,
    route_name: routeName,
    inject_header: header,
    inject_value: value,
    description,
  });
  if (status !== 201) {
    throw new Error(`NCG injector creation failed (${status}): ${JSON.stringify(data)}`);
  }
  return (data as { id: string }).id;
}

export async function assignInjector(injectorName: string, sessionId: string): Promise<void> {
  const { status, data } = await ncgRequest('POST', `/api/injectors/${encodeURIComponent(injectorName)}/assignments`, {
    session_id: sessionId,
  });
  if (status !== 201 && status !== 409) {
    throw new Error(`NCG injector assignment failed (${status}): ${JSON.stringify(data)}`);
  }
}
