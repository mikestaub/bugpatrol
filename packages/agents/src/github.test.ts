import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FixProposal, type Issue, parseConfig } from '@bugpatrol/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createIssue,
  createPr,
  ensureAssetsBranch,
  type Gh,
  ghReady,
  listFiled,
  resolveRepo,
  syncGitHub,
  uploadImage,
} from './github.js';
import { buildReport } from './report.js';
import { runPublisher } from './roles/publish.js';
import type { Runtime } from './types.js';
import { Workspace } from './workspace.js';

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  dirs = [];
});
const temp = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bugpatrol-gh-test-'));
  dirs.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

describe('GitHub client', () => {
  it('creates an orphan assets branch only when the ref is missing', async () => {
    const calls: string[][] = [];
    const gh: Gh = async (args) => {
      calls.push(args);
      if (args[1]?.endsWith('/git/ref/heads/assets')) throw new Error('404 Not Found');
      if (args[2]?.endsWith('/git/blobs')) return JSON.stringify({ sha: 'blob' });
      if (args[2]?.endsWith('/git/trees')) return JSON.stringify({ sha: 'tree' });
      if (args[2]?.endsWith('/git/commits')) return JSON.stringify({ sha: 'commit' });
      return '{}';
    };
    await ensureAssetsBranch(gh, 'o/r', 'assets');
    expect(calls.filter((args) => args.includes('POST'))).toHaveLength(4);
    const ref = calls.at(-1)!;
    expect(ref).toContain('repos/o/r/git/refs');
    calls.length = 0;
    await ensureAssetsBranch(
      async (args) => {
        calls.push(args);
        return '{}';
      },
      'o/r',
      'assets',
    );
    expect(calls).toHaveLength(1);
  });
  it('skips upload of an existing image', async () => {
    const dir = await temp();
    const path = join(dir, 'screen.png');
    await writeFile(path, 'png');
    const calls: string[][] = [];
    const url = await uploadImage(
      async (args) => {
        calls.push(args);
        return '{}';
      },
      'o/r',
      'assets',
      path,
      'iss_1',
    );
    expect(calls).toHaveLength(1);
    expect(url).toMatch(/iss_1\/[a-f0-9]{12}-screen\.png\?raw=true$/);
  });
  it('passes labels and a temporary body file to issue create', async () => {
    let body = '';
    const gh: Gh = async (args) => {
      body = await readFile(args[args.indexOf('--body-file') + 1]!, 'utf8');
      expect(args).toContain('--label');
      expect(args).toContain('bugpatrol');
      return 'https://github.com/o/r/issues/8';
    };
    expect(
      await createIssue(gh, {
        repo: 'o/r',
        title: 'Broken',
        body: 'Full report',
        labels: ['bugpatrol'],
        fingerprint: 'fp1',
      }),
    ).toEqual({ number: 8, url: 'https://github.com/o/r/issues/8' });
    expect(body).toBe('<!-- bugpatrol:fp=fp1 -->\nFull report');
  });
  it('gives an issue body an http block for http evidence', async () => {
    let body = '';
    const gh: Gh = async (args) => {
      body = await readFile(args[args.indexOf('--body-file') + 1]!, 'utf8');
      return 'https://github.com/o/r/issues/9';
    };
    const issue: Issue = {
      version: 1,
      id: 'iss_api',
      fingerprint: 'fp',
      title: 'An item read fails',
      body: 'GET /items/0 returns 500.',
      severity: 'major',
      status: 'new',
      candidateIds: [],
      evidence: {
        capture: {
          kind: 'http',
          exchange: {
            request: { method: 'GET', path: '/items/0', headers: { 'x-workspace-id': 'ws-a' } },
            response: {
              status: 500,
              headers: { 'content-type': 'application/json' },
              contentType: 'application/json',
              body: '{"error":{"message":"Division by zero.","token":"planted-secret"}}',
              bytes: 66,
            },
            latencyMs: 7,
            at: 'now',
          },
        },
      },
      judgement: { by: 'judge', reason: 'A server error', at: 'now' },
      occurrences: 1,
      firstSeenAt: 'now',
      lastSeenAt: 'now',
    };
    const report = buildReport({
      kind: 'issue',
      summary: 'Reading item 0 fails.',
      issue,
      candidates: [],
      imageUrl: () => undefined,
      redact: (text) => text.replaceAll('planted-secret', '{{TOKEN}}'),
    });
    await createIssue(gh, {
      repo: 'o/r',
      title: issue.title,
      body: report,
      labels: [],
      fingerprint: issue.fingerprint,
    });
    expect(body).toContain(
      [
        '```http',
        'GET /items/0',
        'x-workspace-id: ws-a',
        '',
        'HTTP 500 Internal Server Error (7 ms)',
        'content-type: application/json',
        '',
        '{"error":{"message":"Division by zero.","token":"{{TOKEN}}"}}',
        '```',
      ].join('\n'),
    );
    expect(body).not.toContain('planted-secret');
    expect(body).not.toContain('<img');
  });
  it('commits an uncommitted worktree, pushes it, and creates a PR', async () => {
    const dir = await temp();
    const remote = join(dir, 'remote.git');
    const source = join(dir, 'source');
    const worktree = join(dir, 'fix');
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['init', source]);
    git(source, 'config', 'user.email', 'test@example.com');
    git(source, 'config', 'user.name', 'Test');
    git(source, 'config', 'commit.gpgsign', 'false');
    await writeFile(join(source, 'app.txt'), 'broken');
    git(source, 'add', '-A');
    git(source, 'commit', '-m', 'initial');
    git(source, 'remote', 'add', 'origin', remote);
    git(source, 'push', '-u', 'origin', 'HEAD');
    git(source, 'worktree', 'add', '-b', 'fix-branch', worktree, 'HEAD');
    git(worktree, 'config', 'commit.gpgsign', 'false');
    await writeFile(join(worktree, 'app.txt'), 'fixed');
    const fix: FixProposal = {
      version: 1,
      id: 'fix_1',
      issueId: 'iss_1',
      status: 'proposed',
      runtime: 'fake',
      repo: source,
      branch: 'fix-branch',
      worktree,
      startedAt: 'now',
      error: 'Left uncommitted in the worktree: hook',
    };
    const issue = { id: 'iss_1', title: 'Broken screen' } as Issue;
    const gh: Gh = async (args) => {
      expect(args).toContain('--body-file');
      return 'https://github.com/o/r/pull/4';
    };
    const opened = await createPr(gh, {
      repo: 'o/r',
      defaultBranch: 'master',
      title: 'Fix screen',
      body: 'Report',
      labels: [],
      draft: true,
      fix,
      issue,
      commitMessage: 'fix: {title}',
    });
    expect(opened.number).toBe(4);
    expect(fix.commit).toBe(git(worktree, 'rev-parse', 'HEAD'));
    expect(fix.error).toBeUndefined();
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(git(source, 'ls-remote', 'origin', 'refs/heads/fix-branch')).toContain(fix.commit);
  });
});

