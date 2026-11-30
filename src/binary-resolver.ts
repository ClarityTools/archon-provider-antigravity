import { existsSync, accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface ResolvedBinary {
  path: string;
  source: 'config' | 'path' | 'gemini-bin';
}

function isExecutable(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinary(
  configuredPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): ResolvedBinary | undefined {
  if (configuredPath && configuredPath.trim().length > 0) {
    const trimmed = configuredPath.trim();
    if (isExecutable(trimmed)) {
      return { path: trimmed, source: 'config' };
    }
    const viaWhich = Bun.which(trimmed, { PATH: env.PATH ?? process.env.PATH ?? '' });
    if (viaWhich && isExecutable(viaWhich)) {
      return { path: viaWhich, source: 'config' };
    }
    return undefined;
  }

  const fromPath = Bun.which('agy', { PATH: env.PATH ?? process.env.PATH ?? '' });
  if (fromPath && isExecutable(fromPath)) {
    return { path: fromPath, source: 'path' };
  }

  const home = env.HOME ?? process.env.HOME ?? homedir();
  const defaultLocations = [
    join(home, '.gemini', 'bin', 'agy'),
    join(home, '.local', 'bin', 'agy'),
  ];
  for (const candidate of defaultLocations) {
    if (isExecutable(candidate)) {
      return { path: candidate, source: 'gemini-bin' };
    }
  }

  return undefined;
}
