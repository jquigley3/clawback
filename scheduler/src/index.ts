import express, { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import * as path from 'path';
import * as fs from 'fs';
import * as docker from './docker';
import * as ncg from './ncg';
import * as workspace from './workspace';
import * as credentials from './credentials';
import { retryQueue, detectRateLimit } from './queue';
import { Session, CreateSessionRequest, PathMap, Mount } from './types';

const app = express();
app.use(express.json());

const PORT = 4000;
const MAX_OUTPUT_SIZE = 256 * 1024; // 256KB

let pathMap: PathMap;
let sessions = new Map<string, Session>();
let currentOAuthToken: string | null = null;

// UUID -> Session map for fast lookup
function getSession(id: string): Session | null {
  return sessions.get(id) || null;
}

function createSession(req: CreateSessionRequest): Session {
  const name = req.name || `session-${Date.now()}`;
  const id = uuidv4();

  return {
    id,
    name,
    ncgSessionId: null,
    containerId: null,
    containerName: `sandbox-${name}`,
    status: 'starting',
    mode: req.mode || 'auto',
    prompt: req.prompt || null,
    args: req.args || [],
    workspaceHostPath: req.workspace || null,
    worktreeHostPath: null,
    worktreeCreated: false,
    volumeName: null,
    output: '',
    exitCode: null,
    createdAt: new Date().toISOString(),
    completedAt: null,
    error: null,
    retryCount: 0,
  };
}

async function launchSession(session: Session): Promise<void> {
  try {
    // Validate workspace
    if (!session.workspaceHostPath) {
      throw new Error('Workspace path required');
    }

    // Create a Docker volume for workspace persistence
    const volumeName = 'workspace-' + session.name;
    await docker.createVolume(volumeName);
    session.volumeName = volumeName;

    // Create NCG session
    const ncgSession = await ncg.createNcgSession(session.name);
    session.ncgSessionId = ncgSession.id;

    // Build container command
    let cmd: string[];
    if (session.mode === 'auto') {
      const args = session.args ? ' ' + session.args.join(' ') : '';
      // Properly escape the prompt for shell
      const escapedPrompt = (session.prompt || '').replace(/'/g, "'\\''");
      cmd = [
        '/bin/sh',
        '-c',
        `claude --dangerously-skip-permissions -p '${escapedPrompt}' --verbose --output-format stream-json${args}`,
      ];
    } else {
      cmd = ['/bin/sh', '-c', 'sleep infinity'];
    }

    // Build session container environment
    const sessionEnv = ['ANTHROPIC_BASE_URL=http://ncg-proxy:3100/anthropic'];

    // Pass credentials for OAuth auth inside session containers
    if (process.env.CLAUDE_CREDENTIALS_JSON) {
      sessionEnv.push(`CLAUDE_CREDENTIALS_JSON=${process.env.CLAUDE_CREDENTIALS_JSON}`);
    } else if (process.env.ANTHROPIC_API_KEY) {
      sessionEnv.push(`ANTHROPIC_API_KEY=${process.env.ANTHROPIC_API_KEY}`);
    } else {
      sessionEnv.push('ANTHROPIC_API_KEY=placeholder');
    }

    // Launch container
    const containerId = await docker.launchContainer({
      name: session.containerName,
      image: 'sandbox-claude:latest',
      cmd: cmd as string[],
      env: sessionEnv,
      volumeName: session.volumeName ?? undefined,
      networkMode: 'sandbox-net',
    });

    session.containerId = containerId;
    session.status = 'running';

    // Update in sessions map
    sessions.set(session.id, session);

    // Background tasks
    (async () => {
      try {
        // Wait 200ms then get container IP
        await new Promise((resolve) => setTimeout(resolve, 200));
        const containerIp = await docker.getContainerIp(containerId);

        // Update NCG session
        await ncg.updateNcgSession(session.ncgSessionId!, {
          container_id: containerId,
          container_name: session.containerName,
          container_ip: containerIp,
        });

        // Assign OAuth injector if token available
        if (currentOAuthToken) {
          try {
            await ncg.assignOauthInjector(session.ncgSessionId!);
          } catch (err) {
            console.warn('Failed to assign OAuth injector:', err);
          }
        }

        // Stream logs
        await new Promise<void>((resolve) => {
          docker.streamLogs(
            containerId,
            (chunk) => {
              session.output = (session.output + chunk).slice(-MAX_OUTPUT_SIZE);
            },
            resolve
          );
        });

        // Wait for container
        const exitCode = await docker.waitForContainer(containerId);
        session.exitCode = exitCode;
        session.completedAt = new Date().toISOString();

        // Detect rate limiting
        const rateLimit = detectRateLimit(session.output);
        if (rateLimit.isRateLimited) {
          session.status = 'rate_limited';
          session.retryCount++;
          const backoffMs = retryQueue.getBackoffMs(session.retryCount - 1);
          retryQueue.enqueue(session.id, backoffMs, { workspace: session.workspaceHostPath });
          return;
        }

        // Check exit code
        if (exitCode === 0) {
          session.status = 'completed';

          // Merge worktree if created
          if (session.worktreeCreated && session.worktreeHostPath && session.workspaceHostPath) {
            const mergeResult = await workspace.mergeWorktree({
              workspacePath: session.workspaceHostPath,
              worktreePath: session.worktreeHostPath,
              sessionName: session.name,
            });
            session.output += `\n\n[Merge result: ${mergeResult.status}] ${mergeResult.message}`;
          }
        } else {
          session.status = 'failed';
          session.error = `Container exited with code ${exitCode}`;
        }

        // Update NCG status
        const ncgStatus =
          session.status === 'completed' ? 'completed' : session.status === 'failed' ? 'failed' : 'running';
        await ncg.updateNcgSession(session.ncgSessionId!, {});
      } catch (err: any) {
        console.error('Session error:', err);
        session.status = 'failed';
        session.error = err.message;
        session.completedAt = new Date().toISOString();

        // Stop NCG session
        if (session.ncgSessionId) {
          try {
            await ncg.stopNcgSession(session.ncgSessionId);
          } catch (e) {
            console.warn('Failed to stop NCG session:', e);
          }
        }
      }
    })();
  } catch (err: any) {
    session.status = 'failed';
    session.error = err.message;
    session.completedAt = new Date().toISOString();

    if (session.ncgSessionId) {
      try {
        await ncg.stopNcgSession(session.ncgSessionId);
      } catch (e) {
        console.warn('Failed to stop NCG session:', e);
      }
    }
  }
}

// Routes
app.get('/health', (req: Request, res: Response) => {
  res.json({ ok: true });
});

app.post('/sessions', async (req: Request, res: Response) => {
  try {
    const sessionReq = req.body as CreateSessionRequest;
    const session = createSession(sessionReq);
    sessions.set(session.id, session);

    // Launch async
    launchSession(session).catch((err) => {
      console.error('Failed to launch session:', err);
      session.status = 'failed';
      session.error = err.message;
    });

    res.status(202).json({
      id: session.id,
      name: session.name,
      status: session.status,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/sessions', (req: Request, res: Response) => {
  const sessionArray = Array.from(sessions.values()).map((s) => ({
    id: s.id,
    name: s.name,
    status: s.status,
    createdAt: s.createdAt,
    completedAt: s.completedAt,
  }));
  res.json(sessionArray);
});

app.get('/sessions/:id', (req: Request, res: Response) => {
  const session = getSession(req.params.id);
  if (!session) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  res.json(session);
});

app.delete('/sessions/:id', async (req: Request, res: Response) => {
  const session = getSession(req.params.id);
  if (!session) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  try {
    // Stop container
    if (session.containerId) {
      await docker.stopContainer(session.containerId);
      await docker.removeContainer(session.containerId);
    }

    // Update NCG
    if (session.ncgSessionId) {
      await ncg.stopNcgSession(session.ncgSessionId);
    }

    // Remove worktree
    if (session.worktreeCreated && session.workspaceHostPath && session.worktreeHostPath) {
      await workspace.removeWorktree(session.workspaceHostPath, session.worktreeHostPath);
    }

    // Remove workspace volume
    if (session.volumeName) {
      try {
        await docker.removeVolume(session.volumeName);
      } catch (e) {
        console.warn('Failed to remove workspace volume:', e);
      }
    }

    session.status = 'stopped';
    session.completedAt = new Date().toISOString();

    res.json({ status: 'stopped' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Startup
async function startup(): Promise<void> {
  console.log('Starting sandbox scheduler...');

  try {
    // Build path map from known mounts (from docker-compose)
    // These are: /mnt/workspaces -> host workspaces, /mnt/claude-credentials -> ~/.claude
    const staticMounts: Mount[] = [
      {
        Source: process.env.WORKSPACES_HOST_PATH || '/Users/josh/Developer',
        Destination: '/mnt/workspaces',
        Mode: 'rw',
        RW: true,
        Propagation: 'rprivate',
      },
      {
        Source: path.join(process.env.HOME || '/root', '.claude'),
        Destination: '/mnt/claude-credentials',
        Mode: 'ro',
        RW: false,
        Propagation: 'rprivate',
      },
    ];

    pathMap = workspace.buildPathMap(staticMounts);
    console.log('Path map built from static mounts');

    // Read initial OAuth token
    currentOAuthToken = credentials.readCurrentToken();
    if (currentOAuthToken) {
      console.log('OAuth token found, ensuring injector...');
      try {
        await ncg.ensureOauthInjector(currentOAuthToken);
      } catch (err) {
        console.warn('Failed to ensure OAuth injector:', err);
      }
    }

    // Start credential watcher
    credentials.startCredentialWatcher((token) => {
      console.log('Credential changed, updating injector...');
      currentOAuthToken = token;
      if (token) {
        ncg.ensureOauthInjector(token).catch((err) => {
          console.warn('Failed to update OAuth injector:', err);
        });
      }
    });

    // Setup retry queue callback
    retryQueue.setOnRetry(async (sessionId) => {
      const session = getSession(sessionId);
      if (session) {
        console.log(`Retrying session ${sessionId}`);
        // Reset for retry
        session.containerId = null;
        session.status = 'starting';
        session.output = '';
        await launchSession(session);
      }
    });

    // Scan existing containers
    const containers = await docker.listManagedContainers();
    console.log(`Found ${containers.length} existing managed containers`);

    // Start Express
    app.listen(PORT, () => {
      console.log(`Scheduler listening on port ${PORT}`);
    });
  } catch (err) {
    console.error('Startup failed:', err);
    process.exit(1);
  }
}

startup();
