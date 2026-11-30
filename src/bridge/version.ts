// SPDX-License-Identifier: AGPL-3.0-only
//
// The number that says which build is running. It is "<major>.<minor>.<commits>": the first two come from package.json
// (raised by hand when something big lands) and the last is how many commits the folder has, so every push makes it
// larger without anybody having to remember to. The server at home keeps a full clone, so the count is right there;
// a folder that is not a git clone shows package.json's number as it stands.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface AppVersion {
  /** "0.2.68". */
  number: string;
  /** Short commit id and its subject; empty when the folder is not a git clone. */
  commit: string;
  subject: string;
  startedAt: string;
}

export type Git = (...args: string[]) => string;

/** package.json's "0.2.0" and 68 commits make "0.2.68". Anything that is not a number leaves the file's version alone. */
export function versionNumber(packageVersion: string, commits: number | null): string {
  const m = /^(\d+)\.(\d+)\.\d+/.exec(packageVersion);
  if (!m || commits === null || !Number.isInteger(commits) || commits < 1) return packageVersion || '0.0.0';
  return `${m[1]}.${m[2]}.${commits}`;
}

export function readVersion(root: string, git: Git = defaultGit(root), now = new Date()): AppVersion {
  let packageVersion = '';
  try {
    packageVersion = String((JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: unknown }).version ?? '');
  } catch {
    // no package.json next to the code: the number stays 0.0.0
  }
  let commit = '';
  let subject = '';
  let commits: number | null = null;
  try {
    [commit = '', subject = ''] = git('log', '-1', '--format=%h%x09%s').trim().split('\t');
    commits = Number(git('rev-list', '--count', 'HEAD').trim());
  } catch {
    // not a git folder
  }
  return { number: versionNumber(packageVersion, commits), commit, subject, startedAt: now.toISOString() };
}

function defaultGit(cwd: string): Git {
  return (...args) => execFileSync('git', ['-c', 'safe.directory=*', ...args], { cwd, encoding: 'utf8', timeout: 5000 });
}