describe('ghReady', () => {
  const config = parseConfig({
    version: 1,
    app: { connect: { url: 'http://localhost' } },
    agents: { github: { enabled: true, repo: 'o/r' } },
  });
  const ghError = (stderr: string, code = 1) =>
    Object.assign(new Error(`Command failed: gh (exit ${code})`), { stderr });

  it('accepts gh that reads the repository when it has no personal login', async () => {
    // A proxy or GitHub App supplies the credentials: `gh auth status` fails, the repository read works.
    const gh: Gh = async (args) => {
      if (args[0] === '--version') return 'gh version 2';
      if (args[0] === 'auth') throw ghError('gh auth manages a personal login, and this shell has none.', 4);
      if (args[0] === 'repo' && args[1] === 'view') return 'main';
      throw new Error(`Unexpected gh ${args.join(' ')}`);
    };
    expect(await ghReady(gh, config, '.')).toEqual({ ok: true, repo: 'o/r', defaultBranch: 'main' });
  });

  it('stops with the diagnostic gh gives when it cannot read the repository', async () => {
    const gh: Gh = async (args) => {
      if (args[0] === '--version') return 'gh version 2';
      throw ghError(
        'HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login',
      );
    };
    const ready = await ghReady(gh, config, '.');
    expect(ready.ok).toBe(false);
    expect(!ready.ok && ready.reason).toContain('gh cannot read o/r');
    expect(!ready.ok && ready.reason).toContain('HTTP 401: Bad credentials');
  });

  it('says when gh is not installed', async () => {
    const gh: Gh = async () => {
      throw ghError('spawn gh ENOENT');
    };
    const ready = await ghReady(gh, config, '.');
    expect(!ready.ok && ready.reason).toContain('the gh CLI is not installed');
  });
});

