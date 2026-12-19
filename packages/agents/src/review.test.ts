import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { type Platform, type PrReview, parseConfig, paths, type ReviewVerdict, type Routine } from '@bugpatrol/core';
import { createDriver, type UiElement } from '@bugpatrol/drivers';
import { describe, expect, it, vi } from 'vitest';
import type { Gh } from './github.js';
import { numberDiff, REVIEW_MARKER, renderReview, SUPERSEDED_MARKER } from './review-comment.js';
import { reviewPullRequest } from './roles/review.js';
import { FakeDriver } from './testing/fake-driver.js';
import type { RoleOutcome, RoleTask, Runtime, Tool } from './types.js';
import { Workspace } from './workspace.js';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd })).stdout.trim();

/** A source checkout on main, and an origin that has pull request 7 with one changed file. */
async function fixture(
  github: Record<string, unknown> = { enabled: true, repo: 'o/r' },
  review: Record<string, unknown> = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-review-'));
  const origin = join(root, 'origin.git');
  const source = join(root, 'source');
  await git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  await git(root, 'init', '-q', '-b', 'main', source);
  for (const [key, value] of [
    ['user.email', 'test@example.com'],
    ['user.name', 'Bugpatrol Test'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', '/dev/null'],
  ])
    await git(source, 'config', key!, value!);
  await writeFile(join(source, 'settings.txt'), 'save works\n');
  await git(source, 'add', '-A');
  await git(source, 'commit', '-q', '-m', 'initial');
  await git(source, 'remote', 'add', 'origin', origin);
  await git(source, 'push', '-q', 'origin', 'main');
  await git(source, 'checkout', '-q', '-b', 'feature');
  await writeFile(join(source, 'settings.txt'), 'save is broken\n');
  await git(source, 'commit', '-q', '-am', 'change settings');
  const head = await git(source, 'rev-parse', 'HEAD');
  await git(source, 'push', '-q', 'origin', 'feature:refs/pull/7/head');
  await git(source, 'checkout', '-q', 'main');
  const config = parseConfig({
    version: 1,
    app: { source: 'source', connect: { url: 'fake://home' } },
    agents: { github, review },
  });
  return { root, source, head, base: await git(source, 'rev-parse', 'main'), config, workspace: new Workspace(root) };
}

/**
 * `reviews` and `comments` are the rows that the jq filters of the review print.
 * `issues` are the issues that the pull request closes.
 */
function fakeGh(
  state: {
    fork?: boolean;
    reviews?: string;
    comments?: string;
    /** The ids of the PR comments that the sticky-comment query selects. */
    sticky?: string;
    body?: string;
    /** `repo` is the issue's repository when it is not the pull request's own. */
    issues?: { number: number; title: string; body: string; repo?: string }[];
  } = {},
) {
  const calls: { args: string[]; input?: string }[] = [];
  const gh: Gh = async (args, opts) => {
    calls.push({ args, input: opts?.input });
    if (args[0] === '--version' || args[0] === 'auth') return '';
    if (args[0] === 'repo') return 'main';
    if (args[0] === 'pr')
      return JSON.stringify({
        number: 7,
        title: 'Change settings',
        body: state.body ?? 'Changes how the settings screen saves.',
        url: 'https://github.com/o/r/pull/7',
        baseRefName: 'main',
        isCrossRepository: Boolean(state.fork),
        closingIssuesReferences: (state.issues ?? []).map((issue) => ({
          number: issue.number,
          url: `https://github.com/${issue.repo ?? 'o/r'}/issues/${issue.number}`,
          repository: {
            name: (issue.repo ?? 'o/r').split('/')[1],
            owner: { login: (issue.repo ?? 'o/r').split('/')[0] },
          },
        })),
      });
    if (args[0] === 'api' && args[1] === 'repos/o/r/pulls/7')
      return JSON.stringify({
        title: 'Change settings',
        body: state.body ?? 'Changes how the settings screen saves.',
        html_url: 'https://github.com/o/r/pull/7',
        base: { ref: 'main', repo: { id: 1, full_name: 'o/r' } },
        head: { repo: state.fork ? { id: 2 } : { id: 1 } },
      });
    const restIssue = args[0] === 'api' ? /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(args[1] ?? '') : null;
    if (restIssue) {
      const issue = state.issues?.find(
        (item) => (item.repo ?? 'o/r') === restIssue[1] && String(item.number) === restIssue[2],
      );
      if (!issue) throw new Error(`Unexpected gh ${args.join(' ')}`);
      return JSON.stringify(issue);
    }
    if (args[0] === 'issue') {
      const issue = state.issues?.find(
        (item) => `https://github.com/${item.repo ?? 'o/r'}/issues/${item.number}` === args[2],
      );
      if (!issue) throw new Error(`Unexpected gh ${args.join(' ')}`);
      return JSON.stringify(issue);
    }
    if (args.includes('--paginate'))
      return (
        (args[2]!.endsWith('/issues/7/comments')
          ? state.sticky
          : args[2]!.endsWith('/reviews')
            ? state.reviews
            : state.comments) ?? ''
      );
    if (args.some((arg) => /\/issues\/(7\/)?comments/.test(arg)))
      return JSON.stringify({ html_url: 'https://github.com/o/r/pull/7#issuecomment-91' });
    if (args.includes('DELETE')) return '';
    if (args[1] === 'graphql') return '{}';
    if (args.some((arg) => arg.endsWith('/check-runs')))
      return JSON.stringify({ html_url: 'https://github.com/o/r/runs/1' });
    if (args.some((arg) => arg.includes('/reviews')))
      return JSON.stringify({ html_url: 'https://github.com/o/r/pull/7#pullrequestreview-1' });
    if (args.includes('PUT')) return '{}';
    if (args[1]?.includes('/git/ref/heads/')) return '{}';
    // An image that the assets branch does not have yet.
    if (args[1]?.includes('/contents/')) throw Object.assign(new Error('HTTP 404'), { stderr: 'Not Found' });
    throw new Error(`Unexpected gh ${args.join(' ')}`);
  };
  const sent = (method: string, path: string) =>
    calls
      .filter((call) => call.args.includes(method) && call.args.some((arg) => arg.includes(path)))
      .map((call) => ({
        path: call.args.find((arg) => arg.startsWith('repos/'))!,
        input: call.input ? (JSON.parse(call.input) as Record<string, unknown>) : undefined,
      }));
  type Posted = {
    commit_id: string;
    event: string;
    body: string;
    comments: { path: string; line: number; side: string; body: string }[];
  };
  const posted = () => sent('POST', '/reviews').map((call) => call.input as Posted);
  /** The body of the sticky PR comment, as last created or edited. */
  const sticky = () =>
    [...sent('POST', '/issues/7/comments'), ...sent('PATCH', '/issues/comments/')].at(-1)?.input?.body as string;
  return { gh, calls, sent, posted, sticky, state };
}

const tool = (task: RoleTask, name: string) => task.tools.find((item) => item.name === name)!;

/** The judge that classifies an author's claims: it leaves each claim testable on the platform of the app. */
async function classifyAll(task: RoleTask): Promise<boolean> {
  if (!tool(task, 'classify_claim')) return false;
  await tool(task, 'finish').run({ summary: 'All testable.' });
  return true;
}
const screens = () =>
  new FakeDriver({ home: { elements: [] }, settings: { elements: [], color: 40 } }, 'home') as FakeDriver;

/**
 * The three agents of a review, scripted: the explorer reports `reports` bugs, and the judge gives `verdict`.
 * With `line`, the judge puts the finding on that line of settings.txt.
 */
function scripted(
  verdict: ReviewVerdict,
  reports = 1,
  line?: number,
  explorer: { finish?: Record<string, unknown>; stop?: RoleOutcome['stop']; steps?: number } = {},
) {
  const tasks: RoleTask[] = [];
  const refusals: string[] = [];
  const runtime: Runtime = {
    label: 'scripted',
    async run(task) {
      tasks.push(task);
      if (tool(task, 'report_bug')) {
        await tool(task, 'open').run({ url: 'fake://settings' });
        for (let index = 0; index < reports; index++)
          await tool(task, 'report_bug').run({
            screen_id: 'unrecorded',
            title: `Save does nothing ${index}`,
            what_is_wrong: 'The save button does not save.',
            expected: 'The settings are saved.',
            severity: 'major',
          });
        if (explorer.finish) {
          const long = await tool(task, 'finish').run({ tested: ['x'.repeat(200)], untested: [] });
          if (long.isError) refusals.push(long.content.map((item) => ('text' in item ? item.text : '')).join(''));
          await tool(task, 'finish').run(explorer.finish);
        } else {
          const done = await tool(task, 'finish').run({ tested: ['The settings screen'], untested: [] });
          expect(done.isError).toBeFalsy();
        }
        if (explorer.stop)
          return {
            stop: explorer.stop,
            steps: explorer.steps ?? 15,
            costUsd: 0.5,
            finished: explorer.stop === 'max-steps',
          };
      } else if (tool(task, 'add_claim')) {
        // A source that the pull request does not have.
        const wrong = await tool(task, 'add_claim').run({
          text: 'Fixes the login.',
          platform: 'web',
          source: 'issue',
          issue: 99,
          testable: true,
        });
        expect(wrong.isError).toBe(true);
        // An untestable claim needs a reason.
        const bare = await tool(task, 'add_claim').run({
          text: 'Cleans up the settings code.',
          platform: 'web',
          source: 'body',
          testable: false,
        });
        expect(bare.isError).toBe(true);
        const commit = /commit ([0-9a-f]{40})/.exec(task.prompt)![1];
        await tool(task, 'add_claim').run({
          text: 'The save button saves the settings.',
          platform: 'web',
          source: 'commit',
          commit,
          testable: true,
        });
        await tool(task, 'add_claim').run({
          text: 'Saving works again after a reload.',
          platform: 'web',
          source: 'issue',
          issue: 12,
          testable: true,
        });
        await tool(task, 'add_claim').run({
          text: 'Cleans up the settings code.',
          platform: 'web',
          source: 'body',
          testable: false,
          reason: 'No screen or request shows how clean the code is.',
        });
        await tool(task, 'finish').run({ summary: 'Three claims.' });
      } else if (tool(task, 'classify_claim')) {
        // An unknown claim, and an untestable claim with no reason.
        expect(
          (await tool(task, 'classify_claim').run({ claim: 'claim-9', platform: 'web', testable: true })).isError,
        ).toBe(true);
        const bare = await tool(task, 'classify_claim').run({ claim: 'claim-3', platform: 'web', testable: false });
        expect(bare.isError).toBe(true);
        for (const [, id, text] of task.prompt.matchAll(/^- (claim-\d+): (.+)$/gm))
          await tool(task, 'classify_claim').run({
            claim: id,
            platform: 'web',
            testable: !text!.startsWith('Cleans up'),
            ...(text!.startsWith('Cleans up') ? { reason: 'No screen or request shows how clean the code is.' } : {}),
          });
        await tool(task, 'finish').run({ summary: 'Classified.' });
      } else if (tool(task, 'capture_after')) {
        await tool(task, 'replay_issue_steps').run({ target: 1 });
        await tool(task, 'capture_after').run({ target: 1, note: 'Save works on this build.', reached: true });
        await tool(task, 'finish_retest').run({ summary: 'Captured.' });
      } else {
        const id = /can_[a-f0-9]+/.exec(task.prompt)![0];
        const view = await tool(task, 'view_finding').run({ id });
        expect(view.content.filter((item) => item.type === 'image')).toHaveLength(2);
        const input = {
          id,
          verdict,
          title: 'The save button does nothing on Settings',
          severity: 'major',
          reason: 'The base build saves, and this build does not: settings.txt changed the handler.',
        };
        // A line that the diff does not show would make GitHub refuse the whole review.
        const wrong = await tool(task, 'classify').run({ ...input, file: 'settings.txt', line: 99 });
        expect(wrong.isError).toBe(true);
        await tool(task, 'classify').run({ ...input, ...(line ? { file: 'settings.txt', line } : {}) });
        await tool(task, 'finish').run({ summary: 'Done.' });
      }
      return { stop: 'done', steps: 3, costUsd: 0.5, summary: 'Tested the settings screen.' };
    },
  };
  return { tasks, refusals, createRuntime: () => runtime };
}

// Each test runs real git and one or more whole reviews.
describe('pull request review', { timeout: 30_000 }, () => {
  it('exposes set_viewport to the web pull request explorer', async () => {
    const f = await fixture();
    try {
      const agents = scripted('introduced', 0);
      await reviewPullRequest(f.root, f.config, 7, {
        gh: fakeGh().gh,
        createRuntime: agents.createRuntime,
        createDriver: () => screens(),
      });
      const explorer = agents.tasks.find((task) => task.role === 'explorer')!;
      expect(explorer.tools.map((item) => item.name)).toContain('set_viewport');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('tests the pull request build, repeats the flow on the base, and comments on the line that causes the problem', async () => {
    const f = await fixture();
    try {
      const { gh, posted, sticky } = fakeGh();
      const agents = scripted('introduced', 1, 1);
      const drivers: FakeDriver[] = [];
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: () => {
          drivers.push(screens());
          return drivers.at(-1)!;
        },
      });
      expect(review).toMatchObject({ status: 'finished', head: f.head, base: f.base, baseRef: 'main', costUsd: 1.5 });
      expect(review.findings).toMatchObject([
        {
          verdict: 'introduced',
          title: 'The save button does nothing on Settings',
          file: 'settings.txt',
          line: 1,
          steps: ['Open fake://settings'],
          baseNote: 'Save works on this build.',
        },
      ]);
      expect(review.findings[0]!.head).not.toBe(review.findings[0]!.base);
      expect(drivers).toHaveLength(2);
      expect(drivers.every((driver) => driver.closed)).toBe(true);

      // The pull request build writes nothing to the map of the main branch.
      const [explorer, base, judge] = agents.tasks;
      const names = explorer!.tools.map((item) => item.name);
      expect(names).toEqual(expect.arrayContaining(['open', 'run_routine', 'report_bug', 'finish']));
      for (const name of ['record_screen', 'save_routine', 'save_lesson']) expect(names).not.toContain(name);
      expect(explorer!.prompt).toContain('PULL REQUEST #7: Change settings');
      expect(explorer!.prompt).toContain('+    1 save is broken');
      expect(base!.system).toContain('The app now runs the base build');
      expect(judge!.prompt).toContain('Base build: reached.');

      // A review that comments: it can never block the merge.
      const [sent] = posted();
      expect(posted()).toHaveLength(1);
      expect(sent).toMatchObject({ commit_id: f.head, event: 'COMMENT' });
      expect(sent!.body).toContain(REVIEW_MARKER);
      expect(sticky()).toContain('**1 problem introduced**');
      expect(sticky()).toContain(
        '**1. The save button does nothing on Settings** · major · on `settings.txt:1` (line comment)',
      );
      expect(sticky()).not.toContain('<img');
      expect(sent!.comments).toMatchObject([{ path: 'settings.txt', line: 1, side: 'RIGHT' }]);
      expect(sent!.comments[0]!.body).toContain('**The save button does nothing on Settings**');
      expect(
        sent!.comments[0]!.body.match(/<img src="https:\/\/github\.com\/o\/r\/blob\/bugpatrol-assets\/pr-7\//g),
      ).toHaveLength(2);
      expect(await f.workspace.readReview(7)).toMatchObject({
        posted: { url: 'https://github.com/o/r/pull/7#issuecomment-91' },
        // A reader tells a killed review from a live one by this pid.
        pid: process.pid,
      });

      // A later `bugpatrol judge` must not file this as an issue of the main branch.
      const decisions = await readFile(
        join(paths.session(f.root, review.sessions.explorer!), 'decisions.jsonl'),
        'utf8',
      );
      expect(decisions).toContain(review.findings[0]!.candidateId);
      expect((await git(f.source, 'worktree', 'list')).split('\n')).toHaveLength(1);
      expect(await git(f.source, 'for-each-ref', 'refs/bugpatrol')).toBe('');
      expect(await f.workspace.readAppMap()).toBeUndefined();
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('says in the log and in the review when the app has no guide', async () => {
    const f = await fixture();
    try {
      const { gh, sticky } = fakeGh();
      const logs: string[] = [];
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: scripted('introduced').createRuntime,
        createDriver: screens,
        onLog: (message) => logs.push(message),
      });
      expect(logs).toContain(
        'Config: .bugpatrol/bugpatrol.yml. No app guide at .bugpatrol/instructions.md, so the explorer runs without one.',
      );
      expect(review.files).toEqual({ config: '.bugpatrol/bugpatrol.yml' });
      expect(sticky()).toContain('> **Next run:** Add `.bugpatrol/instructions.md`');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('gives the explorer the app guide, and records which config and guide the review used', async () => {
    const f = await fixture();
    try {
      await mkdir(join(f.root, '.bugpatrol'), { recursive: true });
      await writeFile(join(f.root, '.bugpatrol', 'instructions.md'), 'You start signed in on the Home screen.\n');
      const { gh, sticky } = fakeGh();
      const logs: string[] = [];
      const agents = scripted('introduced');
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: screens,
        onLog: (message) => logs.push(message),
        configFile: 'custom.yml',
      });
      expect(logs).toContain('Config: custom.yml. App guide: .bugpatrol/instructions.md.');
      expect(review.files).toEqual({ config: 'custom.yml', guide: '.bugpatrol/instructions.md' });
      const [explorer, base] = agents.tasks;
      expect(explorer!.system).toContain('You start signed in on the Home screen.');
      expect(base!.system).toContain('You start signed in on the Home screen.');
      expect(sticky()).not.toContain('**Next run:**');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('keeps an introduced problem in the review body when the judge names no line', async () => {
    const f = await fixture();
    try {
      const { gh, posted, sticky } = fakeGh();
      await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: scripted('introduced').createRuntime,
        createDriver: screens,
      });
      expect(posted()).toEqual([]);
      expect(sticky()).toContain('**1. The save button does nothing on Settings** · major');
      expect(sticky().match(/<img /g)).toHaveLength(2);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('leaves a problem of the base build to the normal judge, and replaces the review of an older commit', async () => {
    const f = await fixture();
    try {
      // Review 55 is of an older commit. A person answered its comment 2.
      const { gh, calls, posted, sent, sticky } = fakeGh({
        reviews: '55 0000000000000000000000000000000000000000 PRR_55',
        comments: ['1 55 null', '2 55 null', '3 55 2', '4 77 null'].join('\n'),
      });
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: scripted('pre-existing', 1, 1).createRuntime,
        createDriver: screens,
      });
      // A line is for an introduced problem only.
      expect(review.findings).toMatchObject([{ verdict: 'pre-existing' }]);
      expect(review.findings[0]!.file).toBeUndefined();
      expect(existsSync(join(paths.session(f.root, review.sessions.explorer!), 'decisions.jsonl'))).toBe(false);
      expect(posted()).toEqual([]);
      expect(sticky()).toContain('**No problem introduced**');
      expect(sticky()).toContain('<summary>Other findings (1): 1 already on `main`</summary>');
      const replaced = sent('PUT', '/reviews/');
      expect(replaced.map((call) => call.path)).toEqual(['repos/o/r/pulls/7/reviews/55']);
      expect(replaced[0]!.input!.body).toContain(SUPERSEDED_MARKER);
      // GitHub keeps a submitted review for good, so the replaced one is folded away as outdated.
      const hidden = calls.filter((call) => call.args[1] === 'graphql');
      expect(hidden.map((call) => call.args.join(' '))).toEqual([
        expect.stringMatching(/minimizeComment\(input: \{subjectId: \$id, classifier: OUTDATED\}\).* -f id=PRR_55\b/),
      ]);
      expect(sent('DELETE', '/comments/').map((call) => call.path)).toEqual(['repos/o/r/pulls/comments/1']);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('holds an unclear finding back from the normal judge as unverified, not as dismissed', async () => {
    const f = await fixture();
    try {
      const { gh, sticky } = fakeGh();
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: scripted('unclear').createRuntime,
        createDriver: screens,
      });
      const decisions = (
        await readFile(join(paths.session(f.root, review.sessions.explorer!), 'decisions.jsonl'), 'utf8')
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(decisions).toMatchObject([
        {
          candidateId: review.findings[0]!.candidateId,
          decision: 'unverified',
          reason: 'Review of PR #7: not compared with the base build',
        },
      ]);
      expect(sticky()).toContain('**Comparison incomplete**');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('with a name, replaces only the older reviews of the same name', async () => {
    const f = await fixture({ enabled: true, repo: 'o/r' }, { name: 'dashboard' });
    try {
      const { gh, calls, sent, sticky } = fakeGh({ reviews: '55 0000000000000000000000000000000000000000 PRR_55' });
      await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: scripted('pre-existing', 1, 1).createRuntime,
        createDriver: screens,
      });
      const marker = '<!-- bugpatrol:review:dashboard -->';
      expect(sticky().startsWith(marker)).toBe(true);
      // GitHub applies the filter; it must select this name's reviews only.
      const query = calls.find((call) => call.args.includes('--paginate') && call.args[2]!.endsWith('/reviews'))!;
      expect(query.args[query.args.indexOf('--jq') + 1]).toContain(marker);
      expect(sent('PUT', '/reviews/')[0]!.input!.body).toContain(marker);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('keeps what the explorer tested and did not reach as short lines, and the limit that cut it short', async () => {
    const f = await fixture();
    try {
      const agents = scripted('introduced', 1, 1, {
        finish: {
          tested: ['Save on the settings screen'],
          untested: [{ what: 'Settings on a narrow window', why: 'ran out of steps' }],
        },
        stop: 'max-steps',
      });
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh: fakeGh().gh,
        createRuntime: agents.createRuntime,
        createDriver: screens,
      });
      expect(agents.refusals[0]).toContain('140 characters');
      expect(review.coverage).toEqual({
        tested: ['Save on the settings screen'],
        untested: [{ what: 'Settings on a narrow window', why: 'ran out of steps' }],
      });
      expect(review.cutShort).toEqual({ by: 'max-steps', limit: f.config.agents.explorer.maxSteps });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('keeps one PR comment for each review, and edits it on each push', async () => {
    const f = await fixture({ enabled: true, repo: 'o/r' }, { name: 'web' });
    try {
      const github = fakeGh();
      const run = () =>
        reviewPullRequest(f.root, f.config, 7, {
          gh: github.gh,
          createRuntime: scripted('pre-existing', 1).createRuntime,
          createDriver: screens,
          force: true,
        });
      const first = await run();
      expect(github.sent('POST', '/issues/7/comments')).toHaveLength(1);
      expect(github.sticky().startsWith('<!-- bugpatrol:review:web -->')).toBe(true);
      expect(first.posted?.url).toBe('https://github.com/o/r/pull/7#issuecomment-91');
      // The query finds the comment of this name only.
      const query = github.calls.find((call) => call.args[2]?.endsWith('/issues/7/comments'))!;
      expect(query.args[query.args.indexOf('--jq') + 1]).toContain('<!-- bugpatrol:review:web -->');
      github.state.sticky = '91';
      await run();
      expect(github.sent('POST', '/issues/7/comments')).toHaveLength(1);
      expect(github.sent('PATCH', '/issues/comments/').map((call) => call.path)).toEqual([
        'repos/o/r/issues/comments/91',
      ]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('puts the line comments in a review of their own that links the PR comment, and replaces older reviews', async () => {
    const f = await fixture();
    try {
      const github = fakeGh({ reviews: '55 0000000000000000000000000000000000000000 PRR_55' });
      await reviewPullRequest(f.root, f.config, 7, {
        gh: github.gh,
        createRuntime: scripted('introduced', 1, 1).createRuntime,
        createDriver: screens,
      });
      const [review] = github.posted();
      expect(review!.comments).toHaveLength(1);
      expect(review!.body).toContain('1 problem on the changed lines');
      expect(review!.body).toContain('https://github.com/o/r/pull/7#issuecomment-91');
      expect(github.sent('PUT', '/reviews/').map((call) => call.path)).toEqual(['repos/o/r/pulls/7/reviews/55']);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('posts no review when no problem is on a line, and still replaces the older reviews', async () => {
    const f = await fixture();
    try {
      const github = fakeGh({ reviews: '55 0000000000000000000000000000000000000000 PRR_55' });
      await reviewPullRequest(f.root, f.config, 7, {
        gh: github.gh,
        createRuntime: scripted('pre-existing', 1).createRuntime,
        createDriver: screens,
      });
      expect(github.posted()).toEqual([]);
      expect(github.sticky()).toContain('Other findings (1)');
      expect(github.sent('PUT', '/reviews/').map((call) => call.path)).toEqual(['repos/o/r/pulls/7/reviews/55']);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('posts what an explorer tested before it ran out of time, and fails when it did nothing', async () => {
    const f = await fixture();
    try {
      const timedOut = (steps: number) =>
        reviewPullRequest(f.root, f.config, 7, {
          gh: fakeGh().gh,
          createRuntime: scripted('introduced', 1, 1, {
            finish: { tested: ['The settings screen'], untested: [] },
            stop: 'timeout',
            steps,
          }).createRuntime,
          createDriver: screens,
          force: true,
        });
      const review = await timedOut(40);
      expect(review.status).toBe('finished');
      expect(review.cutShort).toEqual({ by: 'timeout', limit: f.config.agents.explorer.timeoutMs });
      await expect(timedOut(0)).rejects.toThrow('The explorer did not finish (timeout)');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('takes untested lines as plain text too, and refuses one with nothing in it', async () => {
    const f = await fixture();
    try {
      let refused = '';
      const agents = scripted('introduced', 0, undefined, {
        finish: {
          tested: ['The settings screen'],
          untested: ['Settings on a narrow window: ran out of steps', 'Dark mode'],
        },
      });
      const runtime = agents.createRuntime();
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh: fakeGh().gh,
        createRuntime: () => ({
          label: 'scripted',
          async run(task, emit) {
            if (task.role === 'explorer') {
              const empty = await tool(task, 'finish').run({ tested: [], untested: [{ why: 'no what' }, 'Dark mode'] });
              refused = empty.content.map((item) => ('text' in item ? item.text : '')).join('');
            }
            return runtime.run(task, emit);
          },
        }),
        createDriver: screens,
      });
      expect(refused).toContain('what');
      expect(review.coverage!.untested).toEqual([
        { what: 'Settings on a narrow window', why: 'ran out of steps' },
        { what: 'Dark mode', why: '' },
      ]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('does not start the base build when the explorer reports nothing', async () => {
    const f = await fixture();
    try {
      const { gh, sticky } = fakeGh();
      const agents = scripted('introduced', 0);
      let drivers = 0;
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: () => {
          drivers++;
          return screens();
        },
      });
      expect(drivers).toBe(1);
      expect(agents.tasks).toHaveLength(1);
      expect(review).toMatchObject({ status: 'finished', findings: [], tested: 'Tested the settings screen.' });
      expect(review.sessions.base).toBeUndefined();
      expect(sticky()).toContain('#### Tested\n\n- The settings screen');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('does not judge a report the explorer made after the app server stopped, and holds it back as unclear', async () => {
    const f = await fixture();
    try {
      const config = parseConfig({
        version: 1,
        app: {
          source: 'source',
          connect: { url: 'fake://home' },
          setup: [{ run: 'echo $$ > server.pid; echo UP; exec sleep 30', background: true, readyWhen: 'UP' }],
        },
        agents: { github: { enabled: true, repo: 'o/r' } },
      });
      const { gh, sticky } = fakeGh();
      const agents = scripted('introduced', 1, 1);
      const scriptedRuntime = agents.createRuntime();
      // The server dies partway through the explorer session, before it reports.
      const runtime: Runtime = {
        label: 'scripted',
        async run(task, emit) {
          if (tool(task, 'report_bug')) {
            const pid = Number(await readFile(join(f.root, 'server.pid'), 'utf8'));
            process.kill(pid, 'SIGKILL');
            await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
          }
          return scriptedRuntime.run(task, emit);
        },
      };
      let drivers = 0;
      const review = await reviewPullRequest(f.root, config, 7, {
        gh,
        createRuntime: () => runtime,
        createDriver: () => {
          drivers++;
          return screens();
        },
      });
      expect(review.findings).toMatchObject([
        {
          verdict: 'unclear',
          title: 'Save does nothing 0',
          reason:
            "The app's server had stopped when the explorer saw this, so it says nothing about the pull request: " +
            'the background setup command `echo $$ > server.pid; echo UP; exec sleep 30` exited (signal SIGKILL).',
        },
      ]);
      // Neither the base build nor the judge ran.
      expect(drivers).toBe(1);
      expect(agents.tasks.map((task) => task.role)).toEqual(['explorer']);
      expect(sticky()).toContain('**Comparison incomplete**');
      expect(sticky()).not.toContain('introduced**');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('judges a report whose evidence the explorer captured before the app server stopped', async () => {
    const f = await fixture();
    try {
      const config = parseConfig({
        version: 1,
        app: {
          source: 'source',
          connect: { url: 'fake://home' },
          setup: [{ run: 'echo $$ > server.pid; echo UP; exec sleep 30', background: true, readyWhen: 'UP' }],
        },
        agents: { github: { enabled: true, repo: 'o/r' } },
      });
      const { gh } = fakeGh();
      const agents = scripted('introduced', 1, 1);
      const scriptedRuntime = agents.createRuntime();
      // The explorer sees the bug, the server dies while it writes the report, and the evidence stays valid.
      const runtime: Runtime = {
        label: 'scripted',
        async run(task, emit) {
          if (!tool(task, 'report_bug')) return scriptedRuntime.run(task, emit);
          agents.tasks.push(task);
          await tool(task, 'open').run({ url: 'fake://settings' });
          const pid = Number(await readFile(join(f.root, 'server.pid'), 'utf8'));
          process.kill(pid, 'SIGKILL');
          await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
          await tool(task, 'report_bug').run({
            screen_id: 'unrecorded',
            title: 'Save does nothing',
            what_is_wrong: 'The save button does not save.',
            expected: 'The settings are saved.',
            severity: 'major',
          });
          await tool(task, 'finish').run({ tested: ['The settings screen'], untested: [] });
          return { stop: 'done', steps: 3, costUsd: 0.5, finished: true };
        },
      };
      const review = await reviewPullRequest(f.root, config, 7, {
        gh,
        createRuntime: () => runtime,
        createDriver: screens,
      });
      expect(review.findings).toMatchObject([{ verdict: 'introduced' }]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('discards base screenshots taken after the base server stopped, even when the capture run then throws', async () => {
    const f = await fixture({ enabled: false });
    try {
      const config = parseConfig({
        version: 1,
        app: {
          source: 'source',
          connect: { url: 'fake://home' },
          setup: [{ run: 'echo $$ > server.pid; echo UP; exec sleep 30', background: true, readyWhen: 'UP' }],
        },
        agents: { github: { enabled: false, repo: 'o/r' } },
      });
      const logs: string[] = [];
      let judgeImages = -1;
      const runtime: Runtime = {
        label: 'scripted',
        async run(task) {
          if (tool(task, 'report_bug')) {
            await tool(task, 'open').run({ url: 'fake://home' });
            await tool(task, 'report_bug').run({
              screen_id: 'unrecorded',
              title: 'Save does nothing',
              what_is_wrong: 'The save button does not save.',
              expected: 'The settings are saved.',
              severity: 'major',
            });
            await tool(task, 'finish').run({ tested: ['The settings screen'], untested: [] });
          } else if (tool(task, 'capture_after')) {
            process.kill(Number(await readFile(join(f.root, 'server.pid'), 'utf8')), 'SIGKILL');
            // Wait until the build itself has seen the exit, not only until the process is gone.
            await vi.waitFor(() =>
              expect(logs.some((line) => line.startsWith("The app's server stopped:"))).toBe(true),
            );
            await tool(task, 'capture_after').run({ target: 1, reached: true, note: 'The page is blank.' });
            throw new Error('The capture runtime failed after capturing a target');
          } else {
            const id = /can_[a-f0-9]+/.exec(task.prompt)![0];
            const view = await tool(task, 'view_finding').run({ id });
            judgeImages = view.content.filter((part) => part.type === 'image').length;
            await tool(task, 'classify').run({
              id,
              verdict: 'unclear',
              title: 'Save does nothing',
              severity: 'major',
              reason: 'Cannot compare the builds.',
            });
          }
          return { stop: 'done', steps: 3, costUsd: 0 };
        },
      };
      const review = await reviewPullRequest(f.root, config, 7, {
        gh: fakeGh().gh,
        createDriver: () => new FakeDriver({ home: { elements: [] } }),
        createRuntime: () => runtime,
        onLog: (line) => logs.push(line),
        dryRun: true,
      });
      // Only the head screenshot is evidence; the base capture was taken after its server stopped.
      expect(judgeImages).toBe(1);
      expect(review.findings[0]!.base).toBeUndefined();
      expect(review.baseError).toContain("The base build's server stopped");
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('on the same commit, edits its PR comment and tests nothing', async () => {
    const f = await fixture();
    try {
      const github = fakeGh();
      const agents = scripted('introduced', 1, 1);
      const run = () =>
        reviewPullRequest(f.root, f.config, 7, {
          gh: github.gh,
          createRuntime: agents.createRuntime,
          createDriver: screens,
        });
      await run();
      github.state.reviews = `90 ${f.head} PRR_90`;
      github.state.sticky = '91';
      await run();
      expect(agents.tasks).toHaveLength(3);
      // A second review of the same commit would notify the author again for nothing.
      expect(github.posted()).toHaveLength(1);
      expect(github.sent('PATCH', '/issues/comments/').map((call) => call.path)).toEqual([
        'repos/o/r/issues/comments/91',
      ]);
      expect(github.sent('PUT', '/reviews/')).toEqual([]);
      expect(github.sent('DELETE', '/comments/')).toEqual([]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('writes a dry run to a file, publishes it again on the same commit, and tests again with force', async () => {
    const f = await fixture({ enabled: false });
    try {
      const { gh, calls, posted } = fakeGh();
      const agents = scripted('introduced', 1, 1);
      const run = (opts: { force?: boolean } = {}) =>
        reviewPullRequest(f.root, f.config, 7, {
          gh,
          createRuntime: agents.createRuntime,
          createDriver: screens,
          dryRun: true,
          ...opts,
        });
      await run();
      expect(agents.tasks).toHaveLength(3);
      // A dry run reads the pull request, and writes to a local file only.
      expect(posted()).toEqual([]);
      expect(calls.some((call) => call.args.includes('PUT'))).toBe(false);
      const file = await readFile(join(f.root, '.bugpatrol', 'runs', 'reviews', 'pr-7.md'), 'utf8');
      expect(file).toContain('On `settings.txt` line 1:\n\n**The save button does nothing on Settings**');
      await run();
      expect(agents.tasks).toHaveLength(3);
      await run({ force: true });
      expect(agents.tasks).toHaveLength(6);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('saves complete redacted setup failure output after removing the review worktree', async () => {
    const f = await fixture();
    vi.stubEnv('SYNTHETIC_INHERITED_SECRET', 'synthetic-credential-inherited');
    vi.stubEnv('SYNTHETIC_DECLARED_SECRET', 'split-test-value');
    vi.stubEnv('SHLVL', '1');
    vi.stubEnv('FLAG', '1');
    vi.stubEnv('COREPACK_ENABLE_AUTO_PIN', '0');
    vi.stubEnv('XDG_SESSION_ID', '2');
    try {
      const config = parseConfig({
        version: 1,
        app: {
          source: 'source',
          connect: { url: 'fake://home' },
          secrets: ['SYNTHETIC_DECLARED_SECRET'],
          setup: [
            {
              run: "printf 'credential=synthetic-credential\\nOriginal setup failure\\n' >&2; printf '%s' 'split-test'; sleep 0.05; printf 'stderr\\n' >&2; sleep 0.05; printf '%s\\n' '-value'; printenv SYNTHETIC_INHERITED_SECRET; seq 30; printf 'last setup line\\n'; exit 1",
              capture: { CREDENTIAL: 'credential=([^\\n]+)' },
            },
          ],
        },
      });
      await expect(reviewPullRequest(f.root, config, 7, { gh: fakeGh().gh, dryRun: true })).rejects.toThrow(
        /Full failed setup command output: (.+\.log)/,
      );
      const record = await f.workspace.readReview(7);
      expect(record?.error).toContain('failed: Error: exit 1');
      const file = /Full failed setup command output: (.+\.log)/.exec(record?.error ?? '')?.[1];
      expect(file).toBeDefined();
      expect(file!.startsWith(paths.reviewDir(f.root, 7))).toBe(true);
      const output = await readFile(file!, 'utf8');
      expect(output).toContain('Original setup failure');
      expect(output).toMatch(/^1\n2\n3$/m);
      expect(output).not.toContain('{{SHLVL}}');
      expect(output).toContain('last setup line');
      expect(output).toContain('{{CREDENTIAL}}');
      expect(output).not.toContain('synthetic-credential');
      expect(output).toContain('{{SYNTHETIC_DECLARED_SECRET}}');
      expect(output).toContain('{{SYNTHETIC_INHERITED_SECRET}}');
      expect(output).not.toContain('synthetic-credential-inherited');
      expect(output).not.toContain('split-test');
      expect(record?.error).not.toContain('synthetic-credential');
      expect((await git(f.source, 'worktree', 'list')).split('\n')).toHaveLength(1);
      await expect(reviewPullRequest(f.root, config, 7, { gh: fakeGh().gh, dryRun: true })).rejects.toThrow(
        `Full failed setup command output: ${file}`,
      );
    } finally {
      vi.unstubAllEnvs();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it.each([
    { origin: 'https://github.com/o/r.git', repo: undefined, host: 'github.com' },
    { origin: 'git@git.example.com:o/r.git', repo: undefined, host: 'git.example.com' },
    { origin: undefined, repo: 'git.example.com/o/r', host: 'git.example.com' },
    { origin: 'git@github-work:o/r.git', repo: 'github.com/o/r', host: 'github.com' },
    { origin: 'git@github-work:o/r.git', repo: 'o/r', host: 'github.com' },
    { origin: 'git@github-work:o/r.git', repo: 'github-work/o/r', host: 'github.com' },
    { origin: 'ssh://%67it@github-work:2222/o/r.git', repo: 'github.com/o/r', host: 'github.com' },
  ])('reviews with REST using $origin or the configured repo $repo', async ({ origin, repo, host }) => {
    const f = await fixture({ enabled: false, ...(repo && { repo }) });
    vi.stubEnv('GH_HOST', 'other.example.com');
    try {
      if (origin?.includes('@github-work')) {
        const shim = join(f.root, 'ssh');
        const sshArgs = origin.startsWith('ssh://') ? '-G -l git -p 2222 -- github-work' : '-G -l git -- github-work';
        await writeFile(shim, `#!/bin/sh\n[ "$*" = "${sshArgs}" ] && echo hostname github.com\n`, {
          mode: 0o700,
        });
        vi.stubEnv('PATH', `${f.root}:${process.env.PATH}`);
      }
      if (origin) {
        await git(f.source, 'config', `url.${join(f.root, 'origin.git')}.insteadOf`, origin);
        await git(f.source, 'remote', 'set-url', 'origin', origin);
      }
      const pr = {
        title: 'Change settings',
        body: null,
        html_url: `https://${host}/o/r/pull/7`,
        base: { ref: 'main', repo: { id: 1, full_name: 'o/r' } },
        head: { sha: f.head, repo: { id: 1 } as { id: number } | null },
      };
      const gh: Gh = async (args) => {
        if (args[0] === '--version') return '';
        if (args[0] !== 'api') throw new Error('GraphQL: API rate limit already exceeded');
        expect(args).toEqual(['api', 'repos/o/r/pulls/7', '--hostname', host]);
        return JSON.stringify(pr);
      };
      const agents = scripted('introduced', 0);
      const run = () =>
        reviewPullRequest(f.root, f.config, 7, {
          gh,
          createRuntime: agents.createRuntime,
          createDriver: screens,
          dryRun: true,
        });
      expect(await run()).toMatchObject({ status: 'finished', head: f.head, pr: { url: pr.html_url } });
      pr.head.sha = f.base;
      await expect(run()).rejects.toThrow('changed before its head finished fetching');
      pr.head.repo = null;
      await expect(run()).rejects.toThrow('comes from a fork');
      pr.head.repo = { id: 2 };
      await expect(run()).rejects.toThrow('comes from a fork');
    } finally {
      vi.unstubAllEnvs();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('reviews with claims and posts via REST when GraphQL is rate limited', async () => {
    const f = await fixture({ enabled: true, repo: 'o/r' }, { claims: true });
    try {
      await git(f.source, 'checkout', '-q', 'feature');
      await writeFile(join(f.source, 'settings.txt'), 'save works again\n');
      await git(f.source, 'commit', '-q', '-am', 'fix settings\n\nResolves #25');
      const head = await git(f.source, 'rev-parse', 'HEAD');
      await git(f.source, 'push', '-q', '-f', 'origin', 'feature:refs/pull/7/head');
      await git(f.source, 'checkout', '-q', 'main');

      const calls: { args: string[]; input?: string }[] = [];
      const logs: string[] = [];
      const prBody = [
        'Fixes #12, closes o/api#19, and resolves https://github.com/o/r/issues/31.',
        'Also fixes #404 and closes #88.',
        '```md',
        'Closes #99',
        '```',
      ].join('\n');
      const issuesByPath: Record<string, Record<string, unknown>> = {
        'repos/o/r/issues/12': { number: 12, title: 'Settings do not save', body: 'Saving fails.' },
        'repos/o/api/issues/19': { number: 19, title: 'API drops fields', body: 'PATCH ignores theme.' },
        'repos/o/r/issues/25': { number: 25, title: 'Reload resets value', body: 'Reload loses edits.' },
        'repos/o/r/issues/31': { number: 31, title: 'Full URL closing link', body: 'URL link body.' },
        'repos/o/r/issues/88': { number: 88, title: 'Unrelated PR', body: 'A pull request.', pull_request: {} },
      };
      const gh: Gh = async (args, opts) => {
        calls.push({ args, input: opts?.input });
        if (args[0] === '--version') return '';
        if (args[0] !== 'api' || args[1] === 'graphql')
          throw Object.assign(new Error('exit 1'), { stderr: 'GraphQL: API rate limit already exceeded' });
        if (args[1] === 'repos/o/r/pulls/7')
          return JSON.stringify({
            title: 'Change settings',
            body: prBody,
            html_url: 'https://github.com/o/r/pull/7',
            base: { ref: 'main', repo: { id: 1, full_name: 'o/r' } },
            head: { sha: head, repo: { id: 1 } },
          });
        if (args[1] === 'repos/o/r/issues/404')
          throw Object.assign(new Error('HTTP 404'), { stderr: 'gh: Not Found (HTTP 404)' });
        if (args[1] && issuesByPath[args[1]]) return JSON.stringify(issuesByPath[args[1]]);
        if (args.includes('--paginate')) return args[2]!.endsWith('/reviews') ? '55 oldhead PRR_55' : '';
        if (args.some((arg) => /\/issues\/(7\/)?comments/.test(arg)))
          return JSON.stringify({ html_url: 'https://github.com/o/r/pull/7#issuecomment-91' });
        if (args.includes('PUT') || args.includes('DELETE')) return '{}';
        throw new Error(`Unexpected gh ${args.join(' ')}`);
      };

      const agents = scripted('introduced', 0);
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: screens,
        claims: true,
        force: true,
        onLog: (line) => logs.push(line),
      });

      expect(review.status).toBe('finished');
      expect(review.head).toBe(head);
      expect(review.posted?.url).toBe('https://github.com/o/r/pull/7#issuecomment-91');
      expect(calls.some((call) => call.args[0] === 'repo')).toBe(false);
      expect(calls.some((call) => call.args[0] === 'issue')).toBe(false);
      expect(calls.some((call) => call.args[1] === 'repos/o/r/issues/99')).toBe(false);
      expect(logs.some((line) => line.includes('GraphQL: API rate limit already exceeded'))).toBe(true);
      expect(logs.some((line) => line.includes('Could not read referenced issue o/r#404'))).toBe(true);
      expect(logs.some((line) => line.includes('Could not replace the older review(s) of PR #7'))).toBe(true);
      const claimsPrompt = agents.tasks[0]!.prompt;
      expect(claimsPrompt).toContain('ISSUE #12: Settings do not save');
      expect(claimsPrompt).toContain('ISSUE o/api#19: API drops fields');
      expect(claimsPrompt).toContain('ISSUE #31: Full URL closing link');
      expect(claimsPrompt).toContain('ISSUE #25: Reload resets value');
      expect(claimsPrompt).not.toContain('ISSUE #88');
      expect(claimsPrompt).not.toContain('ISSUE #99');
      expect(claimsPrompt).not.toContain('ISSUE #404');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it.each([
    { targetHost: 'ghe.example', ambientHost: 'github.com', claims: false },
    { targetHost: 'github.com', ambientHost: 'other.example', claims: false },
    { targetHost: 'github.com', ambientHost: 'other.example', claims: true },
  ])(
    'keeps the verified host $targetHost across closing links and publishing with GH_HOST=$ambientHost and claims=$claims',
    async ({ targetHost, ambientHost, claims }) => {
      const f = await fixture({ enabled: true, repo: `${targetHost}/o/r` }, { claims });
      vi.stubEnv('GH_HOST', ambientHost);
      try {
        const requests: { method: string; host: string }[] = [];
        const gh: Gh = async (args) => {
          if (args[0] === 'pr') {
            const repoArg = args[args.indexOf('--repo') + 1]!;
            const host = repoArg.split('/').length === 3 ? repoArg.split('/')[0]! : process.env.GH_HOST!;
            requests.push({ method: 'GRAPHQL', host });
            return JSON.stringify({ closingIssuesReferences: [] });
          }
          if (args[0] !== 'api') throw new Error(`Unexpected gh ${args.join(' ')}`);
          const hostIndex = args.indexOf('--hostname');
          const host = hostIndex < 0 ? process.env.GH_HOST! : args[hostIndex + 1]!;
          const methodIndex = args.indexOf('-X');
          const method = methodIndex < 0 ? 'GET' : args[methodIndex + 1]!;
          requests.push({ method, host });
          if (args[1] === 'repos/o/r/pulls/7')
            return JSON.stringify({
              title: 'Change settings',
              body: null,
              html_url: `https://${targetHost}/o/r/pull/7`,
              base: { ref: 'main', repo: { id: 1, full_name: 'o/r' } },
              head: { sha: f.head, repo: { id: 1 } },
            });
          if (args.includes('--paginate')) return '';
          if (args.some((arg) => /\/issues\/(7\/)?comments/.test(arg)))
            return JSON.stringify({ html_url: `https://${targetHost}/o/r/pull/7#issuecomment-91` });
          throw new Error(`Unexpected gh ${args.join(' ')}`);
        };
        const agents = scripted('introduced', 0);
        const review = await reviewPullRequest(f.root, f.config, 7, {
          gh,
          createRuntime: agents.createRuntime,
          createDriver: screens,
        });
        expect(review.status).toBe('finished');
        expect(requests[0]).toEqual({ method: 'GET', host: targetHost });
        expect(requests.filter((request) => request.method === (claims ? 'GRAPHQL' : 'POST')).length).toBeGreaterThan(
          0,
        );
        expect(requests.every((request) => request.host === targetHost)).toBe(true);
      } finally {
        vi.unstubAllEnvs();
        await rm(f.root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { name: 'tilde fence', example: '~~~md\nCloses #99\n~~~', after: true },
    { name: 'long fence containing triple backticks', example: '````md\n```md\nCloses #99\n```\n````', after: true },
    { name: 'unclosed fence extending to EOF', example: '```md\nCloses #99', after: false },
    { name: 'blockquote fence', example: '> ```md\n> Closes #99\n> ```', after: true },
    { name: 'unclosed blockquote fence before real closing ref', example: '> ```md\n> Closes #99', after: true },
    {
      name: 'nested blockquote and list fence',
      example: '> - Example:\n>\n>     ````md\n>     Closes #99\n>     ````',
      after: true,
    },
    { name: 'bullet list item fence', example: '- Example:\n\n    ```md\n    Closes #99\n    ```', after: true },
    {
      name: 'unclosed list item fence before real closing ref',
      example: '- Example:\n\n    ```md\n    Closes #99',
      after: true,
    },
    { name: 'same-line list item fence', example: '- ```md\n  Closes #99\n  ```', after: true },
    {
      name: 'ordered list item tilde fence',
      example: '1. Example:\n\n     ~~~md\n     Closes #99\n     ~~~',
      after: true,
    },
  ])('ignores closing references in a $name during GraphQL failure', async ({ example, after }) => {
    const f = await fixture({ enabled: false, repo: 'o/r' }, { claims: true });
    try {
      await git(f.source, 'checkout', '-q', 'feature');
      await writeFile(join(f.source, 'settings.txt'), 'save documented\n');
      await git(f.source, 'commit', '-q', '-am', `document examples\n\n${example}`);
      const head = await git(f.source, 'rev-parse', 'HEAD');
      await git(f.source, 'push', '-q', '-f', 'origin', 'feature:refs/pull/7/head');
      await git(f.source, 'checkout', '-q', 'main');

      const issueReads: number[] = [];
      const gh: Gh = async (args) => {
        if (args[0] === 'pr') throw new Error('GraphQL: API rate limit already exceeded');
        if (args[0] === 'api' && args[1] === 'repos/o/r/pulls/7')
          return JSON.stringify({
            title: 'Update documentation',
            body: after ? `${example}\n\nFixes #12` : `Fixes #12\n\n${example}`,
            html_url: 'https://github.com/o/r/pull/7',
            base: { ref: 'main', repo: { id: 1, full_name: 'o/r' } },
            head: { sha: head, repo: { id: 1 } },
          });
        const issue = /^repos\/o\/r\/issues\/(\d+)$/.exec(args[1] ?? '');
        if (args[0] === 'api' && issue) {
          const num = Number(issue[1]);
          issueReads.push(num);
          return JSON.stringify({ number: num, title: `Issue ${num}`, body: 'Issue details.' });
        }
        throw new Error(`Unexpected gh ${args.join(' ')}`);
      };
      const agents = scripted('introduced', 0);
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        dryRun: true,
        createRuntime: agents.createRuntime,
        createDriver: screens,
      });
      expect(review.status).toBe('finished');
      const claimsPrompt = agents.tasks[0]!.prompt;
      expect(claimsPrompt).toContain('ISSUE #12: Issue 12');
      expect(issueReads).toEqual([12]);
      expect(claimsPrompt).not.toContain('ISSUE #99: Issue 99');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it.each(['https://ghe.example/o/r.git', 'git@ghe.example:o/r.git'])(
    'rejects REST review metadata for unrelated origin %s',
    async (origin) => {
      const f = await fixture({ enabled: false, repo: 'github.com/o/r' });
      try {
        await git(f.source, 'remote', 'set-url', 'origin', origin);
        await git(f.source, 'remote', 'set-url', '--add', 'origin', 'https://github.com/o/r.git');
        await expect(reviewPullRequest(f.root, f.config, 7, { gh: fakeGh().gh, dryRun: true })).rejects.toThrow(
          'GitHub host github.com differs from origin ghe.example',
        );
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    },
  );

  it('reports wrong-repo REST metadata without double-wrapping ConfigError', async () => {
    const f = await fixture({ enabled: true, repo: 'github.com/o/r' });
    try {
      const gh: Gh = async (args) => {
        if (args[0] === 'api' && args[1] === 'repos/o/r/pulls/7')
          return JSON.stringify({
            title: 'Change settings',
            body: 'Fixes #12',
            html_url: 'https://github.com/other/r2/pull/7',
            base: { ref: 'main', repo: { id: 1, full_name: 'other/r2' } },
            head: { sha: 'deadbeef', repo: { id: 1 } },
          });
        throw new Error(`Unexpected gh ${args.join(' ')}`);
      };
      await expect(reviewPullRequest(f.root, f.config, 7, { gh })).rejects.toThrow(
        /^GitHub returned github\.com\/other\/r2 instead of github\.com\/o\/r\.$/,
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('stops a second review of a pull request while one runs, and tears the first one down', async () => {
    const f = await fixture({ enabled: false });
    try {
      const started = join(f.root, 'setup.log');
      const stopped = join(f.root, 'teardown.log');
      const go = join(f.root, 'go');
      // The head build of the first review waits until the second review has been answered.
      const config = parseConfig({
        version: 1,
        app: {
          source: 'source',
          connect: { url: 'fake://home' },
          setup: [
            {
              run: `echo "$BUGPATROL_SOURCE" >> ${started}; until [ -e ${go} ]; do sleep 0.05; done`,
              timeoutMs: 20_000,
            },
          ],
          teardown: [{ run: `echo "$BUGPATROL_SOURCE" >> ${stopped}` }],
        },
        agents: { github: { enabled: false } },
      });
      const run = () =>
        reviewPullRequest(f.root, config, 7, {
          gh: fakeGh().gh,
          createRuntime: scripted('introduced', 1, 1).createRuntime,
          createDriver: screens,
          dryRun: true,
          force: true,
        });
      const first = run();
      while (!existsSync(started)) await new Promise((done) => setTimeout(done, 20));
      await expect(run()).rejects.toThrow(`A review of PR #7 runs (pid ${process.pid})`);
      await writeFile(go, '');
      await first;
      const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').sort();
      // A head and a base build, each torn down, and nothing of the review left.
      expect(new Set(lines(started)).size).toBe(2);
      expect(lines(stopped)).toEqual(lines(started));
      expect((await git(f.source, 'worktree', 'list')).split('\n')).toHaveLength(1);
      expect(await git(f.source, 'for-each-ref', 'refs/bugpatrol')).toBe('');
      // The lock goes with the review, so the next one runs.
      await writeFile(started, '');
      await expect(run()).resolves.toMatchObject({ pr: { number: 7 } });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('serializes stale-lock takeover and fails closed on a maintenance marker', async () => {
    const f = await fixture({ enabled: false });
    try {
      const lock = `${paths.reviewDir(f.root, 7, f.config.profile)}.lock`;
      await mkdir(join(lock, '..'), { recursive: true });
      await writeFile(lock, '2147483647');
      const started = join(f.root, 'stale-started');
      const go = join(f.root, 'stale-go');
      const config = parseConfig({
        version: 1,
        app: {
          source: 'source',
          connect: { url: 'fake://home' },
          setup: [{ run: `echo started >> ${started}; until [ -e ${go} ]; do sleep 0.05; done`, timeoutMs: 20_000 }],
        },
        agents: { github: { enabled: false } },
      });
      const run = () =>
        reviewPullRequest(f.root, config, 7, {
          gh: fakeGh().gh,
          createRuntime: scripted('introduced', 0).createRuntime,
          createDriver: screens,
          dryRun: true,
          force: true,
        });
      const first = run();
      while (!existsSync(started)) await new Promise((done) => setTimeout(done, 20));
      await expect(run()).rejects.toThrow(`A review of PR #7 runs (pid ${process.pid})`);
      await writeFile(go, '');
      await first;

      await mkdir(`${lock}.reclaim`);
      await expect(run()).rejects.toThrow(`Review lock maintenance is in progress at ${lock}.reclaim`);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('takes the claims of the author-written claims section as written', async () => {
    const f = await fixture({ enabled: false }, { claims: true });
    try {
      const body = [
        'Changes how the settings screen saves.',
        '',
        '## Claims',
        '',
        '- The save button saves the settings.',
        '* A saved setting shows after a reload.',
        '- Cleans up the settings code.',
        '',
        '## Notes',
        '',
        '- Not a claim.',
      ].join('\n');
      const { gh } = fakeGh({ body });
      const agents = scripted('introduced', 0);
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: screens,
        dryRun: true,
      });
      // The author wrote the claims, so the judge only tells which ones a test can show, and on what platform.
      const [judge, explorer] = agents.tasks;
      expect(judge!.role).toBe('judge');
      expect(judge!.prompt).toContain('- claim-3: Cleans up the settings code.');
      expect(judge!.tools.map((item) => item.name)).not.toContain('add_claim');
      // An untestable claim is never explored.
      expect(explorer!.role).toBe('explorer');
      expect(explorer!.prompt.slice(explorer!.prompt.indexOf('CLAIMS TO TEST'))).not.toContain('claim-3');
      expect(agents.tasks).toHaveLength(2);
      expect(review.claims).toEqual([
        {
          claim: {
            id: 'claim-1',
            text: 'The save button saves the settings.',
            platform: 'web',
            source: { kind: 'section' },
            testable: true,
          },
          verdict: 'untested',
          reason: 'The explorer did not reach this claim.',
        },
        {
          claim: {
            id: 'claim-2',
            text: 'A saved setting shows after a reload.',
            platform: 'web',
            source: { kind: 'section' },
            testable: true,
          },
          verdict: 'untested',
          reason: 'The explorer did not reach this claim.',
        },
        {
          claim: {
            id: 'claim-3',
            text: 'Cleans up the settings code.',
            platform: 'web',
            source: { kind: 'section' },
            testable: false,
            untestable: 'No screen or request shows how clean the code is.',
          },
          verdict: 'untested',
          reason: 'No screen or request shows how clean the code is.',
        },
      ]);
      expect((await f.workspace.readReview(7))!.claims).toEqual(review.claims);
      const file = await readFile(join(f.root, '.bugpatrol', 'runs', 'reviews', 'pr-7.md'), 'utf8');
      expect(file).toContain('The save button saves the settings.');
      expect(file).not.toContain('Not a claim.');
      // The count of problems leads, then the claims.
      expect(file.indexOf('**No problem introduced**')).toBeLessThan(
        file.indexOf('A saved setting shows after a reload.'),
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('lets the judge write the claims from the pull request, and lists an untestable claim with its reason', async () => {
    const f = await fixture();
    try {
      const { gh, posted, sticky } = fakeGh({
        body: 'Changes how the settings screen saves, and cleans up the settings code.',
        issues: [
          { number: 12, title: 'Settings do not save', body: 'Saving does nothing after a reload.' },
          // The same number in another repository is another issue.
          { number: 12, title: 'The save endpoint drops fields', body: 'The API ignores the theme.', repo: 'o/api' },
        ],
      });
      const agents = scripted('introduced', 1);
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: screens,
        claims: true,
      });
      const [claims, explorer] = agents.tasks;
      // The judge reads the title, the body, the commits, the closed issues and the diff.
      expect(claims!.role).toBe('judge');
      expect(claims!.prompt).toContain('PULL REQUEST #7: Change settings');
      expect(claims!.prompt).toContain('cleans up the settings code');
      expect(claims!.prompt).toContain(`commit ${f.head}`);
      expect(claims!.prompt).toContain('change settings');
      expect(claims!.prompt).toContain('ISSUE #12: Settings do not save');
      expect(claims!.prompt).toContain('Saving does nothing after a reload.');
      // An issue of another repository is read from that repository, and named with it.
      expect(claims!.prompt).toContain('ISSUE o/api#12: The save endpoint drops fields\nThe API ignores the theme.');
      expect(claims!.prompt).toContain('+    1 save is broken');
      expect(review.sessions.claims).toBeDefined();
      expect(review.claims).toMatchObject([
        {
          claim: {
            id: 'claim-1',
            text: 'The save button saves the settings.',
            source: { kind: 'commit', commit: f.head },
            testable: true,
          },
          verdict: 'untested',
        },
        { claim: { id: 'claim-2', source: { kind: 'issue', number: 12 }, testable: true }, verdict: 'untested' },
        {
          claim: {
            id: 'claim-3',
            text: 'Cleans up the settings code.',
            source: { kind: 'body' },
            testable: false,
            untestable: 'No screen or request shows how clean the code is.',
          },
          verdict: 'untested',
          reason: 'No screen or request shows how clean the code is.',
        },
      ]);
      // A claim that names issue 12 with no repo is this repository's issue 12.
      expect(review.claims![1]!.claim.source).toEqual({ kind: 'issue', number: 12 });
      // An untestable claim is never explored.
      expect(explorer!.prompt).not.toContain('Cleans up the settings code.');
      expect(review.findings).toHaveLength(1);

      // One PR comment: the problems first, then the claims. No problem is on a line, so no review.
      expect(posted()).toEqual([]);
      const body = sticky();
      expect(body.startsWith(REVIEW_MARKER)).toBe(true);
      expect(body).toContain('#### Claims (3): 3 untested');
      expect(body).toContain(
        '| Cleans up the settings code. | Untested: No screen or request shows how clean the code is. | |',
      );
      expect(body.indexOf('**1 problem introduced**')).toBeLessThan(
        body.indexOf('The save button saves the settings.'),
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('with the claim check off, reads no claim and asks GitHub for nothing more', async () => {
    const f = await fixture();
    try {
      const { gh, calls, sticky } = fakeGh({ body: '## Claims\n\n- The save button saves the settings.' });
      const agents = scripted('introduced', 1);
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: screens,
      });
      expect(review.claims).toBeUndefined();
      expect(review.sessions.claims).toBeUndefined();
      expect(agents.tasks.map((task) => task.role)).toEqual(['explorer', 'explorer', 'judge']);
      expect(calls.some((call) => call.args[0] === 'issue')).toBe(false);
      expect(calls.some((call) => call.args[0] === 'pr')).toBe(false);
      expect(calls.some((call) => call.args[0] === 'repo')).toBe(false);
      expect(calls.some((call) => /^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(call.args[1] ?? ''))).toBe(false);
      expect(sticky()).not.toContain('What this pull request says it does');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('on the same commit, tests again when the last review had no claim check', async () => {
    const f = await fixture({ enabled: false });
    try {
      const { gh } = fakeGh({ body: '## Claims\n\n- The save button saves the settings.' });
      const agents = scripted('introduced', 0);
      const run = (claims?: boolean) =>
        reviewPullRequest(f.root, f.config, 7, {
          gh,
          createRuntime: agents.createRuntime,
          createDriver: screens,
          dryRun: true,
          claims,
        });
      expect((await run()).claims).toBeUndefined();
      expect((await run(true)).claims).toMatchObject([{ claim: { text: 'The save button saves the settings.' } }]);
      expect(agents.tasks).toHaveLength(3);
      await run(true);
      expect(agents.tasks).toHaveLength(3);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('refuses a fork, GitHub turned off, and a running patrol before it runs any code', async () => {
    const f = await fixture();
    try {
      const agents = scripted('introduced');
      const run = (config = f.config, fork = true) =>
        reviewPullRequest(f.root, config, 7, {
          gh: fakeGh({ fork }).gh,
          createRuntime: agents.createRuntime,
          createDriver: screens,
        });
      await expect(run()).rejects.toThrow(/comes from a fork/);
      expect(await git(f.source, 'for-each-ref', 'refs/bugpatrol')).toBe('');
      const off = parseConfig({ version: 1, app: { source: 'source', connect: { url: 'fake://home' } } });
      await expect(run(off)).rejects.toThrow(/GitHub is off/);
      await mkdir(join(f.root, '.bugpatrol', 'runs'), { recursive: true });
      await f.workspace.setPatrol({ state: 'running' });
      const agentsFile = paths.agents(f.root);
      const file = JSON.parse(await readFile(agentsFile, 'utf8')) as { patrol: { pid: number } };
      // The parent process is alive and is not this one.
      file.patrol.pid = process.ppid;
      await writeFile(agentsFile, JSON.stringify(file));
      await expect(run(f.config, false)).rejects.toThrow(/A patrol runs/);
      expect(agents.tasks).toHaveLength(0);
      expect(existsSync(paths.worktrees(f.root))).toBe(false);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

/**
 * A dark mode switch. On the pull request build it makes the page dark; on
 * the base build it does nothing. `extra` adds elements to the home screen.
 */
function darkApp(build: 'head' | 'base', extra: UiElement[] = [], record?: 'video' | 'broken' | 'huge') {
  const toggle: UiElement = {
    ref: 'e1',
    role: 'switch',
    name: 'Dark mode',
    testId: 'dark-mode',
    box: { x: 0, y: 0, width: 10, height: 10 },
    interactive: true,
    enabled: true,
  };
  return new FakeDriver(
    {
      home: { elements: [toggle, ...extra], ...(build === 'head' ? { next: { e1: 'dark' } } : {}) },
      dark: { elements: [toggle], color: 5 },
    },
    'home',
    'web',
    { record },
  );
}

/**
 * Each build runs a prepare command that names the build in a file, so the
 * fake driver knows which build it drives, whatever the order of the builds.
 * `drivers` keeps each driver by build. `make` can change one.
 */
function builds(root: string, make: (build: 'head' | 'base', index: number) => FakeDriver = (build) => darkApp(build)) {
  const drivers: { head: FakeDriver[]; base: FakeDriver[] } = { head: [], base: [] };
  const prepare = `cat settings.txt > ${JSON.stringify(join(root, 'build.txt'))}`;
  const createDriver = () => {
    const build = readFileSync(join(root, 'build.txt'), 'utf8').includes('broken') ? 'head' : 'base';
    const driver = make(build, drivers[build].length);
    drivers[build].push(driver);
    return driver;
  };
  return { drivers, prepare, createDriver };
}

const claimConfig = (
  prepare: string,
  github: Record<string, unknown> = { enabled: false },
  review: Record<string, unknown> = {},
) =>
  parseConfig({
    version: 1,
    app: { source: 'source', connect: { url: 'fake://home' } },
    agents: { github, review: { claims: true, ...review }, fixer: { retest: { prepare } } },
  });

type ClaimPlan = {
  /** `flow` turns on the dark mode switch and saves the flow. `skip` and `note` save no flow. */
  explore: Record<string, 'flow' | 'skip' | 'note'>;
  /** The declared benchmark that the judge picks for each claim. */
  benches?: Record<string, string>;
  verdicts: Record<string, { verdict: string; reason: string; saw?: string }>;
};

/** The explorer and the judge of a claim check, scripted. The explorer reports no bug. */
function claimAgents(plan: ClaimPlan, before?: (task: RoleTask) => Promise<void>) {
  const tasks: RoleTask[] = [];
  const runtime: Runtime = {
    label: 'scripted',
    async run(task) {
      tasks.push(task);
      if (tool(task, 'report_bug')) {
        await before?.(task);
        for (const [claim, how] of Object.entries(plan.explore)) {
          if (how === 'flow') {
            // A claim routine starts with start_claim.
            expect((await tool(task, 'save_claim').run({ claim, did: 'x', saw: 'y' })).isError).toBe(true);
            await tool(task, 'start_claim').run({ claim });
            await tool(task, 'open').run({ url: 'fake://home' });
            await tool(task, 'tap').run({ ref: 'e1' });
            await tool(task, 'save_claim').run({
              claim,
              did: 'Opened the home page and turned on the dark mode switch.',
              saw: 'The page went dark.',
            });
          } else if (how === 'skip') {
            await tool(task, 'skip_claim').run({ claim, reason: 'The export needs a paid account.' });
          } else {
            await tool(task, 'note_claim').run({
              claim,
              did: 'Saved the settings and waited for the toast.',
              saw: 'The toast showed for about two seconds.',
              reason: 'The toast hides on a timer, so a replay cannot catch it.',
            });
          }
        }
        await tool(task, 'finish').run({ summary: 'Tested the dark mode switch.' });
      } else if (await classifyAll(task)) {
        // Each claim stays as the author wrote it.
      } else if (tool(task, 'pick_bench')) {
        // The judge cannot name a benchmark that the config does not declare.
        const invented = await tool(task, 'pick_bench').run({ claim: 'claim-1', bench: 'invented' });
        expect(invented.isError).toBe(true);
        for (const [claim, bench] of Object.entries(plan.benches ?? {}))
          expect((await tool(task, 'pick_bench').run({ claim, bench })).isError).toBeFalsy();
        await tool(task, 'finish').run({ summary: 'Picked.' });
      } else if (tool(task, 'view_claim')) {
        for (const [claim, verdict] of Object.entries(plan.verdicts)) {
          expect((await tool(task, 'view_claim').run({ claim })).isError).toBeFalsy();
          if (verdict.verdict === 'not-proven') {
            // A not-proven verdict says what Bugpatrol saw.
            const bare = await tool(task, 'verdict').run({ claim, verdict: 'not-proven', reason: verdict.reason });
            expect(bare.isError).toBe(true);
          }
          await tool(task, 'verdict').run({ claim, ...verdict });
        }
        await tool(task, 'finish').run({ summary: 'Done.' });
      } else {
        throw new Error(`Unexpected task with tools ${task.tools.map((item) => item.name).join(', ')}`);
      }
      return { stop: 'done', steps: 3, costUsd: 0.5, summary: 'Tested the dark mode switch.' };
    },
  };
  return { tasks, createRuntime: () => runtime };
}

const claimsBody = (...claims: string[]) =>
  `Adds dark mode.\n\n## Claims\n\n${claims.map((claim) => `- ${claim}`).join('\n')}`;

describe('claim check', { timeout: 30_000 }, () => {
  it('replays the flow of a claim on both builds with no model, and shows both builds in the review', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root);
      const config = claimConfig(app.prepare, { enabled: true, repo: 'o/r' });
      const github = fakeGh({ body: claimsBody('The dark mode switch makes the page dark.') });
      const agents = claimAgents({
        explore: { 'claim-1': 'flow' },
        verdicts: {
          'claim-1': { verdict: 'proven', reason: 'The pull request build goes dark, and the base build stays light.' },
        },
      });
      const run = () =>
        reviewPullRequest(f.root, config, 7, {
          gh: github.gh,
          createRuntime: agents.createRuntime,
          createDriver: app.createDriver,
        });
      const review = await run();

      // The explorer and the judge are the only models. The replays use none.
      expect(agents.tasks.map((task) => task.role)).toEqual(['judge', 'explorer', 'judge']);
      expect(agents.tasks[1]!.prompt).toContain('claim-1: The dark mode switch makes the page dark.');
      expect(review.claims).toMatchObject([
        {
          claim: { id: 'claim-1' },
          verdict: 'proven',
          evidence: 'explored',
          reason: 'The pull request build goes dark, and the base build stays light.',
          did: 'Opened the home page and turned on the dark mode switch.',
          routine: '.bugpatrol/runs/reviews/pr-7/routines/claim-1.json',
          head: { ok: true },
          base: { ok: true },
        },
      ]);
      const [finding] = review.claims!;
      // A driver that cannot record keeps a screenshot before the first step, and one after each step.
      expect(finding!.head!.recording).toBeUndefined();
      expect(finding!.head!.shots).toHaveLength(3);
      expect(finding!.base!.shots).toHaveLength(3);
      for (const shot of [...finding!.head!.shots, ...finding!.base!.shots])
        expect(existsSync(join(f.root, shot))).toBe(true);

      // Both builds follow the same steps, each from a fresh driver.
      expect(app.drivers.head).toHaveLength(2);
      expect(app.drivers.base).toHaveLength(1);
      expect(app.drivers.base[0]!.actions).toEqual(app.drivers.head[1]!.actions);
      expect(app.drivers.head[1]!.current).toBe('dark');
      expect(app.drivers.base[0]!.current).toBe('home');

      // The judge sees the last screen of each build.
      const view = await tool(agents.tasks[2]!, 'view_claim').run({ claim: 'claim-1' });
      expect(view.content.filter((item) => item.type === 'image')).toHaveLength(2);

      // The claim routine stays with this review: the patrol knows nothing new.
      const routine = JSON.parse(await readFile(join(f.root, finding!.routine!), 'utf8')) as Routine;
      expect(routine.steps.map((step) => step.kind)).toEqual(['open', 'tap']);
      expect(await f.workspace.listRoutines()).toEqual([]);
      expect(await f.workspace.readAppMap()).toBeUndefined();

      const sent = { body: github.sticky() };
      expect(sent!.body).toContain('| The dark mode switch makes the page dark. | Proven | replay, judged |');
      expect(sent!.body).toContain('<summary>Proven: The dark mode switch makes the page dark.</summary>');
      expect(sent!.body).toContain(
        'Evidence: the judge, from the screens of a replay of the same steps on both builds.',
      );
      expect(sent!.body).toContain('Opened the home page and turned on the dark mode switch.');
      expect(sent!.body).toContain(`\`${f.head.slice(0, 7)}\``);
      expect(sent!.body).toContain(`\`${f.base.slice(0, 7)}\``);
      expect(
        sent!.body.match(/<img src="https:\/\/github\.com\/o\/r\/blob\/bugpatrol-assets\/pr-7\//g)!.length,
      ).toBeGreaterThanOrEqual(2);

      // The same commit with no --force tests nothing, and edits the PR comment.
      github.state.sticky = '91';
      await run();
      expect(agents.tasks).toHaveLength(3);
      expect(app.drivers.head).toHaveLength(2);
      expect(github.sent('PATCH', '/issues/comments/')).toHaveLength(1);
      expect(github.sent('PUT', '/reviews/')).toEqual([]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('says what Bugpatrol saw on a not-proven claim, and lists the claims it could not test with the reason', async () => {
    const f = await fixture();
    try {
      // Only the explorer's build shows a tip to close, so the replay of claim-2 fails partway.
      const tip: UiElement = {
        ref: 'e2',
        role: 'button',
        name: 'Close tip',
        box: { x: 0, y: 20, width: 10, height: 10 },
        interactive: true,
        enabled: true,
      };
      const app = builds(f.root, (build, index) => darkApp(build, build === 'head' && index === 0 ? [tip] : []));
      const { gh, calls } = fakeGh({
        body: claimsBody(
          'The dark mode switch makes the header dark.',
          'Closing the tip keeps the page light.',
          'Export works for free accounts.',
          'A save shows a toast.',
          'The settings page loads faster.',
        ),
      });
      const agents = claimAgents(
        {
          explore: { 'claim-1': 'flow', 'claim-3': 'skip', 'claim-4': 'note' },
          verdicts: {
            'claim-1': {
              verdict: 'not-proven',
              reason: 'The page goes dark on this build, and the header stays light.',
              saw: 'The header kept its light background.',
            },
            'claim-4': { verdict: 'partly-proven', reason: 'The toast shows, and the explorer saw it once only.' },
          },
        },
        async (task) => {
          await tool(task, 'start_claim').run({ claim: 'claim-2' });
          await tool(task, 'open').run({ url: 'fake://home' });
          await tool(task, 'tap').run({ ref: 'e2' });
          await tool(task, 'save_claim').run({
            claim: 'claim-2',
            did: 'Closed the tip.',
            saw: 'The page stayed light.',
          });
        },
      );
      const review = await reviewPullRequest(f.root, claimConfig(app.prepare), 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: app.createDriver,
        dryRun: true,
        // A step whose target never shows gives up fast.
        replayWindowMs: 50,
      });
      const byId = Object.fromEntries(review.claims!.map((finding) => [finding.claim.id, finding]));
      expect(byId['claim-1']).toMatchObject({
        verdict: 'not-proven',
        evidence: 'explored',
        saw: 'The header kept its light background.',
      });
      // A replay that fails partway is untested, never not-proven.
      expect(byId['claim-2']).toMatchObject({ verdict: 'untested', head: { ok: false, failedStep: 1 } });
      expect(byId['claim-2']!.evidence).toBeUndefined();
      expect(byId['claim-2']!.reason).toContain('The replay on the pull request build stopped at step 2');
      expect(byId['claim-3']).toMatchObject({ verdict: 'untested', reason: 'The export needs a paid account.' });
      expect(byId['claim-4']).toMatchObject({
        verdict: 'partly-proven',
        evidence: 'explored',
        saw: 'The toast showed for about two seconds.',
      });
      expect(byId['claim-5']).toMatchObject({ verdict: 'untested', reason: 'The explorer did not reach this claim.' });
      // claim-2 stopped on the pull request build, so the base build does not replay it.
      expect(app.drivers.head).toHaveLength(3);
      expect(app.drivers.base).toHaveLength(1);

      // The dry run writes the review and the screenshots locally, and calls nothing on GitHub.
      expect(calls.some((call) => call.args.includes('POST') || call.args.includes('PUT'))).toBe(false);
      const file = await readFile(join(f.root, '.bugpatrol', 'runs', 'reviews', 'pr-7.md'), 'utf8');
      expect(file).toContain(`<img src="${join(f.root, byId['claim-1']!.head!.shots.at(-1)!)}"`);
      expect(file).toContain('Bugpatrol saw: The header kept its light background.');
      expect(file).toContain('Evidence: the explorer and the judge, with no replay.');
      expect(file).toContain('#### Claims (5): 1 partly proven · 1 not proven · 3 untested');
      expect(file).toContain('Bugpatrol saw: The toast showed for about two seconds.');
      expect(file).toContain('| Export works for free accounts. | Untested: The export needs a paid account. | |');
      expect(file).toContain(
        '| The settings page loads faster. | Untested: The explorer did not reach this claim. | |',
      );
      // A tested claim's details are open when the pull request does not do what it says.
      expect(file).toContain(
        '<details open><summary>Not proven: The dark mode switch makes the header dark.</summary>',
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('records the replay on both builds, and shows both recordings side by side with the full videos', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root, (build) => darkApp(build, [], 'video'));
      const config = claimConfig(app.prepare, { enabled: true, repo: 'o/r' });
      const github = fakeGh({ body: claimsBody('The dark mode switch makes the page dark.') });
      const agents = claimAgents({
        explore: { 'claim-1': 'flow' },
        verdicts: { 'claim-1': { verdict: 'proven', reason: 'Dark on this build, light on the base.' } },
      });
      const review = await reviewPullRequest(f.root, config, 7, {
        gh: github.gh,
        createRuntime: agents.createRuntime,
        createDriver: app.createDriver,
      });
      const [finding] = review.claims!;
      expect(finding!.head!.recording).toEqual({
        file: '.bugpatrol/runs/reviews/pr-7/claim-1/head.mp4',
        gif: '.bugpatrol/runs/reviews/pr-7/claim-1/head.gif',
      });
      expect(finding!.base!.recording).toEqual({
        file: '.bugpatrol/runs/reviews/pr-7/claim-1/base.mp4',
        gif: '.bugpatrol/runs/reviews/pr-7/claim-1/base.gif',
      });
      for (const file of [finding!.head!.recording!, finding!.base!.recording!].flatMap((item) => [
        item.file,
        item.gif!,
      ]))
        expect(existsSync(join(f.root, file))).toBe(true);
      // The judge still sees the last screen of each build.
      const view = await tool(agents.tasks[2]!, 'view_claim').run({ claim: 'claim-1' });
      expect(view.content.filter((item) => item.type === 'image')).toHaveLength(2);

      // The GIFs and the full videos go to the assets branch, in place of the step screenshots.
      const uploads = github.sent('PUT', '/contents/').map((call) => call.path);
      expect(uploads.filter((path) => path.endsWith('.gif'))).toHaveLength(2);
      expect(uploads.filter((path) => path.endsWith('.mp4'))).toHaveLength(2);
      expect(uploads.filter((path) => path.endsWith('.png'))).toHaveLength(0);
      const sent = { body: github.sticky() };
      const url = 'https://github.com/o/r/blob/bugpatrol-assets/pr-7/';
      expect(sent!.body).toMatch(
        new RegExp(
          `\\| <img src="${url}\\w+-base\\.gif\\?raw=true" width="360"><br><a href="${url}\\w+-base\\.mp4\\?raw=true">Full video</a> ` +
            `\\| <img src="${url}\\w+-head\\.gif\\?raw=true" width="360"><br><a href="${url}\\w+-head\\.mp4\\?raw=true">Full video</a> \\|`,
        ),
      );
      expect(sent!.body).not.toContain('Each step');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('finds what the machine can run before it explores, and posts the review when the app platform is missing', async () => {
    const f = await fixture();
    try {
      const config = parseConfig({
        version: 1,
        app: { platform: 'android', source: 'source', connect: { url: 'fake://home' } },
        agents: { github: { enabled: true, repo: 'o/r' }, review: { claims: true } },
      });
      const github = fakeGh({ body: claimsBody('The dark mode switch makes the page dark.', 'Export works.') });
      const agents = claimAgents({ explore: {}, verdicts: {} });
      const asked: Platform[][] = [];
      const drivers: FakeDriver[] = [];
      const review = await reviewPullRequest(f.root, config, 7, {
        gh: github.gh,
        createRuntime: agents.createRuntime,
        createDriver: () => {
          const driver = screens();
          drivers.push(driver);
          return driver;
        },
        capabilities: async (platforms) => {
          asked.push(platforms);
          expect(agents.tasks.map((task) => task.role)).toEqual(['judge']);
          return { android: 'No Android emulator runs on this machine.' };
        },
      });
      expect(asked).toEqual([['android']]);
      // Past the judge that read the claims, no model, app or emulator starts for a platform that cannot run.
      expect(agents.tasks.map((task) => task.role)).toEqual(['judge']);
      expect(drivers).toHaveLength(0);
      expect(review.status).toBe('finished');
      expect(review.claims).toMatchObject([
        { claim: { id: 'claim-1' }, verdict: 'untested', reason: 'No Android emulator runs on this machine.' },
        { claim: { id: 'claim-2' }, verdict: 'untested', reason: 'No Android emulator runs on this machine.' },
      ]);
      const sent = { body: github.sticky() };
      expect(sent!.body).toContain('#### Claims (2): 2 untested');
      expect(sent!.body).toContain('Untested: No Android emulator runs on this machine.');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('shows the step screenshots and a link to the full video when the GIF cannot be made', async () => {
    const f = await fixture({ enabled: false });
    try {
      const app = builds(f.root, (build) => darkApp(build, [], 'broken'));
      const { gh } = fakeGh({ body: claimsBody('The dark mode switch makes the page dark.') });
      const agents = claimAgents({
        explore: { 'claim-1': 'flow' },
        verdicts: { 'claim-1': { verdict: 'proven', reason: 'Dark on this build, light on the base.' } },
      });
      const logs: string[] = [];
      const review = await reviewPullRequest(f.root, claimConfig(app.prepare), 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: app.createDriver,
        dryRun: true,
        onLog: (line) => logs.push(line),
      });
      const [finding] = review.claims!;
      expect(finding!.head!.recording).toEqual({ file: '.bugpatrol/runs/reviews/pr-7/claim-1/head.mp4' });
      expect(logs.some((line) => line.startsWith('Could not make a GIF of claim-1 on the pull request build'))).toBe(
        true,
      );
      const file = await readFile(join(f.root, '.bugpatrol', 'runs', 'reviews', 'pr-7.md'), 'utf8');
      expect(file).toContain(`<a href="${join(f.root, finding!.head!.recording!.file)}">Full video</a>`);
      expect(file).toContain('<details><summary>Each step</summary>');
      expect(file).toContain(`<img src="${join(f.root, finding!.head!.shots.at(-1)!)}"`);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('keeps a full recording over the upload limit off GitHub, and says where it is', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root, (build) => darkApp(build, [], 'huge'));
      const github = fakeGh({ body: claimsBody('The dark mode switch makes the page dark.') });
      const agents = claimAgents({
        explore: { 'claim-1': 'flow' },
        verdicts: { 'claim-1': { verdict: 'proven', reason: 'Dark on this build, light on the base.' } },
      });
      const logs: string[] = [];
      await reviewPullRequest(f.root, claimConfig(app.prepare, { enabled: true, repo: 'o/r' }), 7, {
        gh: github.gh,
        createRuntime: agents.createRuntime,
        createDriver: app.createDriver,
        onLog: (line) => logs.push(line),
      });
      const uploads = github.sent('PUT', '/contents/').map((call) => call.path);
      expect(uploads.filter((path) => path.endsWith('.mp4'))).toEqual([]);
      expect(uploads.filter((path) => path.endsWith('.png')).length).toBeGreaterThan(0);
      expect(logs).toContain(
        'Did not upload .bugpatrol/runs/reviews/pr-7/claim-1/head.mp4: it has 11.0 MB, over the limit of 10 MB.',
      );
      const sent = { body: github.sticky() };
      expect(sent!.body).not.toContain('<a href');
      expect(sent!.body).toContain(
        'Full video: `.bugpatrol/runs/reviews/pr-7/claim-1/head.mp4` in the run, and in the dashboard',
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('gives a claim for a platform the machine cannot run the reason, and tests the rest', async () => {
    const f = await fixture({ enabled: false }, { claims: true });
    try {
      const tasks: RoleTask[] = [];
      const runtime: Runtime = {
        label: 'scripted',
        async run(task) {
          tasks.push(task);
          if (tool(task, 'add_claim')) {
            for (const platform of ['web', 'ios'])
              await tool(task, 'add_claim').run({
                text: `The save button saves on ${platform}.`,
                platform,
                source: 'body',
                testable: true,
              });
            await tool(task, 'finish').run({ summary: 'Two claims.' });
          } else await tool(task, 'finish').run({ summary: 'Reached nothing.' });
          return { stop: 'done', steps: 1, costUsd: 0 };
        },
      };
      const { gh } = fakeGh();
      const review = await reviewPullRequest(f.root, f.config, 7, {
        gh,
        createRuntime: () => runtime,
        createDriver: screens,
        dryRun: true,
        capabilities: async () => ({ ios: 'iOS needs macOS and a booted simulator, and this machine runs Linux.' }),
      });
      expect(tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
      expect(tasks[1]!.prompt).toContain('The save button saves on web.');
      expect(tasks[1]!.prompt).not.toContain('The save button saves on ios.');
      expect(review.claims).toMatchObject([
        { claim: { platform: 'web' }, verdict: 'untested', reason: 'The explorer did not reach this claim.' },
        {
          claim: { platform: 'ios' },
          verdict: 'untested',
          reason: 'iOS needs macOS and a booted simulator, and this machine runs Linux.',
        },
      ]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('stops with an error when a build does not start for a claim replay, and gives no verdict', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root);
      // The base build does not install.
      const config = claimConfig(`${app.prepare} && grep -q broken settings.txt`);
      const { gh } = fakeGh({ body: claimsBody('The dark mode switch makes the page dark.') });
      const agents = claimAgents({ explore: { 'claim-1': 'flow' }, verdicts: {} });
      await expect(
        reviewPullRequest(f.root, config, 7, {
          gh,
          createRuntime: agents.createRuntime,
          createDriver: app.createDriver,
          dryRun: true,
        }),
      ).rejects.toThrow();
      const record = await f.workspace.readReview(7);
      expect(record).toMatchObject({ status: 'failed' });
      expect(record!.claims?.some((finding) => finding.verdict !== 'untested') ?? false).toBe(false);
      expect(existsSync(join(f.root, '.bugpatrol', 'runs', 'reviews', 'pr-7.md'))).toBe(false);
      expect(agents.tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

describe('claim check on a dead server', { timeout: 30_000 }, () => {
  it('leaves a claim untested when the explorer checked it after the app server stopped', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root);
      const config = parseConfig({
        version: 1,
        app: {
          source: 'source',
          connect: { url: 'fake://home' },
          setup: [{ run: 'echo $$ > server.pid; echo UP; exec sleep 30', background: true, readyWhen: 'UP' }],
        },
        agents: { github: { enabled: false }, review: { claims: true }, fixer: { retest: { prepare: app.prepare } } },
      });
      const { gh } = fakeGh({ body: claimsBody('A save shows a toast.') });
      const reason =
        "The app's server had stopped when the explorer saw this, so it says nothing about the pull request: " +
        'the background setup command `echo $$ > server.pid; echo UP; exec sleep 30` exited (signal SIGKILL).';
      // The server dies before the explorer notes the claim.
      const agents = claimAgents({ explore: { 'claim-1': 'note' }, verdicts: {} }, async (task) => {
        process.kill(Number(await readFile(join(f.root, 'server.pid'), 'utf8')), 'SIGKILL');
        await vi.waitFor(async () => {
          const said = await tool(task, 'skip_claim').run({ claim: 'claim-1', reason: 'The page is blank.' });
          expect(said.content[0]).toMatchObject({ text: `${reason} claim-1 stays untested.` });
        });
      });
      const review = await reviewPullRequest(f.root, config, 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: app.createDriver,
        dryRun: true,
      });
      expect(review.claims).toMatchObject([{ claim: { id: 'claim-1' }, verdict: 'untested', reason }]);
      // No judge reads the explorer's note.
      expect(agents.tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

describe('claim judge that judges nothing', { timeout: 30_000 }, () => {
  /** The claim judge finishes with no verdict on its first `empty` passes, and then judges as planned. */
  const review = async (empty: number) => {
    const f = await fixture();
    const app = builds(f.root);
    const { gh } = fakeGh({ body: claimsBody('The dark mode switch makes the page dark.') });
    const agents = claimAgents({
      explore: { 'claim-1': 'flow' },
      verdicts: { 'claim-1': { verdict: 'proven', reason: 'The pull request build goes dark.' } },
    });
    const inner = agents.createRuntime();
    let passes = 0;
    const runtime: Runtime = {
      label: 'scripted',
      async run(task, emit) {
        if (tool(task, 'view_claim') && passes++ < empty) {
          await tool(task, 'finish').run({ summary: 'Done.' });
          return { stop: 'done', steps: 1, costUsd: 0, summary: 'Done.' };
        }
        return inner.run(task, emit);
      },
    };
    const result = reviewPullRequest(f.root, claimConfig(app.prepare), 7, {
      gh,
      createRuntime: () => runtime,
      createDriver: app.createDriver,
      dryRun: true,
    });
    return { f, result, passes: () => passes };
  };

  it('judges once more after a pass that judged no claim', async () => {
    const { f, result, passes } = await review(1);
    try {
      expect((await result).claims).toMatchObject([{ claim: { id: 'claim-1' }, verdict: 'proven' }]);
      expect(passes()).toBe(2);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('fails the review when two passes judge no claim, rather than publish them as untested', async () => {
    const { f, result, passes } = await review(2);
    try {
      await expect(result).rejects.toThrow('The claim judge judged none of the 1 claim(s) of PR #7 in two passes.');
      expect(passes()).toBe(2);
      expect(await f.workspace.readReview(7)).toMatchObject({ status: 'failed' });
      expect(existsSync(join(f.root, '.bugpatrol', 'runs', 'reviews', 'pr-7.md'))).toBe(false);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

describe('claim judge that reaches a limit without a verdict', { timeout: 30_000 }, () => {
  it('leaves the claims untested with the limit as the reason, rather than fail the review', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root);
      const { gh } = fakeGh({ body: claimsBody('The dark mode switch makes the page dark.') });
      const agents = claimAgents({ explore: { 'claim-1': 'flow' }, verdicts: {} });
      const inner = agents.createRuntime();
      let passes = 0;
      const runtime: Runtime = {
        label: 'scripted',
        async run(task, emit) {
          if (!tool(task, 'view_claim')) return inner.run(task, emit);
          passes++;
          return { stop: 'done', steps: 4, costUsd: 0, summary: 'Out of steps.' };
        },
      };
      const review = await reviewPullRequest(f.root, claimConfig(app.prepare, { enabled: false }, { maxSteps: 9 }), 7, {
        gh,
        createRuntime: () => runtime,
        createDriver: app.createDriver,
        dryRun: true,
      });
      expect(passes).toBe(1);
      expect(review.claims).toMatchObject([
        {
          claim: { id: 'claim-1' },
          verdict: 'untested',
          reason:
            'The claim check reached its limit of 9 model steps (agents.review.maxSteps) before it finished this claim.',
        },
      ]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

describe('claim check limits', { timeout: 30_000 }, () => {
  const review = async (limits: Record<string, unknown>) => {
    const f = await fixture();
    const app = builds(f.root);
    const { gh } = fakeGh({
      body: claimsBody('The dark mode switch makes the page dark.', 'The switch keeps its state.'),
    });
    // Each scripted session takes 3 steps and $0.50. The claim work of the explorer is 5 tool calls for each flow.
    const agents = claimAgents({
      explore: { 'claim-1': 'flow', 'claim-2': 'flow' },
      verdicts: {
        'claim-1': { verdict: 'proven', reason: 'Dark.' },
        'claim-2': { verdict: 'proven', reason: 'Kept.' },
      },
    });
    const result = await reviewPullRequest(f.root, claimConfig(app.prepare, { enabled: false }, limits), 7, {
      gh,
      createRuntime: agents.createRuntime,
      createDriver: app.createDriver,
      dryRun: true,
    });
    return { f, review: result, agents, app };
  };

  it('counts the steps of every session of the claim check against one limit, and leaves the rest untested', async () => {
    const { f, review: result, agents, app } = await review({ maxSteps: 6 });
    try {
      // The judge that read the claims took 3 steps, and the claim work on claim-1 took 5: no step is left.
      const reason =
        'The claim check reached its limit of 6 model steps (agents.review.maxSteps) before it finished this claim.';
      expect(result.claims).toMatchObject([
        { claim: { id: 'claim-1' }, verdict: 'untested', reason, head: { ok: true } },
        { claim: { id: 'claim-2' }, verdict: 'untested', reason },
      ]);
      // claim-2 never started, and no judge gave a verdict.
      expect(agents.tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
      expect(app.drivers.head).toHaveLength(2);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('counts the cost of every session of the claim check against one limit', async () => {
    const { f, review: result, agents } = await review({ budgetUsd: 0.5 });
    try {
      const reason =
        'The claim check reached its cost limit of $0.50 (agents.review.budgetUsd) before it finished this claim.';
      expect(result.claims).toMatchObject([
        { verdict: 'untested', reason },
        { verdict: 'untested', reason },
      ]);
      expect(agents.tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('counts the time of the claim check against one limit, also the replays', async () => {
    const { f, review: result, app } = await review({ timeoutMs: 1 });
    try {
      const reason =
        'The claim check reached its time limit of 1 ms (agents.review.timeoutMs) before it finished this claim.';
      expect(result.claims).toMatchObject([
        { verdict: 'untested', reason },
        { verdict: 'untested', reason },
      ]);
      // The explorer only: nothing was left to replay.
      expect(app.drivers.head).toHaveLength(1);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

/** Reads `time: <n> ms` from the output of a benchmark. */
const TIME = 'time: (\\d+(?:\\.\\d+)?) ms';

describe('claim check with benchmarks', { timeout: 30_000 }, () => {
  it('runs a picked benchmark on the two builds in turn, and overlapping spreads give at most partly-proven', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root);
      // Each run prints the next number of a counter that both builds share, so the order of the runs shows.
      const counter = JSON.stringify(join(f.root, 'counter.txt'));
      const config = claimConfig(
        app.prepare,
        { enabled: true, repo: 'o/r' },
        {
          benches: [
            {
              name: 'settings-load',
              command: `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n + 1)) > ${counter}; echo "time: $((10 + n)) ms"`,
              metric: 'load time in ms',
              parse: TIME,
              runs: 3,
            },
            { name: 'broken', command: 'echo "no timing here"', metric: 'load time in ms', parse: TIME },
          ],
        },
      );
      const github = fakeGh({
        body: claimsBody('The settings page loads faster.', 'The home page loads faster.', 'Dark mode works.'),
      });
      const agents = claimAgents({
        explore: { 'claim-3': 'flow' },
        benches: { 'claim-1': 'settings-load', 'claim-2': 'broken' },
        verdicts: {
          'claim-1': { verdict: 'proven', reason: 'The pull request build is faster.' },
          'claim-3': { verdict: 'proven', reason: 'The page goes dark.' },
        },
      });
      const review = await reviewPullRequest(f.root, config, 7, {
        gh: github.gh,
        createRuntime: agents.createRuntime,
        createDriver: app.createDriver,
      });

      // The judge picks the benchmarks before the explorer runs, and the explorer gets only the other claims.
      expect(agents.tasks.map((task) => task.role)).toEqual(['judge', 'judge', 'explorer', 'judge']);
      expect(agents.tasks[1]!.prompt).toContain('settings-load: load time in ms');
      const toTest = agents.tasks[2]!.prompt.slice(agents.tasks[2]!.prompt.indexOf('CLAIMS TO TEST'));
      expect(toTest).toContain('claim-3: Dark mode works.');
      expect(toTest).not.toContain('claim-1');

      const byId = Object.fromEntries(review.claims!.map((finding) => [finding.claim.id, finding]));
      // A, B, A, B: the base build runs first, then the pull request build, three times.
      expect(byId['claim-1']).toMatchObject({
        verdict: 'partly-proven',
        evidence: 'bench',
        bench: {
          name: 'settings-load',
          runs: 3,
          base: { values: [10, 12, 14], median: 12, min: 10, max: 14 },
          head: { values: [11, 13, 15], median: 13, min: 11, max: 15 },
        },
      });
      expect(byId['claim-1']!.reason).toContain('The spreads of the two builds overlap');
      // A benchmark whose output does not match its parse rule tests nothing.
      expect(byId['claim-2']).toMatchObject({ verdict: 'untested' });
      expect(byId['claim-2']!.evidence).toBeUndefined();
      expect(byId['claim-2']!.reason).toContain('broken');
      expect(byId['claim-3']).toMatchObject({ verdict: 'proven', evidence: 'explored' });

      // The judge sees the numbers of both builds.
      const view = await tool(agents.tasks[3]!, 'view_claim').run({ claim: 'claim-1' });
      const text = view.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n');
      expect(text).toContain('median 12');
      expect(text).toContain('median 13');

      const sent = { body: github.sticky() };
      expect(sent!.body).toContain('| The settings page loads faster. | Partly proven | benchmark |');
      expect(sent!.body).toContain('Evidence: a benchmark on both builds.');
      expect(sent!.body).toContain('| Median | 12 | 13 |');
      expect(sent!.body).toContain('| Spread | 10 to 14 | 11 to 15 |');
      expect((await git(f.source, 'worktree', 'list')).split('\n')).toHaveLength(1);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('keeps the verdict of the judge when one build is slower beyond the noise', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root);
      // A real timing: the pull request build waits 150 ms more.
      const script = join(f.root, 'bench.mjs');
      await writeFile(
        script,
        [
          "import { readFileSync } from 'node:fs';",
          'const start = performance.now();',
          "if (readFileSync('settings.txt', 'utf8').includes('broken')) await new Promise((done) => setTimeout(done, 150));",
          'console.log(`time: ${(performance.now() - start).toFixed(1)} ms`);',
        ].join('\n'),
      );
      const config = claimConfig(app.prepare, undefined, {
        benches: [{ name: 'settings-load', command: `node ${JSON.stringify(script)}`, metric: 'ms', parse: TIME }],
      });
      const { gh } = fakeGh({ body: claimsBody('The settings page loads faster.') });
      const agents = claimAgents({
        explore: {},
        benches: { 'claim-1': 'settings-load' },
        verdicts: {
          'claim-1': { verdict: 'not-proven', reason: 'The pull request build is slower.', saw: 'About 150 ms more.' },
        },
      });
      const review = await reviewPullRequest(f.root, config, 7, {
        gh,
        createRuntime: agents.createRuntime,
        createDriver: app.createDriver,
        dryRun: true,
      });
      const [finding] = review.claims!;
      expect(finding).toMatchObject({ verdict: 'not-proven', evidence: 'bench', saw: 'About 150 ms more.' });
      // The default count of runs.
      expect(finding!.bench!.head.values).toHaveLength(5);
      expect(finding!.bench!.head.min).toBeGreaterThan(finding!.bench!.base.max);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

type CheckRun = {
  name: string;
  head_sha: string;
  status: string;
  conclusion: string;
  output: { title: string; summary: string };
};

describe('blocking claim check', { timeout: 30_000 }, () => {
  const disproof = {
    verdict: 'not-proven',
    reason: 'The page goes dark on this build, and the header stays light.',
    saw: 'The header kept its light background.',
  };
  const github = { enabled: true, repo: 'o/r' };
  const run = (
    f: Awaited<ReturnType<typeof fixture>>,
    app: ReturnType<typeof builds>,
    review: Record<string, unknown>,
    plan: ClaimPlan,
  ) => {
    const gh = fakeGh({
      body: claimsBody('The dark mode switch makes the header dark.', 'A save shows a toast.'),
    });
    const agents = claimAgents(plan);
    const done = reviewPullRequest(f.root, claimConfig(app.prepare, github, review), 7, {
      gh: gh.gh,
      createRuntime: agents.createRuntime,
      createDriver: app.createDriver,
    });
    const checks = () => gh.sent('POST', '/check-runs').map((call) => call.input as CheckRun);
    return { done, checks, gh };
  };

  it('never fails the check on a disproof that the judge read from the screens of a replay', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root);
      const { done, checks } = run(
        f,
        app,
        { block: true },
        { explore: { 'claim-1': 'flow' }, verdicts: { 'claim-1': disproof } },
      );
      const review = await done;
      // The replay ran with no model, and the judge still picked the verdict from its screens.
      expect(review.claims![0]).toMatchObject({ verdict: 'not-proven', evidence: 'explored', head: { ok: true } });
      expect(review.claims![0]!.again).toBeUndefined();
      // The explorer and the first replay only: nothing to replay a second time.
      expect(app.drivers.head).toHaveLength(2);
      expect(checks()).toMatchObject([{ conclusion: 'neutral' }]);
      expect(review.check).toMatchObject({ conclusion: 'neutral' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('never fails the check on a disproof from a benchmark', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root);
      // The pull request build is slower beyond the noise on every run.
      const command = 'if grep -q broken settings.txt; then echo "time: 50 ms"; else echo "time: 10 ms"; fi';
      const { done, checks } = run(
        f,
        app,
        { block: true, benches: [{ name: 'settings-load', command, metric: 'ms', parse: TIME, runs: 2 }] },
        { explore: {}, benches: { 'claim-1': 'settings-load' }, verdicts: { 'claim-1': disproof } },
      );
      const review = await done;
      expect(review.claims![0]).toMatchObject({ verdict: 'not-proven', evidence: 'bench' });
      expect(review.claims![0]!.again).toBeUndefined();
      expect(checks()).toMatchObject([{ conclusion: 'neutral' }]);
      expect(review.check).toMatchObject({ conclusion: 'neutral' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('never fails the check on a disproof of the explorer and the judge', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root);
      const { done, checks } = run(
        f,
        app,
        { block: true },
        { explore: { 'claim-2': 'note' }, verdicts: { 'claim-2': disproof } },
      );
      const review = await done;
      expect(review.claims![1]).toMatchObject({ verdict: 'not-proven', evidence: 'explored' });
      // Nothing to replay a second time.
      expect(app.drivers.head).toHaveLength(1);
      expect(checks()).toMatchObject([{ conclusion: 'neutral' }]);
      expect(review.check).toMatchObject({ conclusion: 'neutral' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('sets no check and replays nothing a second time when blocking is off', async () => {
    const f = await fixture();
    try {
      const app = builds(f.root);
      const { done, checks, gh } = run(
        f,
        app,
        {},
        { explore: { 'claim-1': 'flow' }, verdicts: { 'claim-1': disproof } },
      );
      const review = await done;
      expect(review.claims![0]).toMatchObject({ verdict: 'not-proven', evidence: 'explored' });
      expect(review.claims![0]!.again).toBeUndefined();
      expect(app.drivers.head).toHaveLength(2);
      expect(checks()).toEqual([]);
      expect(review.check).toBeUndefined();
      expect(gh.sticky()).toContain('Does not block the merge.');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

/**
 * A settings page whose save button shows "Save failed" while the bug is
 * there, and "Saved" once it is fixed.
 */
function saveApp(fixed: boolean) {
  const button: UiElement = {
    ref: 'e1',
    role: 'button',
    name: 'Save',
    box: { x: 0, y: 0, width: 10, height: 10 },
    interactive: true,
    enabled: true,
  };
  const message: UiElement = { ...button, ref: 'e2', role: 'status', name: fixed ? 'Saved' : 'Save failed' };
  return new FakeDriver(
    {
      home: { elements: [button], next: { e1: 'saved' } },
      saved: { elements: [button, message], color: fixed ? 5 : 9 },
    },
    'home',
  );
}

/** Writes the committed routines of issue #12, as a fresh clone has them: no run directory. */
async function commitRepro(
  root: string,
  bug: Routine['bug'] | null = { shows: 'Save failed', lacks: 'Saved' },
  profile?: string,
) {
  const workspace = new Workspace(root, profile);
  const at = '2026-10-01T00:00:00.000Z';
  await workspace.saveRoutine({
    version: 1,
    id: 'open-home',
    description: 'Opens the home page',
    platform: 'web',
    steps: [{ kind: 'open', url: 'fake://home' }],
    createdAt: at,
    updatedAt: at,
  });
  await workspace.saveRoutine({
    version: 1,
    id: 'repro-a1b2c3',
    description: 'Reproduces: Save fails on settings',
    platform: 'web',
    requires: ['open-home'],
    steps: [{ kind: 'tap', target: { role: 'button', name: 'Save' } }],
    ...(bug ? { bug } : {}),
    createdAt: at,
    updatedAt: at,
  });
  expect(existsSync(paths.data(root))).toBe(false);
}

const reproIssue = {
  number: 12,
  title: 'Save fails on settings',
  body: '<!-- bugpatrol:routine repro-a1b2c3 -->\n\nThe save button shows an error.',
};

describe('issue repro claim', { timeout: 30_000 }, () => {
  const reviewRepro = async (
    f: Awaited<ReturnType<typeof fixture>>,
    fixed: { head: boolean; base: boolean } | ((build: 'head' | 'base', index: number) => boolean),
    review: Record<string, unknown> = {},
    profiles: { issue?: string; review?: string } = {},
  ) => {
    const app = builds(f.root, (build, index) =>
      saveApp(typeof fixed === 'function' ? fixed(build, index) : fixed[build]),
    );
    const issue = profiles.issue
      ? { ...reproIssue, body: reproIssue.body.replace('routine ', `routine ${profiles.issue}/`) }
      : reproIssue;
    const github = fakeGh({ body: claimsBody('Saving works again.'), issues: [issue] });
    const agents = claimAgents({ explore: {}, verdicts: {} });
    const config = {
      ...claimConfig(app.prepare, { enabled: true, repo: 'o/r' }, review),
      ...(profiles.review && { profile: profiles.review }),
    };
    const result = await reviewPullRequest(f.root, config, 7, {
      gh: github.gh,
      createRuntime: agents.createRuntime,
      createDriver: app.createDriver,
    });
    return { review: result, app, agents, github };
  };

  it('proves a fix by replaying the repro routine of the issue that it closes, with no model', async () => {
    const f = await fixture();
    try {
      await commitRepro(f.root);
      const { review, app, agents } = await reviewRepro(f, { head: true, base: false });
      // The explorer looks for bugs. No model takes part in the verdict of the issue.
      expect(agents.tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
      expect(agents.tasks[1]!.prompt).not.toContain('claim-2');
      expect(review.claims).toMatchObject([
        { claim: { id: 'claim-1' }, verdict: 'untested' },
        {
          claim: {
            id: 'claim-2',
            text: 'Fixes #12: Save fails on settings',
            source: { kind: 'issue', number: 12 },
            testable: true,
          },
          verdict: 'proven',
          evidence: 'replay',
          routine: '.bugpatrol/routines/repro-a1b2c3.json',
          head: { ok: true, bug: false },
          base: { ok: true, bug: true },
        },
      ]);
      expect(review.claims![1]!.steps).toHaveLength(2);
      expect(app.drivers.base[0]!.current).toBe('saved');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('replays the repro routine of a profile from its profile folder', async () => {
    const f = await fixture();
    try {
      await commitRepro(f.root, undefined, 'cli');
      const { review } = await reviewRepro(f, { head: true, base: false }, {}, { issue: 'cli', review: 'cli' });
      expect(review.claims![1]).toMatchObject({
        verdict: 'proven',
        routine: '.bugpatrol/cli/routines/repro-a1b2c3.json',
      });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("leaves the repro routine of another profile untested, since this config's driver cannot replay it", async () => {
    const f = await fixture();
    try {
      await commitRepro(f.root, undefined, 'cli');
      await commitRepro(f.root);
      const { review, app } = await reviewRepro(f, { head: true, base: false }, {}, { issue: 'cli' });
      expect(review.claims![1]).toMatchObject({
        verdict: 'untested',
        claim: {
          testable: false,
          untestable:
            'The repro routine repro-a1b2c3 of issue #12 belongs to the cli profile. Review with that config to replay it.',
        },
      });
      expect(app.drivers.base).toHaveLength(0);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('names its check run after the review name', async () => {
    const f = await fixture();
    try {
      await commitRepro(f.root);
      const { github } = await reviewRepro(f, { head: false, base: false }, { block: true, name: 'cli' });
      const [check] = github.sent('POST', '/check-runs').map((call) => call.input as CheckRun);
      expect(check!.name).toBe('Bugpatrol claim check (cli)');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('fails a blocking check on a fix that does not fix, once a second replay agrees', async () => {
    const f = await fixture();
    try {
      await commitRepro(f.root);
      const { review, app, agents, github } = await reviewRepro(f, { head: false, base: false }, { block: true });
      expect(agents.tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
      // The explorer, then a first and a second replay on each build: the verdict rests on both.
      expect(app.drivers.head).toHaveLength(3);
      expect(app.drivers.base).toHaveLength(2);
      expect(review.claims![1]).toMatchObject({
        verdict: 'not-proven',
        evidence: 'replay',
        saw: 'The last screen of the repro still shows "Save failed" and lacks "Saved".',
        head: { ok: true, bug: true },
        base: { ok: true, bug: true },
        again: { ok: true, bug: true },
        againBase: { ok: true, bug: true },
      });
      expect(review.check).toMatchObject({ conclusion: 'failure' });
      const [check] = github.sent('POST', '/check-runs').map((call) => call.input as CheckRun);
      expect(check).toMatchObject({ conclusion: 'failure' });
      expect(check!.output.summary).toContain('Fixes #12: Save fails on settings');
      expect(check!.output.summary).toContain(
        `the repro routine of #12, \`.bugpatrol/routines/repro-a1b2c3.json\`, replayed twice on \`${f.head.slice(0, 7)}\` and twice on its base`,
      );
      expect(check!.output.summary).not.toContain('claim routine');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('makes a disproof that a second replay does not repeat untested, as a flaky replay', async () => {
    const f = await fixture();
    try {
      await commitRepro(f.root);
      // The third pull request build has the fix.
      const { review } = await reviewRepro(f, (build, index) => build === 'head' && index === 2, { block: true });
      expect(review.claims![1]).toMatchObject({
        verdict: 'untested',
        reason: 'Flaky replay: the bug showed on one replay only.',
        again: { ok: true, bug: false },
      });
      expect(review.claims![1]!.evidence).toBeUndefined();
      expect(review.check).toMatchObject({ conclusion: 'neutral' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('makes a disproof that the second replay of the base build does not repeat untested', async () => {
    const f = await fixture();
    try {
      await commitRepro(f.root);
      // The second base build no longer shows the bug, so the repro proves nothing there.
      const { review } = await reviewRepro(f, (build, index) => build === 'base' && index === 1, { block: true });
      expect(review.claims![1]).toMatchObject({
        verdict: 'untested',
        reason: 'Flaky replay: on the base build, the bug showed on one replay only.',
        again: { ok: true, bug: true },
        againBase: { ok: true, bug: false },
      });
      expect(review.check).toMatchObject({ conclusion: 'neutral' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('never counts a repro that does not show the bug on the base build', async () => {
    const f = await fixture();
    try {
      await commitRepro(f.root);
      const { review } = await reviewRepro(f, { head: true, base: true }, { block: true });
      expect(review.claims![1]).toMatchObject({
        verdict: 'untested',
        reason: 'The repro no longer reproduces on the base build.',
        base: { ok: true, bug: false },
      });
      expect(review.claims![1]!.evidence).toBeUndefined();
      expect(review.check).toMatchObject({ conclusion: 'neutral' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('lists a repro routine with no bug check as untested, and replays nothing for it', async () => {
    const f = await fixture();
    try {
      await commitRepro(f.root, null);
      const { review, app } = await reviewRepro(f, { head: true, base: false });
      expect(review.claims![1]).toMatchObject({ claim: { testable: false }, verdict: 'untested' });
      expect(review.claims![1]!.reason).toContain('has no check that tells when the bug shows');
      // The explorer only.
      expect(app.drivers.head).toHaveLength(1);
      expect(app.drivers.base).toHaveLength(0);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

describe('CLI claim', { timeout: 60_000 }, () => {
  const SECRET = 'cli-secret-4f1a9c';
  /** A CLI app whose one command prints the settings file, run for real in a terminal on each build. */
  const reviewCli = async (
    f: Awaited<ReturnType<typeof fixture>>,
    check: Record<string, unknown>,
    review: Record<string, unknown> = {},
    command = 'cat settings.txt; echo "token {{BUGPATROL_CLI_TOKEN}}"',
  ) => {
    process.env.BUGPATROL_CLI_TOKEN = SECRET;
    const config = parseConfig({
      version: 1,
      app: { platform: 'cli', source: 'source', secrets: ['BUGPATROL_CLI_TOKEN'] },
      agents: { github: { enabled: true, repo: 'o/r' }, review: { claims: true, ...review } },
    });
    const github = fakeGh({ body: claimsBody('The settings command says that save is broken.') });
    const tasks: RoleTask[] = [];
    let saved: Awaited<ReturnType<Tool['run']>> | undefined;
    const runtime: Runtime = {
      label: 'scripted',
      async run(task) {
        tasks.push(task);
        if (await classifyAll(task)) return { stop: 'done', steps: 1, costUsd: 0 };
        // A CLI app has no screen to tap.
        expect(task.tools.map((item) => item.name)).not.toContain('tap');
        await tool(task, 'start_claim').run({ claim: 'claim-1' });
        const ran = await tool(task, 'run_command').run({ command });
        expect(ran.content.find((item) => item.type === 'text')!.text).toContain('Exit code: 0');
        // Assertions are on the output of a command: this one is not a number.
        expect(
          (await tool(task, 'save_claim').run({ claim: 'claim-1', did: 'x', saw: 'y', exit_code: 'zero' })).isError,
        ).toBe(true);
        saved = await tool(task, 'save_claim').run({
          claim: 'claim-1',
          did: 'Printed the settings file.',
          saw: 'It says save is broken.',
          ...check,
        });
        await tool(task, 'finish').run({ summary: 'Ran the settings command.' });
        return { stop: 'done', steps: 3, costUsd: 0.5, summary: 'Ran the settings command.' };
      },
    };
    try {
      const result = await reviewPullRequest(f.root, config, 7, { gh: github.gh, createRuntime: () => runtime });
      return { review: result, tasks, github, saved: saved! };
    } finally {
      delete process.env.BUGPATROL_CLI_TOKEN;
    }
  };

  it('checks the output of a command on both builds with no model, and shows both terminal recordings', async () => {
    const f = await fixture();
    try {
      const { review, tasks, github } = await reviewCli(f, { exit_code: 0, output_includes: ['save is broken'] });
      // The explorer only: the exact checks give the verdict.
      expect(tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
      expect(review.claims).toMatchObject([
        {
          claim: { id: 'claim-1' },
          verdict: 'proven',
          evidence: 'assertion',
          steps: ['Run `cat settings.txt; echo "token {{BUGPATROL_CLI_TOKEN}}"`'],
          head: {
            ok: true,
            assertions: [
              { assertion: { kind: 'exit-code', value: 0 }, ok: true, actual: '0' },
              { assertion: { kind: 'output-includes', value: 'save is broken' }, ok: true },
            ],
          },
          base: {
            ok: true,
            assertions: [
              { assertion: { kind: 'exit-code', value: 0 }, ok: true },
              { assertion: { kind: 'output-includes', value: 'save is broken' }, ok: false },
            ],
          },
        },
      ]);
      const [finding] = review.claims!;
      for (const build of ['head', 'base'] as const) {
        const recording = finding![build]!.recording!;
        expect(recording.file).toBe(`.bugpatrol/runs/reviews/pr-7/claim-1/${build}.cast`);
        expect(recording.gif).toBe(`.bugpatrol/runs/reviews/pr-7/claim-1/${build}.gif`);
        const cast = await readFile(join(f.root, recording.file), 'utf8');
        expect(cast).toContain(build === 'head' ? 'save is broken' : 'save works');
        expect(cast).toContain('token {{BUGPATROL_CLI_TOKEN}}');
        expect(cast).not.toContain(SECRET);
        expect((await readFile(join(f.root, recording.gif!))).subarray(0, 6).toString()).toBe('GIF89a');
      }

      const sent = { body: github.sticky() };
      expect(sent!.body).toContain('Evidence: an exact check on both builds.');
      expect(sent!.body).toMatch(/<img src="[^"]+head\.gif\?raw=true" width="360">/);
      expect(sent!.body).toMatch(/<img src="[^"]+base\.gif\?raw=true" width="360">/);
      expect(sent!.body).toContain('Terminal recording</a>');
      expect(sent!.body).not.toContain('Full video');
      expect(sent!.body).toContain('| The output has "save is broken" | Failed | Passed |');
      expect(sent!.body).toContain('| The exit code is 0 | Passed | Passed |');
      expect(sent!.body).not.toContain(SECRET);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('fails a blocking check on an exact check that fails twice on the pull request build', async () => {
    const f = await fixture();
    try {
      const { review, tasks, github } = await reviewCli(
        f,
        { output_includes: ['save works'], output_excludes: ['broken'] },
        { block: true },
      );
      expect(tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
      expect(review.claims![0]).toMatchObject({
        verdict: 'not-proven',
        evidence: 'assertion',
        saw: 'The output lacks "save works", and the output has "broken".',
        again: { ok: true, assertions: [{ ok: false }, { ok: false }] },
      });
      expect(review.check).toMatchObject({ conclusion: 'failure' });
      const [check] = github.sent('POST', '/check-runs').map((call) => call.input as CheckRun);
      expect(check!.output.summary).toContain('an exact assertion');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('proves a same-behavior claim when the normalised outputs of both builds match, and shows the rules', async () => {
    const f = await fixture();
    try {
      // A time and a generated id that differ on every run, around output that both builds share.
      const command =
        "python3 -c \"import uuid, datetime; print('created', datetime.datetime.now(datetime.timezone.utc).isoformat(), 'id', uuid.uuid4())\"; echo listed 3 items";
      const { review, tasks, github } = await reviewCli(f, { same: true }, {}, command);
      expect(tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
      const [finding] = review.claims!;
      expect(finding).toMatchObject({
        verdict: 'proven',
        evidence: 'assertion',
        reason: 'The output of the 1 command is the same on both builds, once normalised.',
        head: {
          ok: true,
          outputs: [{ step: `$ ${command}`, text: expect.stringContaining('created <time> id <uuid>') }],
        },
        base: { ok: true },
      });
      expect(finding!.head!.outputs).toEqual(finding!.base!.outputs);
      expect(finding!.compared).toEqual({ rules: expect.arrayContaining(['ISO 8601 times become <time>']), parts: [] });
      const sent = { body: github.sticky() };
      expect(sent!.body).toContain('Evidence: an exact check on both builds.');
      expect(sent!.body).toContain('Normalised before the diff');
      expect(sent!.body).toContain('ISO 8601 times become &lt;time&gt;');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('gives not-proven to a same-behavior claim whose outputs differ, and shows the differing lines', async () => {
    const f = await fixture();
    try {
      const { review, github } = await reviewCli(f, { same: true }, {}, 'cat settings.txt');
      expect(review.claims![0]).toMatchObject({
        verdict: 'not-proven',
        evidence: 'assertion',
        reason: 'The output of 1 of the 1 command differs between the builds, once normalised.',
        saw: 'The output of `cat settings.txt` differs.',
        compared: { parts: [{ step: '$ cat settings.txt', diff: '- save works\n+ save is broken' }] },
      });
      const sent = { body: github.sticky() };
      expect(sent!.body).toContain('```diff\n- save works\n+ save is broken\n```');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('fails a blocking check on a same-behavior diff only when both builds repeat it', async () => {
    const f = await fixture();
    try {
      const { review } = await reviewCli(f, { same: true }, { block: true }, 'cat settings.txt');
      expect(review.claims![0]).toMatchObject({
        verdict: 'not-proven',
        evidence: 'assertion',
        again: { ok: true, outputs: [{ text: expect.stringContaining('save is broken') }] },
        againBase: { ok: true, outputs: [{ text: expect.stringContaining('save works') }] },
      });
      expect(review.sessions.againBaseReplay).toBeDefined();
      expect(review.check).toMatchObject({ conclusion: 'failure' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('makes a same-behavior diff that the second replay does not repeat untested', async () => {
    const f = await fixture();
    try {
      // Each run prints the number of runs before it, so no two replays print the same.
      const counter = JSON.stringify(join(f.root, 'runs.txt'));
      const { review } = await reviewCli(
        f,
        { same: true },
        { block: true },
        `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n + 1)) > ${counter}; echo run $n`,
      );
      expect(review.claims![0]).toMatchObject({
        verdict: 'untested',
        reason: 'Flaky replay: the outputs of the second replay differ from the first.',
      });
      expect(review.claims![0]!.evidence).toBeUndefined();
      expect(review.check).toMatchObject({ conclusion: 'neutral' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('makes a same-behavior diff that the base build does not repeat untested', async () => {
    const f = await fixture();
    try {
      // Only the base build counts its runs, so only its second replay prints another number.
      const counter = JSON.stringify(join(f.root, 'runs.txt'));
      const { review } = await reviewCli(
        f,
        { same: true },
        { block: true },
        `if grep -q works settings.txt; then n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n + 1)) > ${counter}; echo run $n; fi; cat settings.txt`,
      );
      expect(review.claims![0]).toMatchObject({
        verdict: 'untested',
        reason: 'Flaky replay: on the base build, the outputs of the second replay differ from the first.',
        again: { ok: true },
        againBase: { ok: true },
      });
      expect(review.check).toMatchObject({ conclusion: 'neutral' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('refuses a same-behavior claim that also has exact checks', async () => {
    const f = await fixture();
    try {
      const { saved, review } = await reviewCli(f, { same: true, exit_code: 0 });
      expect(saved.isError).toBe(true);
      expect(saved.content[0]).toMatchObject({ text: expect.stringContaining('same') });
      expect(review.claims![0]).toMatchObject({ verdict: 'untested' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('makes an exact check that gives another result on the second replay untested', async () => {
    const f = await fixture();
    try {
      // Each run exits with the number of runs before it: 1 on the first replay, 3 on the second.
      const counter = JSON.stringify(join(f.root, 'runs.txt'));
      const { review } = await reviewCli(
        f,
        { exit_code: 0 },
        { block: true },
        `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n + 1)) > ${counter}; exit $n`,
      );
      expect(review.claims![0]).toMatchObject({
        verdict: 'untested',
        reason: 'Flaky replay: the exact checks gave a different result.',
        head: { assertions: [{ ok: false, actual: '1' }] },
        again: { assertions: [{ ok: false, actual: '3' }] },
      });
      expect(review.check).toMatchObject({ conclusion: 'neutral' });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

describe('API claim', { timeout: 60_000 }, () => {
  const SECRET = 'api-secret-7c2e51';

  it('checks status and body on both builds with no model, and shows both HTTP transcripts as terminal recordings', async () => {
    const f = await fixture();
    // The API of each build: the pull request build answers 404 for a missing project, the base build 200.
    const server = createServer((request, response) => {
      const source = String(request.headers['x-source']);
      const fixed = readFileSync(join(source, 'settings.txt'), 'utf8').includes('broken');
      const token = String(request.headers.authorization).replace('Bearer ', '');
      response.writeHead(fixed ? 404 : 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(fixed ? { error: 'no such project', echo: token } : { id: 'missing', echo: token }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No API port');
    process.env.BUGPATROL_API_TOKEN = SECRET;
    try {
      const config = parseConfig({
        version: 1,
        app: {
          platform: 'api',
          source: 'source',
          secrets: ['BUGPATROL_API_TOKEN'],
          connect: {
            url: `http://127.0.0.1:${address.port}`,
            headers: { Authorization: 'Bearer {{BUGPATROL_API_TOKEN}}' },
          },
        },
        agents: { github: { enabled: true, repo: 'o/r' }, review: { claims: true } },
      });
      const github = fakeGh({ body: claimsBody('GET /projects/:id returns 404 for a missing project.') });
      const tasks: RoleTask[] = [];
      const runtime: Runtime = {
        label: 'scripted',
        async run(task) {
          tasks.push(task);
          if (await classifyAll(task)) return { stop: 'done', steps: 1, costUsd: 0 };
          await tool(task, 'start_claim').run({ claim: 'claim-1' });
          await tool(task, 'request').run({ method: 'GET', url: '/projects/missing' });
          expect(
            (await tool(task, 'save_claim').run({ claim: 'claim-1', did: 'x', saw: 'y', status: 'missing' })).isError,
          ).toBe(true);
          await tool(task, 'save_claim').run({
            claim: 'claim-1',
            did: 'Asked for a project that does not exist.',
            saw: 'The API answers 404.',
            status: 404,
            body_includes: ['no such project'],
          });
          await tool(task, 'finish').run({ summary: 'Asked for a missing project.' });
          return { stop: 'done', steps: 3, costUsd: 0.5, summary: 'Asked for a missing project.' };
        },
      };
      const review = await reviewPullRequest(f.root, config, 7, {
        gh: github.gh,
        createRuntime: () => runtime,
        // Tells the API which build sends the request. Headers stay out of the recording.
        createDriver: (config, vars, redact, source, contract) =>
          createDriver(
            {
              ...config,
              app: {
                ...config.app,
                connect: { ...config.app.connect, headers: { ...config.app.connect.headers, 'x-source': source! } },
              },
            },
            vars,
            redact,
            source,
            contract,
          ),
      });
      expect(tasks.map((task) => task.role)).toEqual(['judge', 'explorer']);
      expect(review.claims).toMatchObject([
        {
          verdict: 'proven',
          evidence: 'assertion',
          head: {
            ok: true,
            assertions: [
              { assertion: { kind: 'status', value: 404 }, ok: true, actual: '404' },
              { assertion: { kind: 'body-includes', value: 'no such project' }, ok: true },
            ],
          },
          base: {
            ok: true,
            assertions: [
              { assertion: { kind: 'status', value: 404 }, ok: false, actual: '200' },
              { assertion: { kind: 'body-includes', value: 'no such project' }, ok: false },
            ],
          },
        },
      ]);
      const [finding] = review.claims!;
      for (const build of ['head', 'base'] as const) {
        const recording = finding![build]!.recording!;
        expect(recording.file).toBe(`.bugpatrol/runs/reviews/pr-7/claim-1/${build}.cast`);
        expect(recording.gif).toBe(`.bugpatrol/runs/reviews/pr-7/claim-1/${build}.gif`);
        const cast = await readFile(join(f.root, recording.file), 'utf8');
        expect(cast).toContain('GET /projects/missing');
        expect(cast).toContain(build === 'head' ? '404' : '200');
        expect(cast).toContain('{{BUGPATROL_API_TOKEN}}');
        expect(cast).not.toContain(SECRET);
        expect((await readFile(join(f.root, recording.gif!))).subarray(0, 6).toString()).toBe('GIF89a');
      }
      const sent = { body: github.sticky() };
      expect(sent!.body).toContain('Evidence: an exact check on both builds.');
      expect(sent!.body).toContain('Terminal recording</a>');
      expect(sent!.body).toContain('| The status is 404 | Failed, the status is 200 | Passed |');
      expect(sent!.body).toContain('| The body has "no such project" | Failed | Passed |');
      expect(sent!.body).not.toContain(SECRET);
    } finally {
      delete process.env.BUGPATROL_API_TOKEN;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

describe('API same-behavior claim', { timeout: 60_000 }, () => {
  it('replays the same requests on both builds, and ignores generated ids, times and key order', async () => {
    const f = await fixture();
    // Both builds list the same projects, the pull request build with its keys in another order.
    const server = createServer((request, response) => {
      const head = readFileSync(join(String(request.headers['x-source']), 'settings.txt'), 'utf8').includes('broken');
      const page = { requestId: randomUUID(), at: new Date().toISOString(), items: ['alpha', 'beta'] };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(head ? { items: page.items, at: page.at, requestId: page.requestId } : page));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No API port');
    try {
      const config = parseConfig({
        version: 1,
        app: { platform: 'api', source: 'source', connect: { url: `http://127.0.0.1:${address.port}` } },
        agents: { github: { enabled: true, repo: 'o/r' }, review: { claims: true } },
      });
      const github = fakeGh({ body: claimsBody('The new pagination returns the same projects.') });
      const runtime: Runtime = {
        label: 'scripted',
        async run(task) {
          if (await classifyAll(task)) return { stop: 'done', steps: 1, costUsd: 0 };
          await tool(task, 'start_claim').run({ claim: 'claim-1' });
          await tool(task, 'request').run({ method: 'GET', url: '/projects?page=1' });
          await tool(task, 'save_claim').run({
            claim: 'claim-1',
            did: 'Listed the projects.',
            saw: 'Two.',
            same: true,
          });
          await tool(task, 'finish').run({ summary: 'Listed the projects.' });
          return { stop: 'done', steps: 3, costUsd: 0.5, summary: 'Listed the projects.' };
        },
      };
      const review = await reviewPullRequest(f.root, config, 7, {
        gh: github.gh,
        createRuntime: () => runtime,
        createDriver: (config, vars, redact, source, contract) =>
          createDriver(
            {
              ...config,
              app: { ...config.app, connect: { ...config.app.connect, headers: { 'x-source': source! } } },
            },
            vars,
            redact,
            source,
            contract,
          ),
      });
      expect(review.claims![0]).toMatchObject({
        verdict: 'proven',
        evidence: 'assertion',
        reason: 'The response of the 1 request is the same on both builds, once normalised.',
        head: { outputs: [{ step: 'GET /projects?page=1', text: expect.stringContaining('"requestId": "<uuid>"') }] },
        compared: { parts: [] },
      });
      expect(review.claims![0]!.head!.outputs).toEqual(review.claims![0]!.base!.outputs);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

describe('numbered diff', () => {
  it('numbers the lines of the new file, and lists the lines that take a comment', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,3 +10,3 @@ function a() {',
      ' keep',
      '-old',
      '+new',
      ' end',
      'diff --git a/gone.ts b/gone.ts',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
    ].join('\n');
    const { text, lines } = numberDiff(diff);
    expect(text.split('\n').slice(4, 8)).toEqual(['    10 keep', '-      old', '+   11 new', '    12 end']);
    expect([...lines.keys()]).toEqual(['src/a.ts']);
    expect([...lines.get('src/a.ts')!]).toEqual([10, 11, 12]);
  });
});

describe('review rendering', () => {
  const review: PrReview = {
    version: 1,
    pr: { number: 7, url: 'https://github.com/o/r/pull/7', title: 'Change settings' },
    head: 'aaaaaaa1111',
    base: 'bbbbbbb2222',
    baseRef: 'main',
    status: 'finished',
    startedAt: 'now',
    sessions: { explorer: 'ses_1', base: 'ses_2', judge: 'ses_3' },
    tested: 'Tested the settings screen.',
    costUsd: 0,
    findings: [
      {
        candidateId: 'can_1',
        screenId: 'settings',
        verdict: 'introduced',
        title: 'A minor problem',
        severity: 'minor',
        reason: 'Minor reason.',
        steps: ['Run the routine enter-app', 'Tap Save'],
        head: 'head.png',
        baseNote: 'Not reached on the base build. The screen is new.',
      },
      {
        candidateId: 'can_2',
        verdict: 'introduced',
        title: 'A critical problem',
        severity: 'critical',
        reason: 'Critical reason.',
        file: 'src/a.ts',
        line: 11,
        steps: [],
        head: 'head2.png',
        base: 'base2.png',
      },
      {
        candidateId: 'can_5',
        verdict: 'introduced',
        title: 'A problem on a line outside the diff',
        severity: 'major',
        reason: 'Major reason.',
        file: 'src/a.ts',
        line: 400,
        steps: [],
      },
      { candidateId: 'can_3', verdict: 'unclear', title: 'Unclear', severity: 'minor', reason: 'No base.', steps: [] },
      {
        candidateId: 'can_4',
        verdict: 'not-a-bug',
        title: 'Intended',
        severity: 'minor',
        reason: 'By design.',
        steps: [],
      },
    ],
  };
  const render = () =>
    renderReview(
      review,
      (path) => `https://img/${path}`,
      (file, line) => file === 'src/a.ts' && line === 11,
    );

  it('keeps a named marker and the unnamed marker apart, since GitHub matches them as substrings', () => {
    const named = renderReview(
      review,
      (path) => path,
      () => true,
      'cli',
    ).body;
    expect(named.startsWith('<!-- bugpatrol:review:cli -->')).toBe(true);
    expect(named).toContain('### Bugpatrol review: cli');
    expect(named).not.toContain(REVIEW_MARKER);
    expect(REVIEW_MARKER).not.toContain('<!-- bugpatrol:review:cli -->');
  });

  it('leads with the count and the commits, and lists each introduced problem, worst first', () => {
    const { body, comments } = render();
    expect(comments).toEqual([{ path: 'src/a.ts', line: 11, body: expect.stringContaining('**A critical problem**') }]);
    expect(comments[0]!.body).toContain(
      '| <img src="https://img/base2.png" width="360"> | <img src="https://img/head2.png" width="360"> |',
    );
    expect(body.startsWith(REVIEW_MARKER)).toBe(true);
    expect(body).toContain('**3 problems introduced** · tested `aaaaaaa` against `main` `bbbbbbb`');
    expect(body).toContain('#### Problems this pull request introduces (3)');
    const lines = [
      '**1. A critical problem** · critical · on `src/a.ts:11` (line comment)',
      // A line that the diff does not show would make GitHub refuse the review.
      '**2. A problem on a line outside the diff** · major · `src/a.ts:400`',
      '**3. A minor problem** · minor · screen `settings`',
    ];
    for (const line of lines) expect(body).toContain(line);
    expect(body.indexOf(lines[0]!)).toBeLessThan(body.indexOf(lines[1]!));
    expect(body.indexOf(lines[1]!)).toBeLessThan(body.indexOf(lines[2]!));
    // The line comment holds the details of a problem on its line; the body holds the others'.
    expect(body).not.toContain('Critical reason.');
    expect(body).toContain('Minor reason.');
    expect(body).toContain('| _Not reached on the base build. The screen is new._ | <img src="https://img/head.png"');
    expect(body).toContain('<details><summary>Screenshots and steps</summary>');
    expect(body).toContain('1. Run the routine enter-app\n2. Tap Save');
  });

  it('says the comparison is incomplete when a finding could not be compared, never that nothing was introduced', () => {
    const unclear = review.findings.filter((finding) => finding.verdict === 'unclear');
    const only = renderReview(
      { ...review, findings: unclear },
      (path) => path,
      () => false,
    ).body;
    expect(only).not.toContain('No problem introduced');
    expect(only).toContain('**Comparison incomplete** · tested `aaaaaaa` against `main` `bbbbbbb`');
    expect(only).toContain('> 1 finding could not be compared with the base build.');
    expect(only).toContain('| Unclear | minor | Could not compare | No base. |');

    const down = renderReview(
      {
        ...review,
        findings: unclear,
        baseError:
          'The base build did not run: InfrastructureError: Cannot fetch the spec http://127.0.0.1:18080/openapi.json',
      },
      (path) => path,
      () => false,
    ).body;
    expect(down).toContain('**Base unavailable** · tested `aaaaaaa` against `main` `bbbbbbb`');
    expect(down).toContain(
      '> The base build did not run: InfrastructureError: Cannot fetch the spec http://127.0.0.1:18080/openapi.json',
    );

    // Introduced problems still lead, and the incomplete comparison is said under them.
    const { body } = render();
    expect(body).toContain('**3 problems introduced** · tested');
    expect(body).toContain('> 1 finding could not be compared with the base build.');
  });

  it('shows an API capture as an http block under the table', () => {
    const exchange = (status: number) => ({
      request: { method: 'GET' as const, path: '/items/0', headers: {} },
      response: { status, headers: {}, contentType: null, body: '{}', bytes: 2 },
      latencyMs: 1,
      at: 'now',
    });
    const { comments } = renderReview(
      review,
      (path) => `https://img/${path}`,
      (file, line) => file === 'src/a.ts' && line === 11,
      undefined,
      new Map([
        ['base2.png', exchange(200)],
        ['head2.png', exchange(500)],
      ]),
    );
    expect(comments[0]!.body).toContain('| _The HTTP exchange is below._ | _The HTTP exchange is below._ |');
    expect(comments[0]!.body).toContain('Base `bbbbbbb`:\n\n```http\nGET /items/0\n\nHTTP 200 OK (1 ms)\n\n{}\n```');
    expect(comments[0]!.body).toContain('This pull request `aaaaaaa`:\n\n```http\nGET /items/0\n\nHTTP 500');
    expect(comments[0]!.body).not.toContain('<img');
  });

  it('says when nothing was introduced', () => {
    const { body } = renderReview(
      { ...review, findings: [] },
      (path) => path,
      () => true,
    );
    expect(body).toContain('**No problem introduced** · tested `aaaaaaa` against `main` `bbbbbbb`');
    expect(body).not.toContain('#### Problems');
  });

  it('folds the findings that are not from this pull request into one table', () => {
    const { body } = render();
    expect(body).toContain('<details><summary>Other findings (2): 1 could not compare · 1 not a bug</summary>');
    expect(body).toContain('| Finding | Severity | Verdict | Why |');
    expect(body).toContain('| Unclear | minor | Could not compare | No base. |');
    expect(body).toContain('| Intended | minor | Not a bug | By design. |');
  });

  it('lists what the explorer tested and did not reach, one line each', () => {
    const { body } = renderReview(
      {
        ...review,
        coverage: {
          tested: ['Save on the settings screen'],
          untested: [{ what: 'Settings on a narrow window', why: 'ran out of steps' }],
        },
      },
      (path) => path,
      () => true,
    );
    expect(body).toContain('#### Tested\n\n- Save on the settings screen');
    expect(body).toContain('#### Not tested\n\n- Settings on a narrow window: ran out of steps');
    const bare = renderReview(
      { ...review, coverage: { tested: [], untested: [{ what: 'Dark mode', why: '' }] } },
      (path) => path,
      () => true,
    ).body;
    expect(bare).toContain('#### Not tested\n\n- Dark mode');
    expect(bare).not.toContain('- Dark mode:');
    expect(body).not.toContain('Tested the settings screen.');
    // A review from before the explorer gave lines keeps its text.
    expect(render().body).toContain('#### Tested\n\nTested the settings screen.');
  });

  it('gives one hint for the next run, the one that would help most', () => {
    const hint = (extra: Partial<PrReview>) =>
      renderReview(
        { ...review, ...extra },
        (path) => path,
        () => true,
      ).body.match(/^> \*\*Next run:\*\* .*$/m)?.[0];
    expect(hint({ cutShort: { by: 'max-steps', limit: 15 }, files: { config: 'c' } })).toBe(
      "> **Next run:** The explorer used all 15 steps. Raise `agents.explorer.maxSteps`, or the Action's `steps` input.",
    );
    expect(hint({ cutShort: { by: 'timeout', limit: 20 * 60 * 1000 } })).toBe(
      '> **Next run:** The explorer used its 20 minutes. Raise `agents.explorer.timeoutMs`.',
    );
    expect(hint({ cutShort: { by: 'budget', limit: 0.5 } })).toBe(
      '> **Next run:** The explorer spent its $0.50 budget. Raise `agents.explorer.budgetUsd`.',
    );
    expect(hint({ files: { config: 'c' } })).toBe(
      '> **Next run:** Add `.bugpatrol/instructions.md`, an app guide that tells the explorer how to use the app.',
    );
    expect(hint({ files: { config: 'c', guide: 'g' } })).toBeUndefined();
  });

  it('puts the claims in a table, and opens the details of a claim that the pull request breaks', () => {
    const claim = (id: string, text: string) =>
      ({ id, text, platform: 'web', source: { kind: 'body' }, testable: true }) as const;
    const { body } = renderReview(
      {
        ...review,
        claims: [
          {
            claim: claim('claim-1', 'Dark mode persists'),
            verdict: 'proven',
            evidence: 'assertion',
            reason: 'Both checks pass.',
          },
          {
            claim: claim('claim-2', 'Rename works'),
            verdict: 'not-proven',
            evidence: 'replay',
            reason: 'The name stays.',
          },
          { claim: claim('claim-3', 'Loads faster'), verdict: 'untested', reason: 'Needs iOS.' },
        ],
      },
      (path) => path,
      () => true,
    );
    expect(body).toContain('#### Claims (3): 1 proven · 1 not proven · 1 untested');
    expect(body).toContain('| Claim | Verdict | Evidence |');
    expect(body).toContain('| Rename works | Not proven | replay |');
    expect(body).toContain('| Dark mode persists | Proven | exact check |');
    expect(body).toContain('| Loads faster | Untested: Needs iOS. | |');
    expect(body).toContain('<details open><summary>Not proven: Rename works</summary>');
    expect(body).toContain('<details><summary>Proven: Dark mode persists</summary>');
    expect(body).not.toContain('<summary>Loads faster');
  });

  it('says that the comment follows each push, and blocks nothing unless a check run does', () => {
    expect(render().body).toContain(
      '<sub>Updated on each push. Tests only what the diff can affect. Does not block the merge.</sub>',
    );
    const blocking = renderReview(
      { ...review, check: { conclusion: 'neutral', title: 't', summary: 's' } },
      (path) => path,
      () => true,
    ).body;
    expect(blocking).not.toContain('Does not block the merge.');
  });
});
