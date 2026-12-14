import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  type BugpatrolConfig,
  type Candidate,
  type FixProposal,
  type Issue,
  isSessionEligible,
  judgedRetests,
  paths,
  shortHash,
} from '@bugpatrol/core';
import { captureParts, evidenceParts, isExchangeFile, screenshotOf } from '../evidence.js';
import {
  createIssue,
  createPr,
  defaultGh,
  dismissByGitHub,
  ensureAssetsBranch,
  ensureLabels,
  findIssueByFingerprint,
  type Gh,
  ghReady,
  listFiled,
  reopenIssue,
  resolveRepo,
  uploadImage,
} from '../github.js';
import { buildPrTitle, isConventional, PR_TYPES, templateScope } from '../pr-title.js';
import { judgePublishSystem } from '../prompts.js';
import { buildReport } from '../report.js';
import { createRuntime as makeRuntime } from '../runtime/index.js';
import { AgentSession } from '../session.js';
import type { Tool } from '../types.js';
import { Vars } from '../vars.js';
import { lessonsFor, Workspace } from '../workspace.js';

/** `unpublished`: the run had the item and ended without publishing or skipping it. */
export type PublishOutcome = {
  issueId: string;
  kind: 'pr' | 'issue' | 'skipped' | 'unpublished' | 'deferred';
  url?: string;
  reason?: string;
};
type Item = { kind: 'pr' | 'issue'; issue: Issue; fix?: FixProposal };
type Deps = {
  gh?: Gh;
  createRuntime?: typeof makeRuntime;
  onLog?: (message: string) => void;
  onSession?: (session?: AgentSession) => void;
  issueIds?: string[];
  dryRun?: boolean;
};
const rank = { cosmetic: 0, minor: 1, major: 2, critical: 3 };

/**
 * A fix becomes a PR only when the retest proves it, or when no retest can
 * judge it (the retest is off, or the issue has no flow to replay). An
 * unclear or not-fixed fix stays in the dashboard.
 */
function publishable(fix: FixProposal): boolean {
  return fix.status === 'verified' || (fix.status === 'proposed' && !judgedRetests(fix.retests).length);
}
/** A PR item's linked GitHub issue is its own report: never a duplicate, and the PR closes it. */
const ownIssue = (item: Item) => (item.kind === 'pr' ? item.issue.github?.number : undefined);
const ownIssueNote = (item: Item) =>
  ownIssue(item) ? `This item's own GitHub issue is #${ownIssue(item)}. It is not a duplicate; this PR closes it.` : '';
const citesOwnIssue = (item: Item, text: string) =>
  ownIssue(item) !== undefined && new RegExp(`#${ownIssue(item)}\\b`).test(text);
/** A stored skip that cites the item's own issue was a false duplicate, so it does not hold the item back. */
const skipHolds = (item: Item, skip: Issue['publishSkipped']) =>
  item.issue.kind !== 'friction' && skip !== undefined && !citesOwnIssue(item, skip.reason);