describe('resolveRepo', () => {
  const config = parseConfig({
    version: 1,
    app: { connect: { url: 'http://localhost' } },
    agents: { github: { enabled: true } },
  });

  it('bounds repository discovery and names the stalled command', async () => {
    const gh: Gh = (_args, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    await expect(resolveRepo(gh, config, '.', 20)).rejects.toThrow(
      /gh repo view --json nameWithOwner -q \.nameWithOwner` did not answer within 20 ms.*gh auth status/,
    );
  });
});

describe('listFiled', () => {
  it('lists open items and recent merged or closed PRs from every label', async () => {
    const config = parseConfig({
      version: 1,
      app: { connect: { url: 'http://localhost' } },
      agents: { github: { enabled: true, repo: 'o/r' } },
    });
    const recent = new Date().toISOString();
    const gh: Gh = async (args) => {
      const label = args[args.indexOf('--label') + 1];
      if (args[0] === 'issue') return label === 'bughunters' ? '[]' : '[{"number":9,"title":"Search shows Markdown"}]';
      if (label === 'bughunters')
        return JSON.stringify([
          {
            number: 5,
            title: 'fix: make Private clickable',
            state: 'MERGED',
            mergedAt: recent,
            files: [{ path: 'a.tsx' }],
          },
          { number: 3, title: 'fix: an old change', state: 'CLOSED', closedAt: '2020-01-01T00:00:00Z' },
        ]);
      return JSON.stringify([{ number: 6, title: 'fix: select Private', state: 'OPEN', files: [{ path: 'a.tsx' }] }]);
    };
    expect(await listFiled(gh, 'o/r', config)).toEqual([
      '- PR #6 [open]: fix: select Private (files: a.tsx)',
      '- PR #5 [merged]: fix: make Private clickable (files: a.tsx)',
      '- issue #9 [open]: Search shows Markdown',
    ]);
  });
});

describe('GitHub state sync', () => {
  const issue = (): Issue => ({
    version: 1,
    id: 'iss_1',
    fingerprint: 'issue-fp',
    title: 'Broken screen',
    body: 'Broken',
    severity: 'major',
    status: 'fix-proposed',
    screenId: 'home',
    candidateIds: [],
    evidence: { capture: { kind: 'image', screenshot: 'shot.png' } },
    judgement: { by: 'judge', reason: 'Broken', at: 'now' },
    occurrences: 1,
    firstSeenAt: 'now',
    lastSeenAt: 'now',
  });
  const fix = (): FixProposal => ({
    version: 1,
    id: 'fix_1',
    issueId: 'iss_1',
    status: 'verified',
    runtime: 'fake',
    repo: '',
    branch: 'fix',
    worktree: '',
    startedAt: 'now',
    pr: { number: 7, url: 'https://github.com/o/r/pull/7', draft: false },
  });
  async function fixture() {
    const root = await temp();
    const workspace = new Workspace(root);
    const config = parseConfig({
      version: 1,
      app: { source: '.', connect: { url: 'http://localhost' } },
      agents: { github: { enabled: true, repo: 'o/r' } },
    });
    let prs: unknown[] = [];
    let issues: unknown[] = [];
    const calls: string[][] = [];
    const gh: Gh = async (args) => {
      calls.push(args);
      if (args[0] === 'repo') return 'main';
      if (args[0] === 'pr') return JSON.stringify(prs);
      if (args[0] === 'issue') return JSON.stringify(issues);
      return '';
    };
    return {
      root,
      workspace,
      config,
      gh,
      calls,
      setPrs: (value: unknown[]) => {
        prs = value;
      },
      setIssues: (value: unknown[]) => {
        issues = value;
      },
    };
  }
  it('syncs issues without querying PRs in issues-only mode', async () => {
    const f = await fixture();
    f.config.agents.github.pullRequests = 'off';
    await f.workspace.saveFix(fix());
    await syncGitHub(f.root, f.config, { gh: f.gh });
    expect(f.calls.some((args) => args[0] === 'issue')).toBe(true);
    expect(f.calls.some((args) => args[0] === 'pr')).toBe(false);
  });
  it('rejects a closed PR once and records lessons and an event', async () => {
    const f = await fixture();
    await f.workspace.saveIssue(issue());
    await f.workspace.saveFix(fix());
    const pr = { number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN' };
    f.setPrs([pr]);
    await syncGitHub(f.root, f.config, { gh: f.gh });
    f.setPrs([{ ...pr, state: 'CLOSED', closedAt: '2026-09-25T01:00:00Z' }]);
    expect((await syncGitHub(f.root, f.config, { gh: f.gh })).changed).toEqual(['fix_1', 'iss_1']);
    expect(await f.workspace.readFix('fix_1')).toMatchObject({ status: 'rejected', pr: { state: 'closed' } });
    expect(await f.workspace.readIssue('iss_1')).toMatchObject({
      status: 'filed',
      fixRejected: { pr: 7, at: '2026-09-25T01:00:00Z' },
    });
    expect((await f.workspace.readMemory()).lessons).toMatchObject([
      { role: 'judge', source: 'rejected-pr' },
      { role: 'fixer', source: 'rejected-pr' },
    ]);
    expect((await f.workspace.listSessions())[0]?.id).toBeDefined();
    expect((await syncGitHub(f.root, f.config, { gh: f.gh })).changed).toEqual([]);
    expect((await f.workspace.readMemory()).lessons.map((item) => item.hits)).toEqual([1, 1]);
    expect(await f.workspace.listSessions()).toHaveLength(1);
    expect(f.calls.filter((args) => args[0] === 'repo')).toHaveLength(3);
  });
  it('records merged PR state without changing the fix', async () => {
    const f = await fixture();
    await f.workspace.saveIssue(issue());
    await f.workspace.saveFix(fix());
    f.setPrs([{ number: 7, url: 'https://github.com/o/r/pull/7', state: 'MERGED', mergedAt: '2026-09-25T01:00:00Z' }]);
    await syncGitHub(f.root, f.config, { gh: f.gh });
    expect(await f.workspace.readFix('fix_1')).toMatchObject({
      status: 'verified',
      pr: { state: 'merged', stateAt: '2026-09-25T01:00:00Z' },
    });
  });
  it('restores a reopened PR and issue', async () => {
    const f = await fixture();
    await f.workspace.saveIssue({
      ...issue(),
      status: 'dismissed',
      closedBy: { by: 'GitHub', reason: 'Closed on GitHub as not planned.', at: 'now' },
      fixRejected: { pr: 7, url: 'https://github.com/o/r/pull/7', at: 'now' },
      github: { number: 8, url: 'https://github.com/o/r/issues/8', at: 'now', state: 'closed' },
    });
    await f.workspace.saveFix({
      ...fix(),
      status: 'rejected',
      pr: { ...fix().pr!, state: 'closed' },
      retests: [
        { attempt: 1, outcome: 'fixed', reason: 'Gone', at: 'now' },
        { attempt: 2, outcome: 'error', reason: 'Setup failed', at: 'now' },
      ],
    });
    f.setPrs([{ number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN' }]);
    f.setIssues([{ number: 8, url: 'https://github.com/o/r/issues/8', state: 'OPEN', stateReason: 'REOPENED' }]);
    await syncGitHub(f.root, f.config, { gh: f.gh });
    expect(await f.workspace.readFix('fix_1')).toMatchObject({ status: 'verified', pr: { state: 'open' } });
    expect(await f.workspace.readIssue('iss_1')).toMatchObject({ status: 'filed', github: { state: 'open' } });
    expect((await f.workspace.readIssue('iss_1'))?.fixRejected).toBeUndefined();
    expect((await f.workspace.readIssue('iss_1'))?.closedBy).toBeUndefined();
  });
  it.each([
    ['NOT_PLANNED', 'dismissed'],
    ['COMPLETED', 'fixed'],
  ] as const)('handles a GitHub issue closed as %s', async (stateReason, status) => {
    const f = await fixture();
    await f.workspace.saveIssue({
      ...issue(),
      status: 'filed',
      candidateIds: ['cand_1'],
      github: { number: 8, url: 'https://github.com/o/r/issues/8', at: 'now' },
    });
    const session = await f.workspace.startSession('explorer');
    await f.workspace.appendCandidate(session.id, {
      id: 'cand_1',
      sessionId: session.id,
      source: 'explorer',
      fingerprint: 'candidate-fp',
      summary: 'Broken',
      severity: 'major',
      evidence: { capture: { kind: 'image', screenshot: 'shot.png' } },
      createdAt: 'now',
    });
    f.setIssues([
      {
        number: 8,
        url: 'https://github.com/o/r/issues/8',
        state: 'CLOSED',
        stateReason,
        closedAt: '2026-09-25T01:00:00Z',
      },
    ]);
    await syncGitHub(f.root, f.config, { gh: f.gh });
    expect(await f.workspace.readIssue('iss_1')).toMatchObject({
      status,
      closedBy: { by: 'GitHub', at: '2026-09-25T01:00:00Z' },
    });
    if (stateReason === 'NOT_PLANNED') {
      expect(Object.keys((await f.workspace.readTriage()).fingerprints).sort()).toEqual(['candidate-fp', 'issue-fp']);
      expect((await f.workspace.readMemory()).lessons[0]).toMatchObject({ role: 'judge', source: 'human' });
    }
  });
});

describe('fingerprint markers', () => {
  type Remote = { number: number; url: string; title: string; body: string; state: string; stateReason: string };
  /** A stubbed `gh` with one repo of issues, which a search finds by the text of the body. */
  function github(remote: Remote[] = []) {
    const calls: string[][] = [];
    const comments: string[] = [];
    const gh: Gh = async (args) => {
      calls.push(args);
      const [command, sub] = args;
      if (command === 'repo') return 'main';
      if (command === 'search')
        return JSON.stringify(
          remote
            .filter((item) => item.body.includes(args[2]!))
            .map(({ number, url, state, body }) => ({ number, url, state, body })),
        );
      if (command === 'issue' && sub === 'view')
        return remote.find((item) => item.number === Number(args[2]))!.stateReason;
      if (command === 'issue' && sub === 'create') {
        const number = remote.length + 1;
        const url = `https://github.com/o/r/issues/${number}`;
        const body = await readFile(args[args.indexOf('--body-file') + 1]!, 'utf8');
        remote.push({ number, url, title: args[args.indexOf('--title') + 1]!, body, state: 'OPEN', stateReason: '' });
        return url;
      }
      if (command === 'issue' && sub === 'reopen') {
        const item = remote.find((entry) => entry.number === Number(args[2]))!;
        item.state = 'OPEN';
        item.stateReason = 'REOPENED';
        comments.push(args[args.indexOf('--comment') + 1]!);
        return '';
      }
      if (command === 'issue' || command === 'pr') return '[]';
      return '{}';
    };
    const created = () => calls.filter((args) => args[0] === 'issue' && args[1] === 'create').length;
    return { gh, remote, calls, comments, created };
  }
  /** One night: a fresh workspace with one judged issue, and a judge that publishes it under `title`. */
  async function night(gh: Gh, title: string, patch: Partial<Issue> = {}) {
    const root = await temp();
    const workspace = new Workspace(root);
    await writeFile(join(root, 'shot.png'), 'png');
    const issue: Issue = {
      version: 1,
      id: 'iss_1',
      fingerprint: 'fp-items-500',
      title,
      body: 'GET /items/0 returns 500.',
      severity: 'major',
      status: 'new',
      candidateIds: [],
      evidence: { capture: { kind: 'image', screenshot: 'shot.png' } },
      judgement: { by: 'judge', reason: 'A server error', at: 'now' },
      occurrences: 1,
      firstSeenAt: 'now',
      lastSeenAt: 'now',
      ...patch,
    };
    await workspace.saveIssue(issue);
    const config = parseConfig({
      version: 1,
      app: { source: '.', connect: { url: 'http://localhost' } },
      agents: { github: { enabled: true, repo: 'o/r' } },
    });
    let judged = false;
    const runtime: Runtime = {
      label: 'fake',
      async run(task) {
        judged = true;
        const publish = task.tools.find((tool) => tool.name === 'publish')!;
        await publish.run({ issue_id: 'iss_1', title, summary: 'Reading an item fails.' });
        return { stop: 'done', steps: 1, costUsd: 0 };
      },
    };
    const outcomes = await runPublisher(root, config, { gh, createRuntime: () => runtime });
    return { outcomes, judged: () => judged, workspace, issue: (await workspace.readIssue('iss_1'))! };
  }

  it('second night reuses a closed issue by marker', async () => {
    const f = github();
    await night(f.gh, 'Reading an item gives a server error');
    expect(f.created()).toBe(1);
    expect(f.remote[0]!.body.startsWith('<!-- bugpatrol:fp=fp-items-500 -->')).toBe(true);
    f.remote[0]!.state = 'CLOSED';
    f.remote[0]!.stateReason = 'COMPLETED';

    const second = await night(f.gh, 'Reading an item gives a server error');
    expect(f.created()).toBe(1);
    expect(second.judged()).toBe(false);
    expect(second.issue.github).toMatchObject({ number: 1, state: 'open' });
    expect(second.issue.status).toBe('filed');
  });

  it('a title change does not refile', async () => {
    const f = github();
    await night(f.gh, 'Reading an item gives a server error');
    f.remote[0]!.title = 'GET /items/{id} crashes on id 0';

    const second = await night(f.gh, 'Item read fails with 500');
    expect(f.created()).toBe(1);
    expect(second.outcomes).toEqual([
      { issueId: 'iss_1', kind: 'issue', url: f.remote[0]!.url, reason: 'already filed as #1' },
    ]);
    expect(f.remote[0]!.title).toBe('GET /items/{id} crashes on id 0');
    expect(f.comments).toEqual([]);
  });

  it('completed and failing again reopens', async () => {
    const f = github();
    await night(f.gh, 'Reading an item gives a server error');
    f.remote[0]!.state = 'CLOSED';
    f.remote[0]!.stateReason = 'COMPLETED';

    // The same machine: the judge reopened its local issue as a regression.
    const again = await night(f.gh, 'Reading an item gives a server error', {
      status: 'new',
      regression: { at: 'now', fromStatus: 'fixed' },
      github: { number: 1, url: f.remote[0]!.url, at: 'then', state: 'closed', stateReason: 'completed' },
    });
    expect(f.created()).toBe(1);
    expect(f.remote[0]!.state).toBe('OPEN');
    expect(f.comments).toHaveLength(1);
    expect(f.comments[0]).toMatch(/saw this failure again/);
    expect(again.issue.github).toMatchObject({ number: 1, state: 'open', stateReason: 'reopened' });
  });

  it('not planned stays dismissed', async () => {
    const f = github();
    await night(f.gh, 'Reading an item gives a server error');
    f.remote[0]!.state = 'CLOSED';
    f.remote[0]!.stateReason = 'NOT_PLANNED';

    const second = await night(f.gh, 'Reading an item gives a server error');
    expect(f.created()).toBe(1);
    expect(f.comments).toEqual([]);
    expect(f.remote[0]!.state).toBe('CLOSED');
    expect(second.issue.status).toBe('dismissed');
    expect((await second.workspace.readTriage()).fingerprints['fp-items-500']).toMatchObject({
      decision: 'dismissed',
    });
  });
});
