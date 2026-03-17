import * as http from 'http';
import * as url from 'url';

const NCG_URL = process.env.NCG_URL || 'http://ncg-proxy:3100';

function ncgRequest(
  method: string,
  path: string,
  body?: any
): Promise<any> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new url.URL(path, NCG_URL);
    const options = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || 80,
      path: parsedUrl.pathname + parsedUrl.search,
      method,
      headers: {
        'Content-Type': 'application/json',
      },
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(`NCG API error (${res.statusCode}): ${data}`));
        } else {
          try {
            resolve(data ? JSON.parse(data) : {});
          } catch (e) {
            resolve(data);
          }
        }
      });
    });

    req.on('error', reject);
    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

export async function createNcgSession(name: string): Promise<{ id: string; name: string }> {
  return ncgRequest('POST', '/api/sessions', { name });
}

export async function updateNcgSession(
  id: string,
  data: { container_id?: string; container_name?: string; container_ip?: string }
): Promise<void> {
  await ncgRequest('PATCH', `/api/sessions/${id}`, data);
}

export async function stopNcgSession(id: string): Promise<void> {
  await ncgRequest('POST', `/api/sessions/${id}/stop`, {});
}

export async function ensureOauthInjector(token: string): Promise<void> {
  const inject_value = `Bearer ${token}`;
  try {
    // Try to get existing injector
    await ncgRequest('GET', '/api/injectors/oauth-global');
  } catch (err: any) {
    if (err.message.includes('404')) {
      // Create new injector
      await ncgRequest('POST', '/api/injectors', {
        name: 'oauth-global',
        route_name: 'anthropic',
        inject_header: 'Authorization',
        inject_value,
      });
      return;
    }
    throw err;
  }

  // Update existing injector with fresh token
  await ncgRequest('PATCH', '/api/injectors/oauth-global', {
    inject_value,
  });
}

export async function assignOauthInjector(ncgSessionId: string): Promise<void> {
  await ncgRequest('POST', '/api/injectors/oauth-global/assignments', {
    session_id: ncgSessionId,
  });
}

export async function listNcgSessions(): Promise<any[]> {
  return ncgRequest('GET', '/api/sessions');
}