const result = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });
const schema = (properties: Record<string, unknown> = {}, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const string = { type: 'string' };

async function candidatesFor(workspace: Workspace, issue: Issue): Promise<Candidate[]> {
  const ids = new Set(issue.candidateIds);
  if (!ids.size) return [];
  const found = new Map<string, Candidate>();
  for (const session of await workspace.listSessions(Infinity)) {
    if (!isSessionEligible(session)) continue;
    for (const candidate of await workspace.readCandidates(session.id))
      if (ids.has(candidate.id)) found.set(candidate.id, candidate);
    if (found.size === ids.size) break;
  }
  return issue.candidateIds.flatMap((id) => found.get(id) ?? []);
}

/** A local regression of an issue that GitHub closed as completed. */
const reopens = (issue: Issue) =>
  Boolean(issue.regression) &&
  issue.github?.state === 'closed' &&
  issue.github.stateReason !== 'not_planned' &&
  !['fixed', 'dismissed'].includes(issue.status);

/**
 * Runs before the judge writes a title. An issue that GitHub already has,
 * found by its fingerprint marker, is linked and not filed again. A closed
 * issue as not planned stays a dismissal. An issue closed in another way
 * fails again, so it reopens with a comment. Returns the ids that it handled:
 * a failed lookup also counts, so the item waits for the next run and is not
 * filed two times.
 */
async function reuseFiled(
  gh: Gh,
  repo: string,
  workspace: Workspace,
  issues: Issue[],
  outcomes: PublishOutcome[],
  onLog?: (message: string) => void,
): Promise<Set<string>> {
  const handled = new Set<string>();
  for (const issue of issues) {
    handled.add(issue.id);
    try {
      let found = issue.github
        ? { ...issue.github, stateReason: issue.github.stateReason ?? null }
        : await findIssueByFingerprint(gh, repo, issue.markerKey ?? issue.fingerprint);
      // A stateless publisher may discover the collision only on GitHub.
      if (
        !issue.github &&
        issue.causeKey &&
        !issue.markerKey &&
        found &&
        'causeHash' in found &&
        found.causeHash !== shortHash(issue.causeKey)
      ) {
        issue.markerKey = shortHash(`${issue.fingerprint}:${issue.causeKey}`);
        await workspace.saveIssue(issue);
        found = await findIssueByFingerprint(gh, repo, issue.markerKey);
      }
      // Another checkout may have judged the causes in the opposite order.
      if (!found && issue.markerKey && issue.causeKey) {
        const original = await findIssueByFingerprint(gh, repo, issue.fingerprint);
        if (original?.causeHash === shortHash(issue.causeKey)) {
          issue.markerKey = undefined;
          found = original;
        }
      }
      if (!found) {
        handled.delete(issue.id);
        continue;
      }
      const at = new Date().toISOString();
      const link = { number: found.number, url: found.url, at: issue.github?.at ?? at, checkedAt: at };
      if (found.state === 'closed' && found.stateReason === 'not_planned') {
        issue.github = { ...link, state: 'closed', stateReason: 'not_planned' };
        await dismissByGitHub(workspace, issue, at);
        outcomes.push({ issueId: issue.id, kind: 'skipped', reason: `#${found.number} was closed as not planned` });
      } else {
        if (found.state === 'closed')
          await reopenIssue(
            gh,
            repo,
            found.number,
            `Bugpatrol saw this failure again on ${at.slice(0, 10)}, so it reopened this issue.`,
          );
        issue.github = {
          ...link,
          state: 'open',
          stateReason: found.state === 'closed' ? 'reopened' : found.stateReason,
        };
        issue.status = 'filed';
        outcomes.push({
          issueId: issue.id,
          kind: 'issue',
          url: found.url,
          reason: found.state === 'closed' ? `reopened #${found.number}` : `already filed as #${found.number}`,
        });
      }
      await workspace.saveIssue(issue);
    } catch (error) {
      outcomes.push({
        issueId: issue.id,
        kind: 'deferred',
        reason: `GitHub fingerprint lookup or update failed: ${String(error)}`,
      });
      onLog?.(`GitHub lookup of ${issue.id} failed, so it waits for the next run: ${String(error)}`);
    }
  }
  return handled;
}

/**
 * A false skip can outlive its cause: a person may have shipped the fix by hand,
 * in a PR that Bugpatrol does not track. The skip stands when the item's own
 * issue is closed or an open PR will close it. A failed lookup also keeps the
 * skip, and the next run asks again, so a PR is never opened twice.
 */
async function recheckFalseSkips(
  gh: Gh,
  repo: string,
  items: Item[],
  outcomes: PublishOutcome[],
  onLog?: (message: string) => void,
): Promise<Item[]> {
  const kept: Item[] = [];
  for (const item of items) {
    const own = ownIssue(item);
    if (!item.issue.publishSkipped || own === undefined) {
      kept.push(item);
      continue;
    }
    try {
      const { state, closedByPullRequestsReferences: prs = [] } = JSON.parse(
        await gh(['issue', 'view', String(own), '--repo', repo, '--json', 'state,closedByPullRequestsReferences']),
      ) as { state?: string; closedByPullRequestsReferences?: { number: number }[] };
      if (state === 'CLOSED' || prs.length) {
        onLog?.(
          `${item.issue.id} stays skipped: #${own} is ${prs.length ? `closed by PR #${prs[0]!.number}` : 'closed'}.`,
        );
        continue;
      }
      kept.push(item);
    } catch (error) {
      outcomes.push({
        issueId: item.issue.id,
        kind: 'deferred',
        reason: `GitHub issue lookup failed: ${String(error)}`,
      });
      onLog?.(`GitHub lookup of #${own} failed, so ${item.issue.id} waits for the next run: ${String(error)}`);
    }
  }
  return kept;
}

export async function runPublisher(root: string, config: BugpatrolConfig, deps: Deps = {}): Promise<PublishOutcome[]> {
  if (!config.agents.github.enabled && !deps.dryRun) return [];
  const workspace = new Workspace(root, config.profile);
  const gh = deps.gh ?? defaultGh;
  const issuesOnly = config.agents.github.pullRequests === 'off';
  const fixes = new Map((issuesOnly ? [] : await workspace.listFixes()).map((fix) => [fix.issueId, fix]));
  const issues = (await workspace.listIssues()).filter((issue) => !deps.issueIds || deps.issueIds.includes(issue.id));
  let items: Item[] = issues.flatMap((issue): Item[] => {
    // A fixed issue was resolved, possibly by another PR, so neither a PR nor an issue is owed.
    if (issue.status === 'dismissed' || issue.status === 'fixed' || issue.fixRejected) return [];
    // Bugpatrol opens no PR for an external fix; for publish, the issue has no fix of its own.
    const found = issue.kind === 'friction' ? undefined : fixes.get(issue.id);
    const fix = found?.external ? undefined : found;
    if (fix?.status === 'rejected') return [];
    if (fix && !fix.pr && publishable(fix)) {
      const item: Item = { kind: 'pr', issue, fix };
      return skipHolds(item, issue.publishSkipped) ? [] : [item];
    }
    if (issue.kind !== 'friction' && issue.publishSkipped) return [];
    if (
      !issue.github &&
      rank[issue.severity] >=
        rank[
          issue.kind === 'friction' ? config.agents.github.frictionMinSeverity : config.agents.github.issueMinSeverity
        ] &&
      (!fix || ['declined', 'failed'].includes(fix.status))
    )
      return [{ kind: 'issue' as const, issue, fix }];
    return [];
  });
  const regressions = deps.dryRun ? [] : issues.filter(reopens);
  if (!items.length && !regressions.length) return [];
  const outcomes: PublishOutcome[] = [];
  let resolved: Awaited<ReturnType<typeof resolveRepo>> | undefined;
  if (!deps.dryRun) {
    const ready = await ghReady(gh, config, resolve(root, config.app.source));
    if (!ready.ok) {
      const record = await workspace.startSession('judge');
      await workspace.endSession(record.id, { summary: ready.reason });
      deps.onLog?.(ready.reason);
      return [...regressions, ...items.map((item) => item.issue)].map((issue) => ({
        issueId: issue.id,
        kind: 'deferred',
        reason: ready.reason,
      }));
    }
    resolved = { repo: ready.repo, defaultBranch: ready.defaultBranch };
    const handled = await reuseFiled(
      gh,
      resolved.repo,
      workspace,
      [...regressions, ...items.filter((item) => item.kind === 'issue').map((item) => item.issue)],
      outcomes,
      deps.onLog,
    );
    items = await recheckFalseSkips(
      gh,
      resolved.repo,
      items.filter((item) => item.kind === 'pr' || !handled.has(item.issue.id)),
      outcomes,
      deps.onLog,
    );
    if (!items.length) return outcomes;
  }

  const vars = new Vars(config.app.secrets);
  const record = await workspace.startSession('judge');
  const session = new AgentSession(root, config, vars, record.id, 'judge', undefined, deps.onLog);
  deps.onSession?.(session);
  const done = new Set<string>();
  const runtime = (deps.createRuntime ?? makeRuntime)(config.agents.judge.use);
  let steps = 0;
  let costUsd = 0;
  let status: 'finished' | 'failed' = 'finished';
  let ending = 'finished without publishing or skipping it';
  const publishErrors = new Map<string, string>();
  let assetsReady = false;
  const labelsReady = new Set<string>();
  const labelsFor = (issue: Issue) =>
    issue.kind === 'friction'
      ? [...new Set([...config.agents.github.labels, config.agents.github.frictionLabel])]
      : config.agents.github.labels;
  const get = (id: string) => items.find((item) => item.issue.id === id && !done.has(id));
  const pathsFor = (item: Item, candidates: Candidate[]) =>
    new Set(
      [
        screenshotOf(item.issue.evidence.capture),
        ...(item.issue.screenshots ?? []),
        ...candidates.map((candidate) => screenshotOf(candidate.evidence.capture)),
        ...(item.fix?.retests ?? []).flatMap((retest) => [
          retest.before,
          retest.after,
          ...(retest.captures ?? []).flatMap((shot) => [shot.before, shot.after]),
        ]),
      ].filter((path): path is string => Boolean(path)),
    );
  const defaultScope = config.agents.github.prScope ?? templateScope(config.agents.fixer.commitMessage);
  // The repo's own recent titles teach the judge its types and scopes.
  let recentTitles: string[] = [];
  let filed: string[] = [];
  if (resolved && !issuesOnly) {
    try {
      recentTitles = (
        await gh([
          'pr',
          'list',
          '--repo',
          resolved.repo,
          '--state',
          'merged',
          '--limit',
          '25',
          '--json',
          'title',
          '-q',
          '.[].title',
        ])
      )
        .split('\n')
        .filter(isConventional)
        .slice(0, 10);
    } catch {
      /* Style hints are optional. */
    }
  }
  if (resolved) {
    try {
      filed = await listFiled(gh, resolved.repo, config);
    } catch {
      /* Without the list, the judge compares only the local items. */
    }
  }
  try {
    await session.activity(`Publishing ${items.length} item(s)`, 0, runtime.label);
    session.emit({ kind: 'session-start', summary: `Publishing ${items.length} item(s) to GitHub` });
    const tools: Tool[] = [
      {
        name: 'list_items',
        description: 'List issues ready to publish.',
        inputSchema: schema(),
        async run() {
          const list = items
            .filter((item) => !done.has(item.issue.id))
            .map((item) =>
              `${item.issue.id} [${item.issue.kind === 'friction' ? 'friction' : item.kind}, ${item.issue.severity}, fix: ${item.fix?.status ?? 'none'}, retest: ${item.fix?.retests?.at(-1)?.outcome ?? 'none'}]: ${item.issue.title}${item.issue.causeKey ? ` (cause ${item.issue.causeKey})` : ''} ${ownIssueNote(item)}`.trimEnd(),
            )
            .join('\n');
          const style = recentTitles.length
            ? `\n\nRECENT MERGED PR TITLES IN THIS REPO (use the same types and scopes)\n${recentTitles.map((t) => `- ${t}`).join('\n')}`
            : '';
          const scope = defaultScope ? `\nDefault PR scope: ${defaultScope}` : '';
          const github = filed.length ? `\n\nALREADY ON GITHUB (from every Bugpatrol run)\n${filed.join('\n')}` : '';
          return result(vars.redact(`${list}${scope}${github}${style}`) as string);
        },
      },
      {
        name: 'view_item',
        description: 'Review an item and its evidence, including screenshots, crash diagnostics and HTTP exchanges.',
        inputSchema: schema({ issue_id: string }, ['issue_id']),
        async run(input) {
          const item = get(String(input.issue_id));
          if (!item) return result('Unknown or already handled issue.', true);
          const candidates = await candidatesFor(workspace, item.issue);
          const last = item.fix?.retests?.at(-1);
          const text = `${item.issue.title}\n${item.issue.body}\nJudgement: ${item.issue.judgement.reason}\nFix: ${item.fix?.summary ?? '(none)'}\nDiff: ${item.fix?.diffStat ?? '(none)'}\nRetest: ${last?.outcome ?? 'none'} — ${last?.reason ?? ''}\n${ownIssueNote(item)}`;
          const before = [...pathsFor({ ...item, fix: undefined }, candidates)].slice(0, 4);
          const after = (last?.captures?.length ? last.captures.map((shot) => shot.after) : [last?.after])
            .filter((path): path is string => Boolean(path))
            .slice(0, 4);
          const content: Awaited<ReturnType<Tool['run']>>['content'] = [
            { type: 'text', text: vars.redact(text) as string },
          ];
          const { capture } = item.issue.evidence;
          if (capture.kind !== 'image') content.push(...(await evidenceParts(root, capture)));
          for (const path of [...before, ...after]) content.push(...(await captureParts(root, path)));
          return { content };
        },
      },
      {
        name: 'publish',
        description: 'Publish the reviewed item with a short team summary.',
        inputSchema: schema(
          {
            issue_id: string,
            title: {
              type: 'string',
              description:
                'For an issue: the user-visible problem. For a PR: the description part only, e.g. "expand the sidebar in a narrow window".',
            },
            type: { type: 'string', enum: [...PR_TYPES], description: 'PR only: the Conventional Commits type.' },
            scope: {
              type: 'string',
              description: 'PR only, optional: the scope, e.g. app. Use a scope that the repo uses.',
            },
            summary: string,
          },
          ['issue_id', 'title', 'summary'],
        ),
        async run(input) {
          const item = get(String(input.issue_id));
          if (!item) return result('Unknown or already handled issue.', true);
          let title = (vars.redact(String(input.title ?? '')) as string).trim();
          const summary = String(input.summary ?? '').trim();
          if (!summary) return result('The summary is missing.', true);
          if (item.kind === 'pr') {
            if (!input.type) return result(`A PR needs a type: one of ${PR_TYPES.join(', ')}.`, true);
            const built = buildPrTitle({
              type: String(input.type),
              scope: input.scope ? String(input.scope) : defaultScope,
              description: title,
            });
            if (!built.ok) return result(built.reason, true);
            title = built.title;
          } else if (!title || title.length > 80) {
            // The length in the error lets the model cut the title in one retry.
            return result(`The title has ${title.length} characters; the limit is 80. Write a shorter title.`, true);
          }
          try {
            const latestIssue = await workspace.readIssue(item.issue.id);
            const latestFix = item.fix && (await workspace.readFix(item.fix.id));
            if (
              !latestIssue ||
              latestIssue.status === 'dismissed' ||
              skipHolds(item, latestIssue.publishSkipped) ||
              latestIssue.fixRejected ||
              latestFix?.status === 'rejected' ||
              (item.kind === 'issue' && latestIssue.github) ||
              (item.kind === 'pr' && (!latestFix || latestFix.pr))
            )
              return result('This item was dismissed or already handled.', true);
            Object.assign(item.issue, latestIssue);
            if (item.fix && latestFix) Object.assign(item.fix, latestFix);
            const candidates = await candidatesFor(workspace, item.issue);
            const urls = new Map<string, string>();
            if (deps.dryRun) {
              for (const path of pathsFor(item, candidates)) urls.set(path, path);
            } else {
              resolved ??= await resolveRepo(gh, config, resolve(root, config.app.source));
              const images = [...pathsFor(item, candidates)].filter((file) => !isExchangeFile(file));
              if (images.length && !assetsReady) {
                await ensureAssetsBranch(gh, resolved.repo, config.agents.github.assetsBranch);
                assetsReady = true;
              }
              const labels = labelsFor(item.issue).filter((label) => !labelsReady.has(label));
              await ensureLabels(gh, resolved.repo, labels);
              for (const label of labels) labelsReady.add(label);
              // Exchanges and diagnostics are inline text.
              for (const path of images)
                urls.set(
                  path,
                  await uploadImage(
                    gh,
                    resolved.repo,
                    config.agents.github.assetsBranch,
                    resolve(root, path),
                    item.issue.id,
                  ),
                );
            }
            const body = buildReport({
              kind: item.kind,
              summary,
              issue: item.issue,
              candidates,
              fix: item.fix,
              imageUrl: (path) => urls.get(path),
              redact: (text) => vars.redact(text) as string,
              closes: item.kind === 'pr' ? item.issue.github?.number : undefined,
            });
            let url: string;
            if (deps.dryRun) {
              const dir = paths.publish(root, config.profile);
              await mkdir(dir, { recursive: true });
              url = join(dir, `${item.issue.id}.md`);
              await writeFile(url, body);
            } else if (item.kind === 'pr' && item.fix) {
              const opened = await createPr(gh, {
                repo: resolved!.repo,
                defaultBranch: resolved!.defaultBranch,
                title,
                body,
                labels: config.agents.github.labels,
                draft: config.agents.github.pullRequests === 'draft',
                fix: item.fix,
                issue: item.issue,
                commitMessage: title,
                memory: workspace,
              });
              url = opened.url;
              item.fix.pr = {
                ...opened,
                draft: config.agents.github.pullRequests === 'draft',
                at: new Date().toISOString(),
              };
              await workspace.saveFix(item.fix);
              if (item.issue.publishSkipped) {
                item.issue.publishSkipped = undefined;
                await workspace.saveIssue(item.issue);
              }
            } else {
              const opened = await createIssue(gh, {
                repo: resolved!.repo,
                title,
                body: item.issue.causeKey
                  ? `<!-- bugpatrol:cause=${shortHash(item.issue.causeKey)} -->\n${body}`
                  : body,
                labels: labelsFor(item.issue),
                fingerprint: item.issue.markerKey ?? item.issue.fingerprint,
              });
              url = opened.url;
              item.issue.github = { ...opened, at: new Date().toISOString() };
              item.issue.status = 'filed';
              await workspace.saveIssue(item.issue);
            }
            done.add(item.issue.id);
            outcomes.push({ issueId: item.issue.id, kind: item.kind, url });
            session.emit({
              kind: 'issue',
              summary: deps.dryRun
                ? `Drafted ${item.kind}: ${title}`
                : `Opened ${item.kind === 'pr' ? 'PR' : 'GitHub issue'} #${url.split('/').at(-1)}: ${title}`,
              output: url,
            });
            return result(url);
          } catch (error) {
            if (item.fix?.commit) await workspace.saveFix(item.fix);
            publishErrors.set(item.issue.id, String(error));
            return result(String(error), true);
          }
        },
      },
      {
        name: 'skip',
        description: 'Skip only when this is clearly not a product bug.',
        inputSchema: schema({ issue_id: string, reason: string }, ['issue_id', 'reason']),
        async run(input) {
          const item = get(String(input.issue_id));
          if (!item) return result('Unknown or already handled issue.', true);
          if (item.issue.kind === 'friction')
            return result('Publish this triaged friction even when the app works as designed.', true);
          const reason = String(input.reason ?? '').trim();
          if (!reason) return result('A reason is required.', true);
          if (citesOwnIssue(item, reason)) return result(`${ownIssueNote(item)} Publish it instead of skipping.`, true);
          const latest = await workspace.readIssue(item.issue.id);
          if (!latest || latest.status === 'dismissed' || skipHolds(item, latest.publishSkipped))
            return result('This item was dismissed or already handled.', true);
          Object.assign(item.issue, latest);
          item.issue.publishSkipped = { reason: vars.redact(reason) as string, at: new Date().toISOString() };
          if (!deps.dryRun) await workspace.saveIssue(item.issue);
          done.add(item.issue.id);
          outcomes.push({ issueId: item.issue.id, kind: 'skipped', reason });
          return result(`Skipped ${item.issue.id}: ${reason}`);
        },
      },
      {
        name: 'finish',
        description: 'Finish the publishing session.',
        inputSchema: schema({ summary: string }, ['summary']),
        async run(input) {
          return { ...result(String(input.summary ?? '')), done: true };
        },
      },
    ];
    const outcome = await runtime.run(
      {
        role: 'judge',
        sessionId: record.id,
        system:
          judgePublishSystem(lessonsFor(await workspace.readMemory(), 'judge')) +
          (items.some((item) => item.issue.causeKey)
            ? '\nCheck cause keys before deduplicating. Publish distinct causes even when titles match.'
            : '') +
          (items.some((item) => item.issue.kind === 'friction')
            ? '\nFriction items are already triaged. Publish each even when behaviour is intended. Never skip friction.'
            : ''),
        prompt: vars.redact(
          `${deps.dryRun ? 'DRY RUN: publish writes a local draft file, and nothing goes to GitHub. Say "drafted", not "published".\n' : ''}Review and publish these items:\n${items.map((item) => `${item.issue.id}: ${item.issue.title}`).join('\n')}`,
        ) as string,
        tools: tools.map((tool) => ({
          ...tool,
          async run(input) {
            if (session.cancelled) return result('Session cancelled.', true);
            return tool.run(input);
          },
        })),
        maxSteps: Math.max(config.agents.judge.maxSteps, 3 * items.length + 5),
        budgetUsd: config.agents.judge.budgetUsd,
        timeoutMs: config.agents.judge.timeoutMs,
      },
      session.emit,
    );
    steps = outcome.steps;
    costUsd = outcome.costUsd;
    if (outcome.stop !== 'done') ending = `stopped early (${outcome.stop})`;
  } catch (error) {
    status = 'failed';
    ending = `failed: ${String(error)}`;
    session.emit({ kind: 'error', summary: `GitHub publishing failed: ${String(error)}` });
    deps.onLog?.(`GitHub publishing failed: ${String(error)}`);
  } finally {
    const left = items.filter((item) => !done.has(item.issue.id));
    for (const { issue } of left) {
      if (session.cancelled) {
        outcomes.push({ issueId: issue.id, kind: 'deferred', reason: 'Publication interrupted' });
        continue;
      }
      const error = publishErrors.get(issue.id);
      outcomes.push({
        issueId: issue.id,
        kind: 'unpublished',
        reason: vars.redact(`The publisher ${ending}.${error ? ` Its publish failed: ${error}` : ''}`) as string,
      });
    }
    if (left.length) status = 'failed';
    const prs = outcomes.filter((item) => item.kind === 'pr').length;
    const issues = outcomes.filter((item) => item.kind === 'issue').length;
    const skipped = outcomes.filter((item) => item.kind === 'skipped').length;
    const summary = `${deps.dryRun ? 'Drafted' : 'Published'} ${prs} PR(s) and ${issues} issue(s); skipped ${skipped}${left.length ? `; ${left.length} left unpublished` : ''}`;
    await workspace.endSession(record.id, { summary, status, steps, costUsd });
    session.emit({ kind: 'session-end', summary });
    await session.idle(costUsd);
    deps.onSession?.();
  }
  return outcomes;
}
