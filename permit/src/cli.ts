#!/usr/bin/env node
// Permit CLI — human operator tool for approving/denying permission requests.
//
// Usage:
//   node dist/cli.js [--admin http://localhost:5001]
//   docker exec -it permit node dist/cli.js

import http from 'http';
import readline from 'readline';
import type { PermitRequestView } from './types.js';

const ADMIN_URL = process.env.ADMIN_URL ||
  process.argv.find((a) => a.startsWith('--admin='))?.slice(8) ||
  (process.argv.indexOf('--admin') >= 0 ? process.argv[process.argv.indexOf('--admin') + 1] : null) ||
  'http://localhost:5001';

function apiRequest(method: string, path: string, body?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, ADMIN_URL);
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
          try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
          catch { resolve(null); }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q: string): Promise<string> => new Promise((r) => rl.question(q, r));

function formatRequest(i: number, r: PermitRequestView): string {
  const headers = r.required_headers.map((h) =>
    `         ${h.name}: ${h.description}${h.example ? ` (e.g. ${h.example})` : ''}`
  ).join('\n');

  return [
    `\n[${i + 1}] ${r.service_name}  (${r.status})`,
    `    from:     ${r.session_name ?? r.container_ip} (${r.container_ip})`,
    `    upstream: ${r.upstream_url}`,
    r.description ? `    reason:   ${r.description}` : '',
    headers ? `    headers needed:\n${headers}` : '',
    `    id:       ${r.id}`,
    `    at:       ${r.created_at}`,
  ].filter(Boolean).join('\n');
}

async function loop(): Promise<void> {
  console.clear();
  console.log(`Permit CLI  →  ${ADMIN_URL}\n`);

  const requests = (await apiRequest('GET', '/api/requests?status=pending')) as PermitRequestView[];
  if (!requests.length) {
    console.log('No pending requests.');
    const again = await ask('\nPress Enter to refresh, or q to quit: ');
    if (again.trim().toLowerCase() !== 'q') return loop();
    rl.close();
    return;
  }

  requests.forEach((r, i) => console.log(formatRequest(i, r)));

  console.log('\nEnter number to select, or q to quit:');
  const sel = (await ask('> ')).trim().toLowerCase();
  if (sel === 'q') { rl.close(); return; }

  const idx = parseInt(sel, 10) - 1;
  if (isNaN(idx) || idx < 0 || idx >= requests.length) {
    console.log('Invalid selection.');
    await ask('Press Enter to continue...');
    return loop();
  }

  const req = requests[idx];
  console.log(formatRequest(idx, req));
  const action = (await ask('\n[a]pprove / [d]eny / [b]ack? ')).trim().toLowerCase();

  if (action === 'b') return loop();

  if (action === 'd') {
    const reason = (await ask('Reason (optional): ')).trim();
    await apiRequest('POST', `/api/requests/${req.id}/deny`, { reason: reason || undefined });
    console.log('✗ Denied.');
    await ask('Press Enter to continue...');
    return loop();
  }

  if (action === 'a') {
    const headerValues: Record<string, string> = {};

    if (req.required_headers.length > 0) {
      console.log('\nProvide values for required headers:');
      for (const spec of req.required_headers) {
        const prompt = spec.example
          ? `  ${spec.name} (${spec.description}, e.g. ${spec.example}): `
          : `  ${spec.name} (${spec.description}): `;
        const value = (await ask(prompt)).trim();
        if (value) headerValues[spec.name] = value;
      }
    } else {
      console.log('\nNo required headers declared. You can provide extra headers below.');
      console.log('Enter header:value pairs (one per line, blank to finish):');
      while (true) {
        const line = (await ask('  ')).trim();
        if (!line) break;
        const colon = line.indexOf(':');
        if (colon < 0) { console.log('  Format: HeaderName: value'); continue; }
        headerValues[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
      }
    }

    const result = await apiRequest('POST', `/api/requests/${req.id}/approve`, { header_values: headerValues }) as { ok?: boolean; port?: number; error?: string };
    if (result.ok) {
      console.log(`✓ Approved. Agent can reach ${req.upstream_url} on port ${result.port}.`);
    } else {
      console.log(`✗ Error: ${result.error}`);
    }
    await ask('Press Enter to continue...');
    return loop();
  }

  console.log('Unknown action.');
  await ask('Press Enter to continue...');
  return loop();
}

loop().catch((err) => {
  console.error('CLI error:', err.message);
  rl.close();
  process.exit(1);
});
