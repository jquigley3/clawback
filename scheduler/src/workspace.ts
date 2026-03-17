import * as path from 'path';
import * as fs from 'fs';
import { spawnSync } from 'child_process';
import { Mount, PathMap } from './types';

const WORKSPACES_HOST_PATH = process.env.WORKSPACES_HOST_PATH || '/Users/josh/Developer';

export function buildPathMap(mounts: Mount[]): PathMap {
  const hostToInternal = new Map<string, string>();
  const internalToHost = new Map<string, string>();

  for (const mount of mounts) {
    hostToInternal.set(mount.Source, mount.Destination);
    internalToHost.set(mount.Destination, mount.Source);
  }

  // Add workspaces root mapping
  hostToInternal.set(WORKSPACES_HOST_PATH, '/mnt/workspaces');
  internalToHost.set('/mnt/workspaces', WORKSPACES_HOST_PATH);

  return { hostToInternal, internalToHost };
}

export function translateToInternal(hostPath: string, map: PathMap): string {
  // Check for exact match
  if (map.hostToInternal.has(hostPath)) {
    return map.hostToInternal.get(hostPath)!;
  }

  // Check for prefix match
  for (const [hostPrefix, internalPrefix] of map.hostToInternal) {
    if (hostPath.startsWith(hostPrefix + '/')) {
      const relative = hostPath.slice(hostPrefix.length);
      return internalPrefix + relative;
    }
  }

  throw new Error(`Cannot translate host path: ${hostPath}`);
}

export function translateToHost(internalPath: string, map: PathMap): string {
  // Check for exact match
  if (map.internalToHost.has(internalPath)) {
    return map.internalToHost.get(internalPath)!;
  }

  // Check for prefix match
  for (const [internalPrefix, hostPrefix] of map.internalToHost) {
    if (internalPath.startsWith(internalPrefix + '/')) {
      const relative = internalPath.slice(internalPrefix.length);
      return hostPrefix + relative;
    }
  }

  throw new Error(`Cannot translate internal path: ${internalPath}`);
}

export function isGitRepo(internalPath: string): boolean {
  try {
    const result = spawnSync('git', ['-C', internalPath, 'rev-parse', '--git-dir'], {
      encoding: 'utf-8',
    });
    return result.status === 0;
  } catch (e) {
    return false;
  }
}

export async function createWorktree(opts: {
  workspacePath: string;
  sessionName: string;
}): Promise<{ worktreeInternalPath: string; worktreeHostPath: string }> {
  const worktreeDir = path.join(opts.workspacePath, '.worktrees', opts.sessionName);
  const result = spawnSync(
    'git',
    ['-C', opts.workspacePath, 'worktree', 'add', worktreeDir, '-b', opts.sessionName],
    { encoding: 'utf-8' }
  );

  if (result.status !== 0) {
    throw new Error(`Failed to create worktree: ${result.stderr}`);
  }

  return {
    worktreeInternalPath: worktreeDir,
    worktreeHostPath: worktreeDir, // Will be translated by caller
  };
}

export async function removeWorktree(workspacePath: string, worktreePath: string): Promise<void> {
  const result = spawnSync('git', ['-C', workspacePath, 'worktree', 'remove', '--force', worktreePath], {
    encoding: 'utf-8',
  });

  if (result.status !== 0) {
    console.warn(`Failed to remove worktree: ${result.stderr}`);
  }
}

export async function mergeWorktree(opts: {
  workspacePath: string;
  worktreePath: string;
  sessionName: string;
}): Promise<{ status: string; message: string }> {
  try {
    // Try fast-forward merge first
    const ffResult = spawnSync('git', ['-C', opts.workspacePath, 'merge', '--ff-only', opts.sessionName], {
      encoding: 'utf-8',
    });

    if (ffResult.status === 0) {
      await removeWorktree(opts.workspacePath, opts.worktreePath);
      return {
        status: 'fast-forward',
        message: 'Fast-forward merge completed',
      };
    }

    // Fall back to regular merge
    const mergeResult = spawnSync('git', ['-C', opts.workspacePath, 'merge', opts.sessionName], {
      encoding: 'utf-8',
    });

    if (mergeResult.status === 0) {
      await removeWorktree(opts.workspacePath, opts.worktreePath);
      return {
        status: 'merge',
        message: 'Merge completed',
      };
    }

    // Check for conflict state
    const statusResult = spawnSync('git', ['-C', opts.workspacePath, 'status', '--porcelain'], {
      encoding: 'utf-8',
    });

    if (statusResult.stdout.includes('UU') || statusResult.stdout.includes('AA') || statusResult.stdout.includes('DD')) {
      return {
        status: 'conflict',
        message: 'Merge has conflicts. Worktree left in place for manual resolution.',
      };
    }

    throw new Error(`Merge failed: ${mergeResult.stderr}`);
  } catch (e: any) {
    return {
      status: 'error',
      message: `Merge error: ${e.message}`,
    };
  }
}
