import * as http from 'http';
import * as fs from 'fs';
import { Mount, ContainerSummary } from './types';

const DOCKER_SOCKET = '/var/run/docker.sock';

interface DockerMount {
  Type: string;
  Source: string;
  Target: string;
}

interface DockerCreateRequest {
  Image: string;
  Cmd: string[];
  Env: string[];
  HostConfig: {
    Binds: string[];
    Tmpfs?: Record<string, string>;
    Mounts?: DockerMount[];
    NetworkMode: string;
  };
  NetworkingConfig: {
    EndpointsConfig: Record<string, object>;
  };
  Labels: Record<string, string>;
  WorkingDir: string;
}

function dockerRequest(method: string, path: string, body?: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const options = {
      socketPath: DOCKER_SOCKET,
      method,
      path,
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
          reject(new Error(`Docker API error (${res.statusCode}): ${data}`));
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

export async function getSelfContainerId(): Promise<string> {
  // Check if explicitly provided via environment
  if (process.env.SELF_CONTAINER_ID) {
    return process.env.SELF_CONTAINER_ID;
  }

  try {
    const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf-8');
    const match = cgroup.match(/([0-9a-f]{64})/);
    if (match) {
      return match[1];
    }
  } catch (e) {
    // fallback
  }

  const hostname = process.env.HOSTNAME || '';
  if (hostname.length === 64 && /^[0-9a-f]+$/.test(hostname)) {
    return hostname;
  }

  throw new Error('Could not determine container ID. Set SELF_CONTAINER_ID env var or ensure running in proper Docker context.');
}

export async function getSelfMounts(): Promise<Mount[]> {
  const containerId = await getSelfContainerId();
  const response = await dockerRequest('GET', `/containers/${containerId}/json`);
  return response.Mounts || [];
}

export async function createVolume(name: string): Promise<string> {
  const response = await dockerRequest('POST', '/volumes/create', { Name: name });
  return response.Name;
}

export async function removeVolume(name: string): Promise<void> {
  await dockerRequest('DELETE', `/volumes/${encodeURIComponent(name)}`);
}

export async function launchContainer(opts: {
  name: string;
  image: string;
  cmd: string[];
  env: string[];
  volumeName?: string;
  networkMode: string;
}): Promise<string> {
  const hostConfig: DockerCreateRequest['HostConfig'] = {
    Binds: [],
    NetworkMode: opts.networkMode,
  };

  if (opts.volumeName) {
    hostConfig.Mounts = [{ Type: 'volume', Source: opts.volumeName, Target: '/workspace' }];
  } else {
    hostConfig.Tmpfs = { '/workspace': '' };
  }

  const createReq: DockerCreateRequest = {
    Image: opts.image,
    Cmd: opts.cmd,
    Env: opts.env,
    HostConfig: hostConfig,
    NetworkingConfig: {
      EndpointsConfig: { [opts.networkMode]: {} },
    },
    Labels: {
      'sandbox.managed': 'true',
    },
    WorkingDir: '/workspace',
  };

  const createResp = await dockerRequest('POST', `/containers/create?name=${encodeURIComponent(opts.name)}`, createReq);
  const containerId = createResp.Id;

  // Start the container - POST to /start doesn't accept a body in modern Docker API
  await dockerRequest('POST', `/containers/${containerId}/start`);

  return containerId;
}

export async function getContainerIp(id: string): Promise<string> {
  const response = await dockerRequest('GET', `/containers/${id}/json`);
  const networks = response.NetworkSettings?.Networks || {};
  const networkName = Object.keys(networks)[0];
  if (networkName) {
    return networks[networkName].IPAddress || '';
  }
  return '';
}

export function streamLogs(
  id: string,
  onData: (chunk: string) => void,
  onEnd: () => void
): void {
  const options = {
    socketPath: DOCKER_SOCKET,
    method: 'GET',
    path: `/containers/${id}/logs?follow=1&stdout=1&stderr=1`,
  };

  const req = http.request(options, (res) => {
    let buffer = Buffer.alloc(0);

    res.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);

      // Parse Docker log framing: 1 byte type + 3 zero bytes + 4-byte big-endian size
      while (buffer.length >= 8) {
        const size = buffer.readUInt32BE(4);
        if (buffer.length < 8 + size) {
          break;
        }
        const logData = buffer.slice(8, 8 + size).toString('utf-8');
        onData(logData);
        buffer = buffer.slice(8 + size);
      }
    });

    res.on('end', onEnd);
  });

  req.on('error', (err) => {
    console.error('Log stream error:', err);
    onEnd();
  });

  req.end();
}

export async function waitForContainer(id: string): Promise<number> {
  const response = await dockerRequest('POST', `/containers/${id}/wait`, {});
  return response.StatusCode || 0;
}

export async function stopContainer(id: string): Promise<void> {
  await dockerRequest('POST', `/containers/${id}/stop`, {});
}

export async function removeContainer(id: string): Promise<void> {
  await dockerRequest('DELETE', `/containers/${id}`, {});
}

export async function listManagedContainers(): Promise<ContainerSummary[]> {
  const filters = {
    label: ['sandbox.managed=true'],
  };
  const response = await dockerRequest(
    'GET',
    `/containers/json?filters=${encodeURIComponent(JSON.stringify(filters))}`
  );
  return (response || []) as ContainerSummary[];
}
