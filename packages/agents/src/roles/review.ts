import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { unescape as decodeUrlComponent } from 'node:querystring';
import { promisify } from 'node:util';
import {
  type BugpatrolConfig,
  type Candidate,
  type Claim,
  type ClaimCheckRun,
  type ClaimFinding,
  ConfigError,
  InfrastructureError,
  type Platform,
  type PrReview,
  paths,
  type ReviewFinding,
  type ReviewVerdict,
  type Severity,
} from '@bugpatrol/core';
import { createEnvironment, type Driver, createDriver as makeDriver } from '@bugpatrol/drivers';
import { type Capabilities, detectCapabilities } from '../capabilities.js';
import { readExchanges, screenshotOf } from '../evidence.js';
import { defaultGh, ensureAssetsBranch, type Gh, ghReady, limitBody, uploadImage } from '../github.js';
import { type AppGuide, noGuide, readGuide } from '../guide.js';
import { deadServerReason, type ServerDown, startApp } from '../lifecycle.js';
import { withSessionLogs } from '../logs.js';
import { activePatrolPid, alive } from '../patrol.js';
import {
  explorerBaseSystem,
  explorerClaimsPart,
  explorerReviewPrompt,
  explorerReviewSystem,
  judgeClaimSectionSystem,
  judgeClaimsSystem,
  judgeReviewSystem,
} from '../prompts.js';
import {
  claimMedia,
  issueRef,
  lineReviewBody,
  numberDiff,
  renderReview,
  reviewMarker,
  SUPERSEDED_MARKER,
  short,
  supersededBody,
} from '../review-comment.js';
import { createRuntime as makeRuntime } from '../runtime/index.js';
import { AgentSession } from '../session.js';
import { explorerTools } from '../tools/explorer.js';
import type { Tool } from '../types.js';
import { Vars } from '../vars.js';
import { lessonsFor, Workspace } from '../workspace.js';
import { pickBenches, runBenches } from './benches.js';
import { afterParts, beforeParts, type CaptureTarget, captureTargets, targetLines } from './capture.js';
import { ClaimBudget, claimJudge } from './claim-judge.js';
import { type ClaimFlow, checkClaims, claimCheckRun, claimTools, replayDisproofs, reproClaims } from './claims.js';
import { stopOnCancellation } from './explorer.js';
import { linkEnvFiles, stepWords } from './fixer.js';
import { overlayBugpatrol } from './overlay.js';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await exec('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
const schema = (properties: Record<string, unknown> = {}, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const string = { type: 'string' };
const response = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
const checkName = (name?: string) => (name ? `Bugpatrol claim check (${name})` : 'Bugpatrol claim check');

/** A lockfile diff is long and says nothing about a screen. */
const DIFF_PATHS = ['.', ':(exclude,glob)**/*.lock', ':(exclude,glob)**/*-lock.*', ':(exclude,glob)**/*.lockb'];
const DIFF_LIMIT = 40_000;
/** An issue that the pull request closes is context for the claims, and a long one would crowd out the diff. */
const ISSUE_LIMIT = 4_000;
const MB = 1024 * 1024;
/** GitHub serves a larger file from the assets branch as a download, not as media (spike #58). */
const UPLOAD_LIMIT = 10 * MB;
const PLATFORMS: Platform[] = ['web', 'electron', 'ios', 'android', 'api', 'desktop', 'cli'];

/**
 * The explorer on a pull request build acts and reports, and writes nothing
 * else. A screen, a routine or a lesson from a build that may never merge
 * must not enter the map that the patrol keeps for the main branch.
 */
const REVIEW_TOOLS = new Set([
  'look',
  'tap',
  'tap_point',
  'type',
  'press',
  'scroll',
  'set_viewport',
  'back',
  'open',
  'wait',
  'request',
  'run_command',
  'start_session',
  'wait_for',
  'resize',
  'stop_session',
  'run_routine',
  'switch_window',
  'report_bug',
  'list_screens',
]);

/** A line of the review that a reader scans: one screen, flow, or reason. */
const COVERAGE_LINE = 140;

/** The review explorer's finish: what it tested, and what it did not reach and why, as lines of the review. */
function coverageFinish(keep: (coverage: NonNullable<PrReview['coverage']>) => void): Tool {
  const refuse = (message: string) => ({ ...response(message), isError: true });
  return {
    name: 'finish',
    description:
      'Finish with each screen or flow that you tested, and each one the change can affect that you did not reach, ' +
      `with why. One short line each, under ${COVERAGE_LINE} characters.`,
    inputSchema: schema(
      {
        tested: { type: 'array', items: string },
        untested: { type: 'array', items: schema({ what: string, why: string }, ['what', 'why']) },
      },
      ['tested', 'untested'],
    ),
    async run(input) {
      const tested = (Array.isArray(input.tested) ? input.tested : []).map((line) => String(line).trim());
      // Some models send "what: why" as one string instead of an object.
      const untested = (Array.isArray(input.untested) ? input.untested : []).map((item) => {
        if (typeof item === 'string') {
          const [what = '', ...why] = item.split(': ');
          return { what: what.trim(), why: why.join(': ').trim() };
        }
        const { what, why } = (item ?? {}) as { what?: unknown; why?: unknown };
        return { what: String(what ?? '').trim(), why: String(why ?? '').trim() };
      });
      if (tested.some((line) => !line) || untested.some((item) => !item.what))
        return refuse('Each line needs text: a screen or flow in tested, and what (with why) in untested.');
      if (!tested.length && !untested.length)
        return refuse('Name what you tested in tested, and what you did not reach in untested.');
      const long = [...tested, ...untested.flatMap((item) => [item.what, item.why])].find(
        (line) => line.length > COVERAGE_LINE,
      );
      if (long) return refuse(`Keep each line under ${COVERAGE_LINE} characters. Too long: ${long}`);
      keep({ tested, untested });
      const text = [
        tested.length ? `Tested: ${tested.join('; ')}.` : '',
        untested.length
          ? `Not reached: ${untested.map((item) => (item.why ? `${item.what} (${item.why})` : item.what)).join('; ')}.`
          : '',
      ];
      return { ...response(text.filter(Boolean).join(' ')), done: true };
    },
  };
}

export type ReviewOptions = {
  gh?: Gh;
  createDriver?: typeof makeDriver;
  createRuntime?: typeof makeRuntime;
  onLog?: (message: string) => void;
  onSession?: (session?: AgentSession) => void;
  /** Write the review to `.bugpatrol/runs/reviews/`, and send nothing to GitHub. */
  dryRun?: boolean;
  /** Test the pull request again, also when the last review tested the same commit. */
  force?: boolean;
  /** Run the code of a pull request from a fork. It runs on this machine with the app's secrets. */
  allowFork?: boolean;
  maxSteps?: number;
  /** Run the claim check for this review, also when `agents.review.claims` is off. */
  claims?: boolean;
  /** How long a replayed step waits for its target. */
  replayWindowMs?: number;
  /** Finds which platforms the machine can run. Tests stub it. */
  capabilities?: (platforms: Platform[]) => Promise<Capabilities>;
  /** The `--config` file that `config` came from, relative to the root. */
  configFile?: string;
};

type PullRequest = {
  number: number;
  url: string;
  title: string;
  body: string;
  baseRef: string;
  head: string;
  /** The merge base: the base branch as it was when the pull request left it. */
  base: string;
  files: string[];
  /** The diff, with the line number of the new file before each line. */
  diff: string;
  /** The lines of each file that the diff shows: a review comment can go on these only. */
  lines: Map<string, Set<number>>;
  /** Read for the claim check only. */
  commits: { commit: string; message: string }[];
  /** `repo` is set only for an issue of another repository than the pull request's. */
  issues: { number: number; repo?: string; title: string; body: string }[];
};

export type ReviewContext = {
  root: string;
  source: string;
  config: BugpatrolConfig;
  workspace: Workspace;
  repo: string;
  pr: PullRequest;
  opts: ReviewOptions;
  log: (message: string) => void;
  /** The limits of the claim check, across its sessions. */
  budget: ClaimBudget;
  /**
   * Names what this run owns: its head ref and its worktrees, so two reviews
   * of one pull request never touch each other's. The app's setup often names
   * its resources (a compose project) after the worktree path, so they differ too.
   */
  run: string;
};

const claimCheck = (ctx: Pick<ReviewContext, 'config' | 'opts'>) =>
  Boolean(ctx.opts.claims ?? ctx.config.agents.review.claims);
/** A check run that a deterministic disproof fails (ADR 0007). */
const blocking = (ctx: Pick<ReviewContext, 'config'>) => ctx.config.agents.review.block;

/** Holds the fetched pull request commit for the time of one review. */
const headRefOf = (number: number, run: string) => `refs/bugpatrol/pr-${number}-${run}`;

type PullRequestView = {
  title: string;
  body: string | null;
  url: string;
  baseRefName: string;
  isCrossRepository: boolean;
  headSha?: string;
  /** GitHub's closing links can refer to issues in another repository. */
  closingIssuesReferences?: { number?: number; url: string; repository: { name: string; owner: { login: string } } }[];
};

type ClosingIssueRef = { repo: string; number: number; authoritative: boolean };

const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CLOSING_KEYWORD = '(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)';

function errorSummary(error: unknown): string {
  return ((error as { stderr?: string }).stderr || String(error)).trim().split('\n')[0] ?? String(error);
}

function issueNumberFromRef(ref: { number?: number; url: string }): number | undefined {
  if (typeof ref.number === 'number' && Number.isInteger(ref.number) && ref.number > 0) return ref.number;
  const match = /\/issues\/(\d+)(?:$|[?#])/.exec(ref.url);
  return match ? Number(match[1]) : undefined;
}

function withHost(gh: Gh, host: string): Gh {
  return (args, opts) => {
    if (args[0] === 'api' && !args.includes('--hostname')) return gh([...args, '--hostname', host], opts);
    return gh(args, opts);
  };
}

type MarkdownContainer = { kind: 'quote' } | { kind: 'list'; indent: number; empty: boolean };

type LineCursor = { line: string; index: number; col: number; pendingSpaces: number };

const HTML_BLOCK_1_TO_6_RE =
  /^(?:<(?:pre|script|style|textarea)(?:$|[ \t>])|<!--|<\?|<![A-Za-z]|<!\[CDATA\[|<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:$|[ \t]|\/?>))/i;

function advanceSpaces(cursor: LineCursor, limit?: number): number {
  let consumed = 0;
  if (cursor.pendingSpaces > 0) {
    const take = limit === undefined ? cursor.pendingSpaces : Math.min(cursor.pendingSpaces, limit);
    cursor.pendingSpaces -= take;
    cursor.col += take;
    consumed += take;
    if (limit !== undefined && consumed >= limit) return consumed;
  }
  while (cursor.index < cursor.line.length) {
    const ch = cursor.line[cursor.index];
    if (ch === ' ') {
      if (limit !== undefined && consumed + 1 > limit) break;
      cursor.index++;
      cursor.col++;
      consumed++;
    } else if (ch === '\t') {
      const width = 4 - (cursor.col % 4);
      if (limit !== undefined && consumed + width > limit) {
        const take = limit - consumed;
        cursor.index++;
        cursor.col += take;
        cursor.pendingSpaces = width - take;
        consumed += take;
        break;
      }
      cursor.index++;
      cursor.col += width;
      consumed += width;
    } else {
      break;
    }
  }
  return consumed;
}

function peekSpaces(cursor: LineCursor): { spaces: number; nextIndex: number } {
  const probe: LineCursor = { ...cursor };
  const spaces = advanceSpaces(probe);
  return { spaces, nextIndex: probe.index };
}

function isRestBlank(cursor: LineCursor): boolean {
  const { nextIndex } = peekSpaces(cursor);
  return nextIndex >= cursor.line.length;
}

function parseFenceOpen(cursor: LineCursor): { char: string; length: number } | null {
  const { spaces, nextIndex } = peekSpaces(cursor);
  if (spaces > 3) return null;
  const open = /^(`{3,}|~{3,})(.*)$/.exec(cursor.line.slice(nextIndex));
  if (!open) return null;
  const marker = open[1]!;
  const info = open[2] ?? '';
  // Per CommonMark, backtick fence info strings cannot contain backticks.
  if (marker[0] === '`' && info.includes('`')) return null;
  return { char: marker[0]!, length: marker.length };
}

function isThematicBreak(cursor: LineCursor): boolean {
  const { spaces, nextIndex } = peekSpaces(cursor);
  if (spaces > 3) return false;
  return /^(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,}|_(?:[ \t]*_){2,})[ \t]*$/.test(cursor.line.slice(nextIndex));
}

function isAtxHeading(cursor: LineCursor): boolean {
  const { spaces, nextIndex } = peekSpaces(cursor);
  if (spaces > 3) return false;
  return /^#{1,6}(?:$|[ \t])/.test(cursor.line.slice(nextIndex));
}

function isSetextUnderline(cursor: LineCursor): boolean {
  const { spaces, nextIndex } = peekSpaces(cursor);
  if (spaces > 3) return false;
  return /^(?:=+|-+)[ \t]*$/.test(cursor.line.slice(nextIndex));
}

function startsHtmlBlock1To6(cursor: LineCursor): boolean {
  const { spaces, nextIndex } = peekSpaces(cursor);
  if (spaces > 3) return false;
  return HTML_BLOCK_1_TO_6_RE.test(cursor.line.slice(nextIndex));
}

function parseListMarker(
  cursor: LineCursor,
  interruptingParagraph: boolean,
): { spaces: number; marker: string; padding: number; blankAfter: boolean } | null {
  const { spaces, nextIndex } = peekSpaces(cursor);
  if (spaces > 3 || isThematicBreak(cursor)) return null;
  const match = /^([-+*]|\d{1,9}[.)])(?=$|[ \t])/.exec(cursor.line.slice(nextIndex));
  if (!match) return null;
  const marker = match[1]!;
  const probe: LineCursor = { ...cursor };
  advanceSpaces(probe);
  probe.index += marker.length;
  probe.col += marker.length;
  const after = peekSpaces(probe);
  const blankAfter = after.nextIndex >= probe.line.length;
  if (interruptingParagraph) {
    if (blankAfter) return null;
    if (marker.length > 1 && Number(marker.slice(0, -1)) !== 1) return null;
  }
  const padding = blankAfter || after.spaces >= 5 ? 1 : after.spaces;
  return { spaces, marker, padding, blankAfter };
}

function canInterruptParagraph(cursor: LineCursor): boolean {
  const { spaces, nextIndex } = peekSpaces(cursor);
  if (spaces > 3) return false;
  if (cursor.line[nextIndex] === '>') return true;
  if (parseFenceOpen(cursor)) return true;
  if (isAtxHeading(cursor)) return true;
  if (isThematicBreak(cursor)) return true;
  if (startsHtmlBlock1To6(cursor)) return true;
  return parseListMarker(cursor, true) !== null;
}

/**
 * Removes CommonMark fenced code blocks (including backtick/tilde fences,
 * longer fences containing shorter ones, unclosed fences, and fences nested
 * inside blockquotes and list items, including after lazy paragraph
 * continuations) so documented examples do not trigger fallback issue reads.
 */
function stripFencedCodeBlocks(text: string): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  const containers: MarkdownContainer[] = [];
  let fence: { char: string; length: number } | null = null;
  let inParagraph = false;

  for (const line of lines) {
    const cursor: LineCursor = { line, index: 0, col: 0, pendingSpaces: 0 };
    let matched = 0;
    for (const container of containers) {
      if (container.kind === 'quote') {
        const { spaces, nextIndex } = peekSpaces(cursor);
        if (spaces <= 3 && line[nextIndex] === '>') {
          advanceSpaces(cursor);
          cursor.index++;
          cursor.col++;
          if (line[cursor.index] === ' ' || line[cursor.index] === '\t') advanceSpaces(cursor, 1);
          matched++;
        } else {
          break;
        }
      } else if (isRestBlank(cursor)) {
        if (container.empty) break;
        matched++;
      } else {
        const { spaces } = peekSpaces(cursor);
        if (spaces >= container.indent) {
          advanceSpaces(cursor, container.indent);
          container.empty = false;
          matched++;
        } else {
          break;
        }
      }
    }

    if (fence) {
      if (matched === containers.length) {
        const { spaces, nextIndex } = peekSpaces(cursor);
        if (spaces <= 3) {
          const close = /^(`{3,}|~{3,})[ \t]*$/.exec(line.slice(nextIndex));
          if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = null;
        }
        continue;
      }
      // The enclosing blockquote or list item ended before a closing fence.
      fence = null;
    }

    if (matched < containers.length) {
      // CommonMark keeps open containers across a lazy paragraph continuation line.
      if (inParagraph && !isRestBlank(cursor) && !canInterruptParagraph(cursor)) {
        kept.push(line.slice(cursor.index));
        continue;
      }
      containers.length = matched;
      inParagraph = false;
    }

    if (isRestBlank(cursor)) {
      inParagraph = false;
      kept.push('');
      continue;
    }

    // A Setext heading underline closes the open paragraph (only when all containers matched).
    if (inParagraph && isSetextUnderline(cursor)) {
      inParagraph = false;
      kept.push(line.slice(cursor.index));
      continue;
    }

    // Open any new enclosing blockquotes or list items on this line.
    while (true) {
      const { spaces, nextIndex } = peekSpaces(cursor);
      if (spaces > 3) break;
      if (line[nextIndex] === '>') {
        advanceSpaces(cursor);
        cursor.index++;
        cursor.col++;
        if (line[cursor.index] === ' ' || line[cursor.index] === '\t') advanceSpaces(cursor, 1);
        containers.push({ kind: 'quote' });
        inParagraph = false;
        continue;
      }
      const list = parseListMarker(cursor, inParagraph);
      if (list) {
        advanceSpaces(cursor);
        cursor.index += list.marker.length;
        cursor.col += list.marker.length;
        if (!list.blankAfter) advanceSpaces(cursor, list.padding);
        containers.push({
          kind: 'list',
          indent: list.spaces + list.marker.length + list.padding,
          empty: list.blankAfter,
        });
        inParagraph = false;
        continue;
      }
      break;
    }

    if (isRestBlank(cursor)) {
      inParagraph = false;
      kept.push('');
      continue;
    }

    const openFence = parseFenceOpen(cursor);
    if (openFence) {
      fence = openFence;
      inParagraph = false;
      continue;
    }

    const { spaces } = peekSpaces(cursor);
    inParagraph = !(
      (!inParagraph && spaces >= 4) ||
      isAtxHeading(cursor) ||
      isThematicBreak(cursor) ||
      startsHtmlBlock1To6(cursor)
    );

    kept.push(line.slice(cursor.index));
  }
  return kept.join('\n');
}

/**
 * Extracts GitHub closing-keyword references from PR text and commit messages
 * when GraphQL `closingIssuesReferences` cannot be queried (for example, when
 * the GraphQL rate limit is exhausted).
 */
function parseClosingIssueRefs(repo: string, host: string, texts: string[]): ClosingIssueRef[] {
  const seen = new Set<string>();
  const refs: ClosingIssueRef[] = [];
  const add = (issueRepo: string, rawNumber: string) => {
    const number = Number(rawNumber);
    if (!Number.isInteger(number) || number <= 0) return;
    if (!GITHUB_REPO_RE.test(issueRepo) || issueRepo.includes('..')) return;
    const key = `${issueRepo.toLowerCase()}#${number}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ repo: issueRepo, number, authoritative: false });
  };
  const pattern = new RegExp(
    `\\b${CLOSING_KEYWORD}(?::[ \\t]*|[ \\t]+)(?:https?:\\/\\/([^/\\s]+)\\/([A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)\\/issues\\/(\\d+)|([A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)#(\\d+)|#(\\d+))\\b`,
    'gi',
  );
  for (const text of texts) {
    const cleaned = stripFencedCodeBlocks(text);
    for (const match of cleaned.matchAll(pattern)) {
      const [, urlHost, urlRepo, urlNum, crossRepo, crossNum, localNum] = match;
      if (urlHost && urlRepo && urlNum) {
        if (urlHost.toLowerCase() === host.toLowerCase()) add(urlRepo, urlNum);
      } else if (crossRepo && crossNum) {
        add(crossRepo, crossNum);
      } else if (localNum) {
        add(repo, localNum);
      }
    }
  }
  return refs;
}

async function readClosingIssueRefs(
  gh: Gh,
  repo: string,
  host: string,
  source: string,
  number: number,
  body: string,
  commits: { commit: string; message: string }[],
  log?: (message: string) => void,
): Promise<ClosingIssueRef[]> {
  const repoArg = `${host}/${repo}`;
  try {
    const data = JSON.parse(
      await gh(['pr', 'view', String(number), '--repo', repoArg, '--json', 'closingIssuesReferences'], {
        cwd: source,
        signal: AbortSignal.timeout(15_000),
      }),
    ) as { closingIssuesReferences?: PullRequestView['closingIssuesReferences'] };
    const refs: ClosingIssueRef[] = [];
    for (const ref of data.closingIssuesReferences ?? []) {
      const issueNumber = issueNumberFromRef(ref);
      if (!issueNumber) continue;
      refs.push({
        repo: `${ref.repository.owner.login}/${ref.repository.name}`,
        number: issueNumber,
        authoritative: true,
      });
    }
    return refs;
  } catch (error) {
    log?.(
      `Could not read closing issue links via GraphQL (${errorSummary(error)}); ` +
        'reading closing references from the pull request text over REST instead.',
    );
    return parseClosingIssueRefs(repo, host, [body, ...commits.map((commit) => commit.message)]);
  }
}

async function readPullRequestView(
  gh: Gh,
  repo: string,
  source: string,
  number: number,
  claims: boolean,
): Promise<PullRequestView> {
  const fields = `title,body,url,baseRefName,isCrossRepository,headRefOid${claims ? ',closingIssuesReferences' : ''}`;
  const { headRefOid, ...view } = JSON.parse(
    await gh(['pr', 'view', String(number), '--repo', repo, '--json', fields], { cwd: source }),
  ) as PullRequestView & { headRefOid: string };
  return { ...view, headSha: headRefOid };
}

async function reviewTarget(
  source: string,
  configuredRepo?: string,
): Promise<{ repo: string; host: string } | undefined> {
  // Read the configured URL before git applies any transport rewrite (for example, HTTPS to SSH).
  const origins = await git(source, 'config', '--get-all', 'remote.origin.url').catch(() => '');
  const origin = origins.split('\n')[0]!;
  const requestedRepo = (configuredRepo || process.env.GH_REPO)?.replace(/\/$/, '');
  const ssh = /^(?:(?<user>[^@/]+)@)?([^:/]+):([^/].*)$/.exec(origin);
  const url = URL.canParse(origin) ? new URL(origin) : undefined;
  const remote = ssh ? [origin, ssh[2]!, ssh[3]!] : url?.hostname && [origin, url.hostname, url.pathname.slice(1)];
  const remoteRepo = remote ? remote[2]!.replace(/\/$/, '').replace(/\.git$/, '') : undefined;
  if (!requestedRepo && (!remoteRepo || !/^[^/]+\/[^/]+$/.test(remoteRepo))) return undefined;
  const explicit = requestedRepo?.split('/');
  const originHost = remote ? remote[1] : undefined;
  const repo = explicit?.length === 3 ? explicit.slice(1).join('/') : (requestedRepo ?? remoteRepo!);
  if (!/^[^/]+\/[^/]+$/.test(repo)) throw new ConfigError('Expected a GitHub repository in [HOST/]OWNER/REPO format.');
  if (remoteRepo && remoteRepo.toLowerCase() !== repo.toLowerCase())
    throw new ConfigError(`GitHub repository ${repo} differs from origin ${remoteRepo}. Use a checkout of ${repo}.`);

  // Git keeps the SSH alias for transport. The API uses the effective hostname.
  const sshUrl = url?.protocol === 'ssh:' ? url : undefined;
  const sshUser = ssh?.groups?.user ?? (sshUrl && decodeUrlComponent(sshUrl.username));
  const sshPort = sshUrl?.port;
  const sshConfig =
    originHost && (ssh || sshUrl) && /^[a-z0-9_][a-z0-9_.-]*$/i.test(originHost)
      ? await exec(
          'ssh',
          ['-G', ...(sshUser ? ['-l', sshUser] : []), ...(sshPort ? ['-p', sshPort] : []), '--', originHost],
          { cwd: source, timeout: 2_000 },
        ).catch(() => undefined)
      : undefined;
  const effectiveHost = (/^hostname (\S+)$/m.exec(sshConfig?.stdout ?? '')?.[1] ?? originHost)?.toLowerCase();
  const apiHost = effectiveHost === 'ssh.github.com' ? 'github.com' : effectiveHost;
  const requestedHost = explicit?.length === 3 ? explicit[0]?.toLowerCase() : undefined;
  if (originHost && requestedHost && originHost.toLowerCase() !== requestedHost && apiHost !== requestedHost)
    throw new ConfigError(
      `GitHub host ${requestedHost} differs from origin ${originHost}. Use a checkout on ${requestedHost}.`,
    );
  return { repo, host: apiHost || requestedHost || process.env.GH_HOST || 'github.com' };
}

async function readPullRequestRest(
  gh: Gh,
  target: { repo: string; host: string },
  source: string,
  number: number,
): Promise<{ repo: string; view: PullRequestView }> {
  const { repo, host } = target;
  try {
    const pr = JSON.parse(
      await gh(['api', `repos/${repo}/pulls/${number}`, '--hostname', host], {
        cwd: source,
        signal: AbortSignal.timeout(15_000),
      }),
    ) as {
      title: string;
      body: string | null;
      html_url: string;
      base: { ref: string; repo: { id: number; full_name: string } };
      head: { sha: string; repo: { id: number } | null };
    };
    const responseHost = new URL(pr.html_url).hostname;
    if (
      pr.base.repo.full_name.toLowerCase() !== repo.toLowerCase() ||
      responseHost.toLowerCase() !== host.toLowerCase()
    )
      throw new ConfigError(`GitHub returned ${responseHost}/${pr.base.repo.full_name} instead of ${host}/${repo}.`);
    return {
      repo,
      view: {
        title: pr.title,
        body: pr.body,
        url: pr.html_url,
        baseRefName: pr.base.ref,
        isCrossRepository: pr.head.repo?.id !== pr.base.repo.id,
        headSha: pr.head.sha,
      },
    };
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new ConfigError('Review stopped: the gh CLI is not installed. Install it from https://cli.github.com');
    const detail = ((error as { stderr?: string }).stderr || String(error)).trim();
    throw new ConfigError(`Review stopped: gh cannot read PR #${number} in ${repo}: ${detail}`);
  }
}

async function loadPullRequest(
  gh: Gh,
  repo: string,
  source: string,
  number: number,
  view: PullRequestView,
  opts: { allowFork: boolean; claims: boolean; headRef: string; host?: string; log?: (message: string) => void },
): Promise<PullRequest> {
  if (view.isCrossRepository && !opts.allowFork)
    throw new ConfigError(
      `PR #${number} comes from a fork. A review runs its code on this machine, with the secrets of the app. ` +
        'Read the diff first. If you trust it, run the review again with --allow-fork.',
    );
  const { headRef } = opts;
  const baseRef = `refs/remotes/origin/${view.baseRefName}`;
  await git(
    source,
    'fetch',
    '-q',
    'origin',
    `+refs/pull/${number}/head:${headRef}`,
    `+refs/heads/${view.baseRefName}:${baseRef}`,
  );
  const head = await git(source, 'rev-parse', headRef);
  if (view.headSha && view.headSha !== head)
    throw new ConfigError(`PR #${number} changed before its head finished fetching. Run the review again.`);
  const base = await git(source, 'merge-base', head, baseRef);
  const files = (await git(source, 'diff', '--name-only', base, head)).split('\n').filter(Boolean);
  const diff = numberDiff(await git(source, 'diff', '--no-color', base, head, '--', ...DIFF_PATHS));
  const commits = opts.claims
    ? (await git(source, 'log', '--reverse', '--format=%H%n%B%x00', `${base}..${head}`))
        .split('\0')
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => {
          const [commit, ...message] = entry.split('\n');
          return { commit: commit!, message: message.join('\n').trim() };
        })
    : [];
  const host = opts.host ?? new URL(view.url).hostname;
  const closingRefs: ClosingIssueRef[] = !opts.claims
    ? []
    : view.closingIssuesReferences !== undefined
      ? view.closingIssuesReferences.flatMap((ref) => {
          const issueNumber = issueNumberFromRef(ref);
          return issueNumber
            ? [
                {
                  repo: `${ref.repository.owner.login}/${ref.repository.name}`,
                  number: issueNumber,
                  authoritative: true,
                },
              ]
            : [];
        })
      : await readClosingIssueRefs(gh, repo, host, source, number, view.body ?? '', commits, opts.log);
  const issues: PullRequest['issues'] = [];
  for (const ref of closingRefs) {
    try {
      const read = JSON.parse(
        await gh(['api', `repos/${ref.repo}/issues/${ref.number}`, '--hostname', host], {
          cwd: source,
          signal: AbortSignal.timeout(15_000),
        }),
      ) as {
        number: number;
        title: string;
        body: string | null;
        pull_request?: unknown;
      };
      if (read.pull_request) continue;
      issues.push({
        number: read.number,
        ...(ref.repo.toLowerCase() === repo.toLowerCase() ? {} : { repo: ref.repo }),
        title: read.title,
        body: (read.body ?? '').slice(0, ISSUE_LIMIT),
      });
    } catch (error) {
      if (ref.authoritative) throw error;
      opts.log?.(`Could not read referenced issue ${ref.repo}#${ref.number}: ${errorSummary(error)}`);
    }
  }
  return {
    number,
    url: view.url,
    title: view.title,
    body: view.body ?? '',
    baseRef: view.baseRefName,
    head,
    base,
    files,
    diff: diff.text.length > DIFF_LIMIT ? `${diff.text.slice(0, DIFF_LIMIT)}\n(cut: the diff is longer)` : diff.text,
    lines: diff.lines,
    commits,
    issues,
  };
}

/**
 * Checks out one commit of the pull request in its own worktree, prepared
 * like a build, and removes the worktree after. The checkout is detached and
 * has no work of a person in it, so the forced removal loses nothing.
 */
async function withWorktree<T>(
  ctx: ReviewContext,
  name: 'head' | 'base',
  commit: string,
  run: (worktree: string) => Promise<T>,
): Promise<T> {
  const { root, source, config } = ctx;
  const worktree = join(paths.worktrees(root, config.profile), `review-${ctx.pr.number}-${name}-${ctx.run}`);
  const remove = async () => {
    try {
      await lstat(worktree);
    } catch {
      return;
    }
    await git(source, 'worktree', 'remove', '--force', worktree);
  };
  await mkdir(paths.worktrees(root, config.profile), { recursive: true });
  await git(source, 'worktree', 'add', '-q', '--detach', worktree, commit);
  let restore = async () => {};
  try {
    await linkEnvFiles(source, worktree);
    restore = await overlayBugpatrol(root, source, worktree);
    const prepare = config.agents.fixer.retest.prepare;
    if (prepare) {
      ctx.log(`Preparing the ${name} worktree: ${prepare}`);
      await exec('/bin/sh', ['-c', prepare], { cwd: worktree, timeout: 600_000, maxBuffer: 4 * 1024 * 1024 });
    }
    return await run(worktree);
  } finally {
    try {
      await restore();
    } finally {
      await remove();
    }
  }
}

/**
 * Starts the app from one commit of the pull request, in its own worktree.
 * `serverDown` says whether the app's server stopped, and when.
 */
async function withBuild<T>(
  ctx: ReviewContext,
  name: 'head' | 'base',
  commit: string,
  run: (
    driver: Driver,
    vars: Vars,
    fresh: () => Promise<Driver>,
    serverDown: () => ServerDown | undefined,
  ) => Promise<T>,
): Promise<T> {
  const { root, config } = ctx;
  return withWorktree(ctx, name, commit, async (worktree) => {
    // Reuse a provisioned desktop across fresh() calls only when setup needs one.
    const environment = [...config.app.setup, ...config.app.teardown].some((step) => step.on === 'env')
      ? createEnvironment(config, { root })
      : undefined;
    let app: Awaited<ReturnType<typeof startApp>> | undefined;
    let driver: Driver | undefined;
    try {
      const vars = new Vars(config.app.secrets);
      await environment?.provision();
      app = await startApp(config.app, {
        environment,
        root,
        vars,
        emit: ctx.log,
        source: worktree,
        profile: config.profile,
        async saveSetupFailure(output) {
          const dir = paths.reviewDir(root, ctx.pr.number, config.profile);
          await mkdir(dir, { recursive: true });
          const file = join(dir, `setup-${name}.log`);
          const temporary = `${file}.${randomBytes(8).toString('hex')}`;
          try {
            await writeFile(temporary, output, { flag: 'wx', mode: 0o600 });
            await rename(temporary, file);
          } finally {
            await rm(temporary, { force: true });
          }
          return file;
        },
      });
      await environment?.afterSetup(app.captures);
      const connect = async () => {
        await driver?.close();
        driver = undefined;
        const next = (ctx.opts.createDriver ?? makeDriver)(
          config,
          vars.resolveStrict.bind(vars),
          (value) => vars.redact(value) as string,
          worktree,
          app?.contract,
          app?.writes,
          root,
          environment,
          vars.resolveDeclared.bind(vars),
        );
        driver = next;
        await next.connect();
        return next;
      };
      const started = app;
      return await run(await connect(), vars, connect, () => started.serverDown());
    } finally {
      try {
        await driver?.close();
      } finally {
        try {
          await app?.stop();
        } finally {
          await environment?.dispose();
        }
      }
    }
  });
}

/**
 * The explorer tests what the diff can affect on the pull request build. Each
 * report is a candidate. `down` is set when the app's server stopped during
 * the session.
 */
async function exploreHead(
  ctx: ReviewContext,
  review: PrReview,
  guide: AppGuide,
  claims: Claim[],
  flows: Map<string, ClaimFlow>,
): Promise<{ candidates: Candidate[]; down?: ServerDown }> {
  const { root, config, workspace, pr, opts } = ctx;
  return withBuild(ctx, 'head', pr.head, async (driver, vars, _fresh, serverDown) => {
    const record = await workspace.startSession('explorer');
    review.sessions.explorer = record.id;
    const session = new AgentSession(root, config, vars, record.id, 'explorer', driver, ctx.log);
    opts.onSession?.(session);
    const runtime = (opts.createRuntime ?? makeRuntime)(config.agents.explorer.use);
    const claimWork = claims.length ? claimTools(session, ctx, claims, flows, serverDown) : undefined;
    const maxSteps = opts.maxSteps ?? config.agents.explorer.maxSteps;
    await session.activity(`Reviewing PR #${pr.number}`, 0, runtime.label);
    session.emit({ kind: 'session-start', summary: `Reviewing PR #${pr.number}: ${pr.title}` });
    try {
      const outcome = await withSessionLogs(
        { config, root, vars, onLog: ctx.log, workspace, session: record },
        async () =>
          runtime.run(
            {
              role: 'explorer',
              sessionId: record.id,
              system: explorerReviewSystem(
                config.app.platform,
                guide.text ?? '',
                lessonsFor(await workspace.readMemory(), 'explorer'),
              ),
              prompt: [
                explorerReviewPrompt({
                  pr,
                  screens: (await workspace.readAppMap())?.screens ?? [],
                  routines: await workspace.listRoutines(),
                  placeholders: vars.names(),
                  maxSteps,
                }),
                ...(claims.length ? [explorerClaimsPart(claims)] : []),
              ].join('\n\n'),
              tools: [
                ...explorerTools(session, { replay: { save: false } }).filter((tool) => REVIEW_TOOLS.has(tool.name)),
                coverageFinish((coverage) => {
                  review.coverage = vars.redact(coverage) as typeof coverage;
                }),
                ...(claimWork?.tools ?? []),
              ].map((tool) => stopOnCancellation(session, claimWork ? claimWork.meter(tool) : tool)),
              maxSteps,
              budgetUsd: config.agents.explorer.budgetUsd,
              timeoutMs: config.agents.explorer.timeoutMs,
            },
            session.emit,
          ),
      );
      if (session.fatalInfrastructure) throw new InfrastructureError(session.fatalInfrastructure);
      // "No problem found" from an explorer that did not run would be a false review. One that ran out of
      // time after it tested something tested part of the change, as one that ran out of steps.
      if (outcome.stop === 'error' || (outcome.stop === 'timeout' && !outcome.steps))
        throw new InfrastructureError(
          `The explorer did not finish (${outcome.stop}): ${outcome.error ?? outcome.summary ?? 'no result'}`,
        );
      claimWork?.charge(outcome);
      const candidates = await workspace.readCandidates(record.id);
      review.costUsd += outcome.costUsd;
      const summary = outcome.summary?.trim();
      const cutShort = `The explorer stopped before it finished (${outcome.stop}), so it tested a part of the change only.`;
      if (outcome.stop === 'max-steps') review.cutShort = { by: 'max-steps', limit: maxSteps };
      if (outcome.stop === 'timeout') review.cutShort = { by: 'timeout', limit: config.agents.explorer.timeoutMs };
      if (outcome.stop === 'budget' && config.agents.explorer.budgetUsd !== undefined)
        review.cutShort = { by: 'budget', limit: config.agents.explorer.budgetUsd };
      review.tested =
        summary && (outcome.stop === 'done' || outcome.finished)
          ? (vars.redact(outcome.stop === 'done' ? summary : `${cutShort}\n\n${summary}`) as string)
          : cutShort;
      await workspace.endSession(record.id, {
        steps: outcome.steps,
        costUsd: outcome.costUsd,
        summary: review.tested,
        candidates: candidates.length,
      });
      session.emit({ kind: 'session-end', summary: `${candidates.length} candidate(s) on PR #${pr.number}` });
      await session.idle(outcome.costUsd);
      const down = serverDown();
      return { candidates, ...(down ? { down } : {}) };
    } catch (error) {
      await workspace.endSession(record.id, {
        status: 'failed',
        eligibility: 'quarantined',
        fatalInfrastructure: session.fatalInfrastructure,
        summary: String(error),
      });
      await session.idle();
      throw error;
    } finally {
      opts.onSession?.();
    }
  });
}

/**
 * Repeats the flow of each candidate on the merge base. A base build that
 * does not start is not the end of the review: the judge then decides from
 * the pull request build and the diff, and says what it could not compare.
 */
async function captureBase(
  ctx: ReviewContext,
  review: PrReview,
  guide: AppGuide,
  candidates: Candidate[],
): Promise<CaptureTarget[]> {
  const { root, config, workspace, pr, opts } = ctx;
  const targets: CaptureTarget[] = candidates.map((candidate) => ({
    capture: {
      screenId: candidate.screenId,
      routineId: candidate.evidence.routineId,
      before: screenshotOf(candidate.evidence.capture),
    },
    steps: candidate.evidence.steps ?? [],
    reported: candidate.evidence.capture,
  }));
  // `all`: a base screen captured before the failure is no evidence either.
  let failure: { reason: string; all: boolean } | undefined;
  try {
    await withBuild(ctx, 'base', pr.base, async (driver, vars, _fresh, serverDown) => {
      const record = await workspace.startSession('explorer');
      review.sessions.base = record.id;
      const session = new AgentSession(root, config, vars, record.id, 'explorer', driver, ctx.log);
      opts.onSession?.(session);
      const runtime = (opts.createRuntime ?? makeRuntime)(config.agents.explorer.use);
      const summary = `Repeating ${targets.length} flow(s) on the base of PR #${pr.number}`;
      await session.activity(summary, 0, runtime.label);
      session.emit({ kind: 'session-start', summary });
      let cost = 0;
      let steps = 0;
      try {
        const outcome = await captureTargets(session, runtime, targets, {
          replay: { save: false },
          system: explorerBaseSystem(
            config.app.platform,
            guide.text ?? '',
            lessonsFor(await workspace.readMemory(), 'explorer'),
          ),
          prompt: `Pull request #${pr.number}: ${pr.title}\nFindings:\n${candidates
            .map((candidate, index) => `${index + 1}. ${candidate.summary}`)
            .join('\n')}\nTargets:\n${targetLines(targets)}`,
        });
        cost = outcome.costUsd;
        steps = outcome.steps;
      } finally {
        review.costUsd += cost;
        const reached = targets.filter((target) => target.capture.reached).length;
        const done = `Reached ${reached} of ${targets.length} flow(s) on the base of PR #${pr.number}`;
        await workspace.endSession(record.id, {
          summary: done,
          steps,
          costUsd: cost,
          ...session.infrastructureFailure(),
        });
        if (session.fatalInfrastructure) failure = { reason: session.fatalInfrastructure, all: true };
        session.emit({ kind: 'session-end', summary: done });
        await session.idle(cost);
        opts.onSession?.();
        // No capture says when it was taken, so none of them shows the base build once its server stopped, even
        // when the capture run then threw.
        const down = serverDown();
        if (down)
          failure = {
            reason: `The base build's server stopped while Bugpatrol repeated the flows: ${down.reason}`,
            all: true,
          };
      }
    });
  } catch (error) {
    failure ??= { reason: `The base build did not run: ${String(error).split('\n')[0]}`, all: false };
  }
  if (failure) {
    ctx.log(failure.reason);
    review.baseError = new Vars(ctx.config.app.secrets).redact(failure.reason) as string;
    for (const target of targets)
      if (failure.all || !target.capture.after) {
        delete target.capture.after;
        target.capture.reached = false;
        target.capture.note = failure.reason;
      }
  }
  return targets;
}

/** The judge compares the two builds and gives each candidate a verdict. */
async function judgeFindings(
  ctx: ReviewContext,
  review: PrReview,
  candidates: Candidate[],
  targets: CaptureTarget[],
): Promise<ReviewFinding[]> {
  const { root, config, workspace, pr, opts } = ctx;
  const vars = new Vars(config.app.secrets);
  const record = await workspace.startSession('judge');
  review.sessions.judge = record.id;
  const session = new AgentSession(root, config, vars, record.id, 'judge', undefined, ctx.log);
  opts.onSession?.(session);
  const runtime = (opts.createRuntime ?? makeRuntime)(config.agents.judge.use);
  const baseNote = (index: number) => {
    const shot = targets[index]!.capture;
    return shot.reached ? (shot.note ?? '') : `Not reached on the base build. ${shot.note ?? ''}`.trim();
  };
  const verdicts = new Map<
    string,
    Pick<ReviewFinding, 'verdict' | 'title' | 'severity' | 'reason' | 'file' | 'line'>
  >();
  const tools: Tool[] = [
    {
      name: 'view_finding',
      description: 'View one finding: the report, then the pull request build and the base build screenshots.',
      inputSchema: schema({ id: string }, ['id']),
      async run(input) {
        const index = candidates.findIndex((candidate) => candidate.id === input.id);
        const candidate = candidates[index];
        if (!candidate) return { ...response('Unknown finding id'), isError: true };
        const head = await beforeParts(root, targets[index]!);
        const base = await afterParts(root, targets[index]!.capture);
        return {
          content: [
            {
              type: 'text',
              text: `${candidate.id} on ${candidate.screenId ?? 'unknown screen'}: ${candidate.summary}\n${candidate.detail ?? ''}\nPull request build${head.length ? ':' : ': no screenshot.'}`,
            },
            ...head,
            { type: 'text', text: `Base build${base.length ? ':' : ': no screenshot.'} ${baseNote(index)}` },
            ...base,
          ],
        };
      },
    },
    {
      name: 'classify',
      description:
        'Give one finding its verdict, with a title of at most 80 characters and a reason. For an introduced finding, ' +
        'add file and line when the diff shows the changed line that causes it.',
      inputSchema: schema(
        {
          id: string,
          verdict: { type: 'string', enum: ['introduced', 'pre-existing', 'not-a-bug', 'unclear'] },
          title: string,
          severity: { type: 'string', enum: ['cosmetic', 'minor', 'major', 'critical'] },
          reason: string,
          file: string,
          line: { type: 'integer', minimum: 1 },
        },
        ['id', 'verdict', 'title', 'severity', 'reason'],
      ),
      async run(input) {
        if (!candidates.some((candidate) => candidate.id === input.id))
          return { ...response('Unknown finding id'), isError: true };
        const title = String(input.title ?? '').trim();
        if (title.length > 80)
          return {
            ...response(`The title has ${title.length} characters; the limit is 80. Write a shorter title.`),
            isError: true,
          };
        const file = typeof input.file === 'string' && input.file ? input.file : undefined;
        const line = Number.isInteger(input.line) ? Number(input.line) : undefined;
        // GitHub refuses a whole review for one comment on a line that the diff does not show.
        if (file && !(line && pr.lines.get(file)?.has(line)))
          return {
            ...response(
              `The diff does not show line ${line ?? '(none)'} of ${file}. Use a path and a line number from the diff, or leave file and line out.`,
            ),
            isError: true,
          };
        verdicts.set(String(input.id), {
          verdict: input.verdict as ReviewVerdict,
          title,
          severity: input.severity as Severity,
          reason: String(input.reason ?? '').trim(),
          ...(file && input.verdict === 'introduced' ? { file, line } : {}),
        });
        const left = candidates.filter((candidate) => !verdicts.has(candidate.id)).map((candidate) => candidate.id);
        return response(`${input.id}: ${input.verdict}. ${left.length ? `Left: ${left.join(', ')}` : 'All decided.'}`);
      },
    },
    {
      name: 'finish',
      description: 'Finish with one sentence, when every finding has a verdict.',
      inputSchema: schema({ summary: string }, ['summary']),
      async run(input) {
        return { ...response(String(input.summary ?? '')), done: true };
      },
    },
  ];
  let cost = 0;
  let steps = 0;
  let status: 'finished' | 'failed' = 'finished';
  await session.activity(`Judging ${candidates.length} finding(s) on PR #${pr.number}`, 0, runtime.label);
  session.emit({ kind: 'session-start', summary: `Judging ${candidates.length} finding(s) on PR #${pr.number}` });
  try {
    const outcome = await runtime.run(
      {
        role: 'judge',
        sessionId: record.id,
        system: judgeReviewSystem(lessonsFor(await workspace.readMemory(), 'judge')),
        prompt: `PULL REQUEST #${pr.number}: ${pr.title}\n${pr.body.trim() || '(no description)'}\n\nDIFF (each line has its sign, then its line number in the new file)\n${pr.diff}\n\nFINDINGS\n${candidates
          .map(
            (candidate, index) =>
              `- ${candidate.id} [${candidate.severity}] on ${candidate.screenId ?? 'unknown screen'}: ${candidate.summary}. ` +
              `Base build: ${targets[index]!.capture.reached ? 'reached' : 'not reached'}.`,
          )
          .join('\n')}`,
        tools,
        maxSteps: Math.max(config.agents.judge.maxSteps, candidates.length * 2 + 10),
        budgetUsd: config.agents.judge.budgetUsd,
        timeoutMs: config.agents.judge.timeoutMs,
      },
      session.emit,
    );
    cost = outcome.costUsd;
    steps = outcome.steps;
  } catch (error) {
    status = 'failed';
    throw error;
  } finally {
    review.costUsd += cost;
    const count = [...verdicts.values()].filter((item) => item.verdict === 'introduced').length;
    const summary = `PR #${pr.number}: ${count} introduced problem(s) in ${candidates.length} finding(s)`;
    await workspace.endSession(record.id, { status, summary, steps, costUsd: cost });
    session.emit({ kind: 'session-end', summary });
    await session.idle(cost);
    opts.onSession?.();
  }
  return candidates.map((candidate, index) => ({
    ...unclearFinding(candidate, 'The judge gave no verdict.'),
    ...verdicts.get(candidate.id),
    base: targets[index]!.capture.after,
    baseNote: baseNote(index) || undefined,
  }));
}

/** A finding with no verdict of the judge. It is never shown as the pull request's fault. */
function unclearFinding(candidate: Candidate, reason: string): ReviewFinding {
  return {
    candidateId: candidate.id,
    screenId: candidate.screenId,
    verdict: 'unclear',
    title: candidate.summary.slice(0, 80),
    severity: candidate.severity,
    reason,
    steps: [
      ...(candidate.evidence.routineId ? [`Run the routine ${candidate.evidence.routineId}`] : []),
      ...(candidate.evidence.steps ?? []).map(stepWords),
    ],
    head: screenshotOf(candidate.evidence.capture),
  };
}

/**
 * A later `bugpatrol judge` reads the candidates of each recent explorer
 * session. It must not file a problem that exists only on this pull request
 * as an issue of the main branch, so the review decides those candidates
 * here. A pre-existing problem stays open for that judge: the base build has it.
 * An unclear finding is held back as `unverified`: the comparison did not
 * finish, which disproves nothing.
 */
async function settleCandidates(ctx: ReviewContext, sessionId: string, findings: ReviewFinding[]): Promise<void> {
  const lines = findings
    .filter((finding) => finding.verdict !== 'pre-existing')
    .map((finding) =>
      JSON.stringify({
        candidateId: finding.candidateId,
        ...(finding.verdict === 'unclear'
          ? { decision: 'unverified', reason: `Review of PR #${ctx.pr.number}: not compared with the base build` }
          : { decision: 'dismiss', reason: `Review of PR #${ctx.pr.number}: ${finding.verdict}` }),
        at: new Date().toISOString(),
      }),
    );
  if (lines.length)
    await appendFile(paths.sessionDecisions(ctx.root, sessionId, ctx.config.profile), `${lines.join('\n')}\n`);
}

/**
 * The claims of a claims section that the author wrote in the pull request
 * body: a heading named Claims, then a list. Each list item is one claim, as written.
 */
function sectionClaims(body: string): string[] | undefined {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => /^#{1,6}\s+claims\s*:?\s*$/i.test(line.trim()));
  if (start < 0) return undefined;
  const level = /^#+/.exec(lines[start]!.trim())![0].length;
  const claims: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const heading = /^(#{1,6})\s/.exec(line.trim());
    if (heading && heading[1]!.length <= level) break;
    const item = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(line);
    if (item) claims.push(item[1]!.trim());
    // A line that continues the item above it.
    else if (claims.length && /^\s+\S/.test(line)) claims[claims.length - 1] += ` ${line.trim()}`;
  }
  return claims.length ? claims : undefined;
}

/** The claims of the pull request: the author's claims section as written, or else the judge's. */
async function readClaims(ctx: ReviewContext, review: PrReview): Promise<Claim[]> {
  const section = sectionClaims(ctx.pr.body);
  return section ? classifyClaims(ctx, review, section) : writeClaims(ctx, review);
}

/**
 * The judge tells which claims of the author a test can show, and on what
 * platform, and keeps the words of the author. A claim that the judge
 * leaves out stays testable on the platform of the app.
 */
async function classifyClaims(ctx: ReviewContext, review: PrReview, texts: string[]): Promise<Claim[]> {
  const { config, workspace, pr } = ctx;
  const vars = new Vars(config.app.secrets);
  const claims: Claim[] = texts.map((text, index) => ({
    id: `claim-${index + 1}`,
    text,
    platform: config.app.platform,
    source: { kind: 'section' },
    testable: true,
  }));
  const tools: Tool[] = [
    {
      name: 'classify_claim',
      description:
        'Say where a test of one claim runs, and whether a test can show it. A claim that cannot be tested needs ' +
        'testable false and a reason.',
      inputSchema: schema(
        { claim: string, platform: { type: 'string', enum: PLATFORMS }, testable: { type: 'boolean' }, reason: string },
        ['claim', 'platform', 'testable'],
      ),
      async run(input) {
        const refuse = (message: string) => ({ ...response(message), isError: true });
        const claim = claims.find((item) => item.id === input.claim);
        const reason = String(input.reason ?? '').trim();
        const testable = input.testable !== false;
        if (!claim) return refuse(`Unknown claim. The claims: ${claims.map((item) => item.id).join(', ')}.`);
        if (!PLATFORMS.includes(input.platform as Platform))
          return refuse(`Use one platform of ${PLATFORMS.join(', ')}.`);
        if (!testable && !reason) return refuse('Say in reason why this claim cannot be tested.');
        claim.platform = input.platform as Platform;
        claim.testable = testable;
        if (testable) delete claim.untestable;
        else claim.untestable = vars.redact(reason) as string;
        return response(`${claim.id}: ${testable ? 'testable' : 'not testable'}.`);
      },
    },
    {
      name: 'finish',
      description: 'Finish with one sentence, when every claim is classified.',
      inputSchema: schema({ summary: string }, ['summary']),
      async run(input) {
        return { ...response(String(input.summary ?? '')), done: true };
      },
    },
  ];
  await claimJudge(ctx, review, {
    session: 'claims',
    start: `Classifying the claims of PR #${pr.number}`,
    system: judgeClaimSectionSystem(lessonsFor(await workspace.readMemory(), 'judge')),
    prompt: [
      `PULL REQUEST #${pr.number}: ${pr.title}`,
      `PLATFORM OF THE APP: ${config.app.platform}`,
      `CLAIMS\n${claims.map((claim) => `- ${claim.id}: ${claim.text}`).join('\n')}`,
      `DIFF (each line has its sign, then its line number in the new file)\n${pr.diff}`,
    ].join('\n\n'),
    tools,
    summary: () =>
      `PR #${pr.number}: ${claims.filter((claim) => claim.testable).length} of ${claims.length} claim(s) testable`,
  });
  return claims;
}

/** Without a claims section, the judge writes the claims from what the pull request says. */
async function writeClaims(ctx: ReviewContext, review: PrReview): Promise<Claim[]> {
  const { config, workspace, pr } = ctx;
  const vars = new Vars(config.app.secrets);
  const claims: Claim[] = [];
  const sourceOf = (input: Record<string, unknown>): Claim['source'] | string => {
    if (input.source === 'title' || input.source === 'body') return { kind: input.source };
    if (input.source === 'commit') {
      const found = pr.commits.find((item) => item.commit === input.commit);
      return found
        ? { kind: 'commit', commit: found.commit }
        : `The pull request has no commit ${String(input.commit)}. Use a full hash from the prompt.`;
    }
    if (input.source === 'issue') {
      // The pull request's own repository, named or not, is the issue with no repo.
      const named = typeof input.repo === 'string' ? input.repo.trim().toLowerCase() : '';
      const repo = named && named !== ctx.repo.toLowerCase() ? named : undefined;
      const found = pr.issues.find((item) => item.number === input.issue && item.repo?.toLowerCase() === repo);
      return found
        ? { kind: 'issue', number: found.number, ...(found.repo ? { repo: found.repo } : {}) }
        : `The pull request closes no issue ${repo ?? ''}#${String(input.issue)}. ` +
            `It closes: ${pr.issues.map(issueRef).join(', ') || 'none'}.`;
    }
    return 'Use the source title, body, commit or issue.';
  };
  const tools: Tool[] = [
    {
      name: 'add_claim',
      description:
        'Add one claim of the pull request. Name its source: title, body, commit (with the commit hash) or issue ' +
        '(with the issue number, and repo when the issue names another repository as owner/name#number). ' +
        'A claim that cannot be tested needs testable false and a reason.',
      inputSchema: schema(
        {
          text: string,
          platform: { type: 'string', enum: PLATFORMS },
          source: { type: 'string', enum: ['title', 'body', 'commit', 'issue'] },
          commit: string,
          issue: { type: 'integer', minimum: 1 },
          repo: string,
          testable: { type: 'boolean' },
          reason: string,
        },
        ['text', 'platform', 'source', 'testable'],
      ),
      async run(input) {
        const refuse = (message: string) => ({ ...response(message), isError: true });
        const text = String(input.text ?? '').trim();
        const reason = String(input.reason ?? '').trim();
        const testable = input.testable !== false;
        const source = sourceOf(input);
        if (!text) return refuse('Write the claim in text.');
        if (!PLATFORMS.includes(input.platform as Platform))
          return refuse(`Use one platform of ${PLATFORMS.join(', ')}.`);
        if (!testable && !reason) return refuse('Say in reason why this claim cannot be tested.');
        if (typeof source === 'string') return refuse(source);
        const claim: Claim = {
          id: `claim-${claims.length + 1}`,
          text: vars.redact(text) as string,
          platform: input.platform as Platform,
          source,
          testable,
          ...(testable ? {} : { untestable: vars.redact(reason) as string }),
        };
        claims.push(claim);
        return response(`${claim.id}: ${testable ? 'testable' : 'not testable'}.`);
      },
    },
    {
      name: 'finish',
      description: 'Finish with one sentence, when every claim is added.',
      inputSchema: schema({ summary: string }, ['summary']),
      async run(input) {
        return { ...response(String(input.summary ?? '')), done: true };
      },
    },
  ];
  await claimJudge(ctx, review, {
    session: 'claims',
    start: `Reading the claims of PR #${pr.number}`,
    system: judgeClaimsSystem(lessonsFor(await workspace.readMemory(), 'judge')),
    prompt: [
      `PULL REQUEST #${pr.number}: ${pr.title}`,
      pr.body.trim() || '(no description)',
      `PLATFORM OF THE APP: ${config.app.platform}`,
      `COMMITS\n${pr.commits.map((item) => `commit ${item.commit}\n${item.message}`).join('\n\n') || '(none)'}`,
      `ISSUES THAT IT CLOSES\n${
        pr.issues.map((item) => `ISSUE ${issueRef(item)}: ${item.title}\n${item.body.trim()}`).join('\n\n') || '(none)'
      }`,
      `DIFF (each line has its sign, then its line number in the new file)\n${pr.diff}`,
    ].join('\n\n'),
    tools,
    summary: () => `PR #${pr.number}: ${claims.length} claim(s)`,
  });
  return claims;
}

async function runReview(ctx: ReviewContext): Promise<PrReview> {
  const { root, workspace, pr } = ctx;
  // The guide for both builds comes from the checkout, never from a commit of the pull request.
  const guide = await readGuide(root, ctx.config);
  const configFile = relative(root, paths.config(root, ctx.opts.configFile));
  const guideFile = guide.text === undefined ? undefined : relative(root, guide.path);
  ctx.log(`Config: ${configFile}. ${guideFile ? `App guide: ${guideFile}.` : noGuide(root, guide)}`);
  const review: PrReview = {
    version: 1,
    pr: { number: pr.number, url: pr.url, title: pr.title },
    head: pr.head,
    base: pr.base,
    baseRef: pr.baseRef,
    status: 'running',
    pid: process.pid,
    startedAt: new Date().toISOString(),
    sessions: {},
    files: { config: configFile, ...(guideFile && { guide: guideFile }) },
    findings: [],
    costUsd: 0,
  };
  await workspace.saveReview(review);
  try {
    const claims = claimCheck(ctx) ? await readClaims(ctx, review) : undefined;
    // The issues that it closes with a repro routine: a replay checks them, never the explorer or a benchmark.
    const repros = claims ? await reproClaims(ctx, claims.length + 1) : { claims: [], flows: new Map() };
    claims?.push(...repros.claims);
    const explorable = (claim: Claim) => !repros.flows.has(claim.id);
    // Each claim is untested until a test gives it a verdict, also when the review fails on the way.
    const notYet = (claim: Claim, reason: string): ClaimFinding => ({
      claim,
      verdict: 'untested',
      reason: claim.untestable ?? reason,
    });
    if (claims) {
      review.claims = claims.map((claim) => notYet(claim, 'The review stopped before it tested this claim.'));
      await rm(paths.reviewDir(ctx.root, pr.number, ctx.config.profile), { recursive: true, force: true });
    }
    const platform = ctx.config.app.platform;
    const testable = (claims ?? []).filter((claim) => claim.testable);
    // Detection runs before any exploring, and only for the claim check.
    const missing: Capabilities = testable.length
      ? await (ctx.opts.capabilities ?? ((platforms) => detectCapabilities(ctx.config, platforms)))([
          ...new Set(testable.map((claim) => claim.platform)),
        ])
      : {};
    const toTest = testable.filter((claim) => claim.platform === platform && !missing[platform]);
    const untestedHere = (claim: Claim) =>
      notYet(claim, missing[claim.platform] ?? `The app runs on ${platform}, and this claim needs ${claim.platform}.`);
    if (!pr.files.length) {
      review.tested = `The pull request changes no file against \`${pr.baseRef}\`.`;
      if (claims) review.claims = claims.map((claim) => notYet(claim, 'The pull request changes no file.'));
    } else if (missing[platform]) {
      // The app cannot start here, so nothing else runs, and the review still posts.
      review.tested = `Bugpatrol could not run the app on this machine. ${missing[platform]}`;
      review.claims = claims!.map(untestedHere);
    } else {
      const flows = new Map<string, ClaimFlow>(repros.flows);
      const picks =
        testable.some(explorable) && ctx.config.agents.review.benches.length
          ? await pickBenches(ctx, review, testable.filter(explorable))
          : new Map<string, string>();
      // A benchmark measures its claims; the explorer tests the others.
      const toExplore = toTest.filter((claim) => explorable(claim) && !picks.has(claim.id));
      const { candidates, down } = await exploreHead(ctx, review, guide, toExplore, flows);
      if (claims) {
        const measured = await ctx.budget.timed(() =>
          runBenches(ctx, picks, (run) =>
            withWorktree(ctx, 'base', pr.base, (base) =>
              withWorktree(ctx, 'head', pr.head, (head) => run({ head, base })),
            ),
          ),
        );
        const build = <T>(
          name: 'head' | 'base',
          commit: string,
          run: (driver: Driver, vars: Vars, fresh: () => Promise<Driver>) => Promise<T>,
        ) => withBuild(ctx, name, commit, run);
        const toCheck = [
          ...toExplore,
          ...testable.filter((claim) => picks.has(claim.id)),
          ...toTest.filter((claim) => !explorable(claim)),
        ];
        const checked = await checkClaims(ctx, review, toCheck, flows, measured, build);
        const tested = blocking(ctx) ? await replayDisproofs(ctx, review, checked, flows, build) : checked;
        review.claims = claims.map(
          (claim) => tested.find((finding) => finding.claim.id === claim.id) ?? untestedHere(claim),
        );
      }
      // With no report there is nothing to compare, so the base build does not start.
      if (candidates.length) {
        // Evidence captured after the app's server stopped shows the dead server, not the change, so it is
        // neither compared nor judged. The capture time decides, not the time the explorer reported it. `down.at` is
        // when the exit was seen, never before the death, so a capture in the same millisecond was of a live server.
        const live = candidates.filter(
          (candidate) => !down || (candidate.observedAt ?? candidate.createdAt) <= down.at,
        );
        const targets = live.length ? await captureBase(ctx, review, guide, live) : [];
        const judged = live.length ? await judgeFindings(ctx, review, live, targets) : [];
        review.findings = candidates.map(
          (candidate) =>
            judged.find((finding) => finding.candidateId === candidate.id) ??
            unclearFinding(candidate, new Vars(ctx.config.app.secrets).redact(deadServerReason(down!)) as string),
        );
        await settleCandidates(ctx, review.sessions.explorer!, review.findings);
      }
    }
    if (blocking(ctx)) review.check = claimCheckRun(review.claims ?? [], review.head);
    review.status = 'finished';
  } catch (error) {
    review.status = 'failed';
    review.error = String(error);
    throw error;
  } finally {
    review.endedAt = new Date().toISOString();
    await workspace.saveReview(review);
  }
  return review;
}

/** The marked reviews on the pull request that no later review replaced yet. */
async function openReviews(
  gh: Gh,
  reviews: string,
  name?: string,
): Promise<{ id: string; commit: string; node: string }[]> {
  const select = `.[] | select(.body | contains("${reviewMarker(name)}")) | select(.body | contains("${SUPERSEDED_MARKER}") | not)`;
  return (await gh(['api', '--paginate', reviews, '--jq', `${select} | "\\(.id) \\(.commit_id) \\(.node_id)"`]))
    .split('\n')
    .filter(Boolean)
    .map((row) => {
      const [id, commit, node] = row.split(' ');
      return { id: id!, commit: commit!, node: node! };
    });
}

/** Creates the PR comment of this review, or edits it: one comment for each review name, for the life of the PR. */
async function saveSticky(
  gh: Gh,
  repo: string,
  pr: number,
  marker: string,
  body: string,
): Promise<{ html_url: string; created: boolean }> {
  const comments = `repos/${repo}/issues/${pr}/comments`;
  const [id] = (await gh(['api', '--paginate', comments, '--jq', `.[] | select(.body | contains("${marker}")) | .id`]))
    .split('\n')
    .filter(Boolean);
  const input = JSON.stringify({ body });
  if (id) {
    const edited = JSON.parse(
      await gh(['api', '-X', 'PATCH', `repos/${repo}/issues/comments/${id}`, '--input', '-'], { input }),
    ) as { html_url: string };
    return { html_url: edited.html_url, created: false };
  }
  const made = JSON.parse(await gh(['api', '-X', 'POST', comments, '--input', '-'], { input })) as { html_url: string };
  return { html_url: made.html_url, created: true };
}

/**
 * GitHub keeps a submitted review for good, so an old review gets a one-line
 * body, Bugpatrol deletes its line comments, and folds it away as outdated.
 * A comment that a person answered stays: the answer is theirs.
 */
async function supersede(ctx: ReviewContext, gh: Gh, old: { id: string; node: string }[], head: string): Promise<void> {
  const pulls = `repos/${ctx.repo}/pulls`;
  const ids = new Set(old.map((review) => review.id));
  for (const id of ids)
    await gh(['api', '-X', 'PUT', `${pulls}/${ctx.pr.number}/reviews/${id}`, '--input', '-'], {
      input: JSON.stringify({ body: supersededBody(head, ctx.config.agents.review.name) }),
    });
  const rows = (
    await gh([
      'api',
      '--paginate',
      `${pulls}/${ctx.pr.number}/comments`,
      '--jq',
      '.[] | "\\(.id) \\(.pull_request_review_id) \\(.in_reply_to_id)"',
    ])
  )
    .split('\n')
    .filter(Boolean)
    .map((row) => row.split(' ') as [string, string, string]);
  const answered = new Set(rows.map(([, , parent]) => parent));
  for (const [id, review, parent] of rows)
    if (ids.has(review) && parent === 'null' && !answered.has(id))
      await gh(['api', '-X', 'DELETE', `${pulls}/comments/${id}`]);
  for (const { node } of old)
    await gh([
      'api',
      'graphql',
      '-f',
      'query=mutation($id: ID!) { minimizeComment(input: {subjectId: $id, classifier: OUTDATED}) { clientMutationId } }',
      '-f',
      `id=${node}`,
    ]);
}

/**
 * Keeps one PR comment for the review and edits it on each push. The problems
 * on changed lines go in a pull request review with the event COMMENT, which
 * never blocks a merge. A new test replaces the line comments of the older
 * reviews. The same result on the same commit only edits the PR comment.
 */
async function publishReview(ctx: ReviewContext, gh: Gh, review: PrReview, tested: boolean): Promise<void> {
  const { root, config, repo, pr } = ctx;
  const redact = (text: string) => new Vars(config.app.secrets).redact(text) as string;
  const inDiff = (file: string, line: number) => pr.lines.get(file)?.has(line) ?? false;
  const shown = [
    ...review.findings
      .filter((finding) => finding.verdict === 'introduced')
      .flatMap((finding) => [finding.head, finding.base]),
    ...claimMedia(review),
  ].filter((path): path is string => Boolean(path));
  const exchanges = await readExchanges(root, shown);
  if (ctx.opts.dryRun) {
    const file = paths.review(root, pr.number, config.profile).replace(/\.json$/, '.md');
    const rendered = renderReview(review, (path) => resolve(root, path), inDiff, config.agents.review.name, exchanges);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      redact(
        [
          rendered.body,
          ...rendered.comments.map(
            (comment) => `---\n\nOn \`${comment.path}\` line ${comment.line}:\n\n${comment.body}`,
          ),
          ...(review.check
            ? [
                `---\n\nCheck run ${checkName(config.agents.review.name)}: \`${review.check.conclusion}\`, ${review.check.title}\n\n${review.check.summary}`,
              ]
            : []),
        ].join('\n\n'),
      ),
    );
    ctx.log(`Wrote the review of PR #${pr.number} to ${file}. Nothing went to GitHub.`);
    return;
  }
  const branch = config.agents.github.assetsBranch;
  const urls = new Map<string, string>();
  // An exchange is text in the body, not an uploaded file.
  const uploads = new Set(shown.filter((path) => !exchanges.has(path)));
  if (uploads.size) await ensureAssetsBranch(gh, repo, branch);
  for (const path of uploads) {
    try {
      const { size } = await stat(resolve(root, path));
      if (size > UPLOAD_LIMIT) {
        ctx.log(
          `Did not upload ${path}: it has ${(size / MB).toFixed(1)} MB, over the limit of ${UPLOAD_LIMIT / MB} MB.`,
        );
        continue;
      }
      urls.set(path, await uploadImage(gh, repo, branch, resolve(root, path), `pr-${pr.number}`));
    } catch (error) {
      ctx.log(`Could not upload ${path}: ${String(error).split('\n')[0]}`);
    }
  }
  const rendered = renderReview(review, (path) => urls.get(path), inDiff, config.agents.review.name, exchanges);
  const body = limitBody(redact(rendered.body));
  const name = config.agents.review.name;
  const posted = await saveSticky(gh, repo, pr.number, reviewMarker(name), body);
  review.posted = { url: posted.html_url, at: new Date().toISOString() };
  // A test of a new commit replaces the line comments of the older ones.
  if (tested) {
    const reviews = `repos/${repo}/pulls/${pr.number}/reviews`;
    const open = await openReviews(gh, reviews, name);
    if (rendered.comments.length)
      await gh(['api', '-X', 'POST', reviews, '--input', '-'], {
        input: JSON.stringify({
          commit_id: review.head,
          event: 'COMMENT',
          body: lineReviewBody(rendered.comments.length, posted.html_url, name),
          comments: rendered.comments.map((comment) => ({
            path: comment.path,
            line: comment.line,
            side: 'RIGHT',
            body: limitBody(redact(comment.body)),
          })),
        }),
      });
    try {
      await supersede(ctx, gh, open, review.head);
    } catch (error) {
      ctx.log(`Could not replace the older review(s) of PR #${pr.number}: ${String(error).split('\n')[0]}`);
    }
  }
  await ctx.workspace.saveReview(review);
  ctx.log(`${posted.created ? 'Posted' : 'Updated'} the review of PR #${pr.number}: ${posted.html_url}`);
  if (review.check) await setCheckRun(ctx, gh, review, review.check);
}

/**
 * Sets the check run of the claim check on the pull request commit. The
 * exit code carries the same result, so a token without `checks: write`
 * loses the check on GitHub, and the run still fails.
 */
async function setCheckRun(ctx: ReviewContext, gh: Gh, review: PrReview, check: ClaimCheckRun): Promise<void> {
  const redact = (text: string) => new Vars(ctx.config.app.secrets).redact(text) as string;
  try {
    const run = JSON.parse(
      await gh(['api', '-X', 'POST', `repos/${ctx.repo}/check-runs`, '--input', '-'], {
        input: JSON.stringify({
          name: checkName(ctx.config.agents.review.name),
          head_sha: review.head,
          status: 'completed',
          conclusion: check.conclusion,
          ...(review.posted ? { details_url: review.posted.url } : {}),
          output: { title: check.title, summary: limitBody(redact(check.summary)) },
        }),
      }),
    ) as { html_url: string };
    check.url = run.html_url;
    await ctx.workspace.saveReview(review);
    ctx.log(`Set the claim check of PR #${ctx.pr.number} to ${check.conclusion}: ${run.html_url}`);
  } catch (error) {
    ctx.log(
      `Could not set the claim check of PR #${ctx.pr.number} (the token needs checks: write): ${String(error).split('\n')[0]}`,
    );
  }
}

/**
 * Holds the review of one pull request for this process until `release`. Two
 * reviews of a pull request would share its review record and its claim
 * artifacts, so a second one stops. A lock whose process is gone is stale.
 */
async function lockReview(file: string, number: number): Promise<() => Promise<void>> {
  await mkdir(dirname(file), { recursive: true });
  const token = randomBytes(8).toString('hex');
  const owner = `${process.pid}:${token}`;
  const reclaim = `${file}.reclaim`;
  try {
    await mkdir(reclaim);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new ConfigError(
        `Review lock maintenance is in progress at ${reclaim}; confirm no review is running, then remove it.`,
      );
    throw error;
  }
  try {
    try {
      await writeFile(file, owner, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number((await readFile(file, 'utf8').catch(() => '')).split(':', 1)[0]);
      if (pid && alive(pid))
        throw new ConfigError(`A review of PR #${number} runs (pid ${pid}). Wait for it to finish.`);
      await rm(file, { force: true });
      await writeFile(file, owner, { flag: 'wx' });
    }
    return async () => {
      if ((await readFile(file, 'utf8').catch(() => '')) === owner) await rm(file, { force: true });
    };
  } finally {
    await rm(reclaim, { recursive: true, force: true });
  }
}

/**
 * A differential review of one pull request: the explorer tests what the
 * diff can affect on the pull request build, repeats each reported flow on
 * the merge base, and the judge keeps only what the pull request introduces.
 * The result is a pull request review that comments and never blocks a merge (ADR 0005, section 6).
 * With `agents.review.block` on, a claim check run fails on a disproof that a replay repeated (ADR 0007).
 */
export async function reviewPullRequest(
  root: string,
  config: BugpatrolConfig,
  number: number,
  opts: ReviewOptions = {},
): Promise<PrReview> {
  const strategy = config.app.connect.cua?.environment ?? 'xvfb';
  if ((typeof strategy === 'string' ? strategy : strategy.kind) !== 'xvfb')
    throw new ConfigError(
      'Review only supports the default xvfb environment because it relaunches the app during comparison.',
    );
  if (!opts.dryRun && !config.agents.github.enabled)
    throw new ConfigError(
      'GitHub is off. Set agents.github.enabled: true in .bugpatrol/bugpatrol.yml, ' +
        'or run `bugpatrol review <pr> --dry-run` to write the review to .bugpatrol/runs/reviews/ only.',
    );
  const gh = opts.gh ?? defaultGh;
  const source = resolve(root, config.app.source);
  const claims = claimCheck({ config, opts });
  const target = await reviewTarget(source, config.agents.github.repo);
  const metadata = target ? await readPullRequestRest(gh, target, source, number) : undefined;
  const ready = metadata ?? (await ghReady(gh, config, source));
  if ('ok' in ready && !ready.ok)
    throw new ConfigError(ready.reason.replace('GitHub publish skipped', 'Review stopped'));
  const workspace = new Workspace(root, config.profile);
  const patrol = activePatrolPid((await workspace.readAgents()).patrol);
  if (patrol)
    throw new ConfigError(
      `A patrol runs (pid ${patrol}), and it uses the app. Stop the patrol, or review when it waits for a new commit.`,
    );
  const log = opts.onLog ?? (() => {});
  const { repo } = ready;
  const release = await lockReview(`${paths.reviewDir(root, number, config.profile)}.lock`, number);
  const run = randomBytes(4).toString('hex');
  const headRef = headRefOf(number, run);
  try {
    const view = metadata?.view ?? (await readPullRequestView(gh, repo, source, number, claims));
    const host = target?.host ?? new URL(view.url).hostname;
    const hostGh = withHost(gh, host);
    const pr = await loadPullRequest(hostGh, repo, source, number, view, {
      allowFork: Boolean(opts.allowFork),
      claims,
      headRef,
      host,
      log,
    });
    const budget = new ClaimBudget(config.agents.review);
    const ctx: ReviewContext = { root, source, config, workspace, repo, pr, opts, log, budget, run };
    const last = await workspace.readReview(number);
    let review: PrReview;
    const covered = last && (last.claims || !claimCheck(ctx)) && (last.check || !blocking(ctx));
    if (last?.status === 'finished' && last.head === pr.head && covered && !opts.force) {
      log(`PR #${number} has a review of ${short(pr.head)}: published it again. Use --force to test the commit again.`);
      review = last;
    } else {
      log(`Reviewing PR #${number} at ${short(pr.head)} against ${short(pr.base)} on ${pr.baseRef}.`);
      review = await runReview(ctx);
    }
    await publishReview(ctx, hostGh, review, review !== last);
    return review;
  } finally {
    // The ref of a pull request that is not there yet deletes as a no-op.
    try {
      await git(source, 'update-ref', '-d', headRef);
    } finally {
      await release();
    }
  }
}
