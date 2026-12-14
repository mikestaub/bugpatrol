# GitHub

Bugpatrol can publish its results to your GitHub repo:

- A **pull request** for each fix that the fixer wrote.
- A **GitHub issue** for each bug at `issueMinSeverity` or worse that has no fix.

It uses the [`gh`](https://cli.github.com) CLI, with whatever credentials gh has: your own login, a token, or a proxy or GitHub App behind a `gh` wrapper. GitHub is off until you turn it on.

## 1. Check gh

```bash
gh repo view <owner>/<repo>
```

Bugpatrol checks gh the same way: it reads the repo, and stops with gh's own message when the read fails. It does not need `gh auth status` to pass.

The credentials must be able to push branches, and open PRs and issues, in the repo. The default `gh auth login` scopes (`repo`) are enough.

`bugpatrol doctor` also checks gh when GitHub is on.

## 2. Turn it on

```yaml
agents:
  github:
    enabled: true
    pullRequests: ready          # ready | draft | off
    issueMinSeverity: major      # a bug with no fix becomes an issue at this severity or worse
```

All the settings:

| Setting | Default | What it does |
| --- | --- | --- |
| `enabled` | `false` | Turns publish and sync on |
| `repo` | the repo of `app.source` | The repo, as `owner/name` |
| `pullRequests` | `ready` | Use `ready` or `draft` for PRs. With `off`, patrol syncs and publishes issues only and skips PR checks |
| `issueMinSeverity` | `major` | The lowest severity that becomes a GitHub issue |
| `labels` | `[bugpatrol]` | The labels on each PR and issue. The first label also finds them again for sync |
| `assetsBranch` | `bugpatrol-assets` | The branch that holds the report images |
| `prScope` | from `fixer.commitMessage` | The scope in PR titles, for example `app` in `fix(app): ...` |
| `ci.enabled` | `true` | Watch the CI checks of each PR, and fix a failed check |
| `ci.attempts` | `2` | The fixer attempts for each PR before Bugpatrol stops |
| `ci.waitMinutes` | `20` | How long one cycle waits for the running checks |

For PRs, also turn on the fixer. Refer to [Getting started](getting-started.md#6-let-it-fix-bugs).

## 3. Look at the reports first

```bash
npx bugpatrol publish --dry-run
```

The judge writes each report to `.bugpatrol/runs/publish/<issue>.md`. Nothing goes to GitHub. The command lists each draft:

```text
  issue draft iss_a366e07f8376  .bugpatrol/runs/publish/iss_a366e07f8376.md
  PR draft    iss_c72d694ed42f  .bugpatrol/runs/publish/iss_c72d694ed42f.md
Wrote 1 PR(s) and 1 issue(s); skipped 0.
```

## 4. Publish

```bash
npx bugpatrol publish                 # all the items that are ready
npx bugpatrol publish --issue <id>    # one item
```

The command lists each URL:

```text
  issue       iss_a366e07f8376  https://github.com/acme/app/issues/2156
  PR          iss_c72d694ed42f  https://github.com/acme/app/pull/2157
Opened 1 PR(s) and 1 issue(s); skipped 0.
```

Each issue has a repro routine in `.bugpatrol/routines/repro-<hash>.json`. The judge saves it when it files the issue, and the issue body names it in a hidden line, `<!-- bugpatrol:routine repro-<hash> -->`. An issue that another profile found ([Profiles](configuration.md#profiles)) has its routine in `.bugpatrol/<profile>/routines/`, and the line names the profile too: `<!-- bugpatrol:routine cli/repro-<hash> -->`. Commit the routine. Then any clone of the repo can replay the bug from the issue number alone, for example to check a pull request that closes the issue ([Issues that Bugpatrol filed](#issues-that-bugpatrol-filed)). The routine also holds a bug check: text that the last screen shows or lacks, or an error that the flow logs, while the bug is there.

`patrol` runs the same step at the end of each cycle.

### What Bugpatrol publishes

| Item | When |
| --- | --- |
| A PR | The issue has a fix that the retest verified, and no PR yet. A fix that no retest can judge (the retest is off, or the issue has no flow to replay) also gets a PR |
| A GitHub issue | The issue is at `issueMinSeverity` or worse, has no fix (or its fix failed), and has no GitHub issue yet |
| Nothing | A dismissed issue, a fixed issue, an issue whose PR the team closed, or a fix that the retest did not verify (❔ unclear or ⚠️ not fixed). The dashboard shows that fix as "Fix not verified" |

The judge reads each item before it publishes it. It can skip an item that is clearly not a product bug, and it gives the reason. The judge also sees the Bugpatrol PRs and issues on GitHub, from every machine that runs a patrol on the repo. It skips an item that one of them already covers.

A skip stays saved, and later runs respect it. There is one exception: a skip of a verified fix that cites the item's own issue was a false duplicate, so the judge reviews the fix again. That skip stands when the issue is already closed, or when an open PR will close it. To publish an item after any other skip, run `bugpatrol issue reopen <id>`.

If a run ends and an item was neither published nor skipped, `publish` lists the item as `unpublished` with the reason and exits 1. In a patrol, the item is a problem of the cycle.

### What Bugpatrol changes in the repo

- It makes the labels in `labels`, if they do not exist.
- It pushes the orphan branch `bugpatrol-assets`, with the screenshots of each report. The images never enter a PR diff. Do not merge this branch.
- For each PR, it commits the fix on `bugpatrol/fix-<issue>`, and it pushes that branch. The commit runs your hooks. Bugpatrol never uses `--no-verify`, and it never force-pushes.

### What a report contains

- A short summary by the judge.
- What happened, what was expected, and the steps.
- The screenshots.
- For a PR: the cause, the change, the diff stat, the `verify` command that passed, and the retest: before and after screenshots, with the judge's verdict.
- The severity, and how many times Bugpatrol saw the bug.

Review each PR as you review a PR from a person.

## 5. Make CI green

After a PR opens, Bugpatrol watches its CI checks:

```bash
npx bugpatrol ci --wait             # wait for the checks, and fix a failed one
npx bugpatrol ci --issue <id>       # one PR
```

1. Bugpatrol reads the checks with `gh pr checks`.
2. When a check fails, the fixer gets the end of the failed log (`gh run view --log-failed`). It fixes the cause in the fix worktree, and it runs `fixer.verify`.
3. Bugpatrol commits the change on the same branch, and pushes it. It never force-pushes. The PR then runs its checks again.
4. After `ci.attempts` tries, Bugpatrol stops. The dashboard shows `CI red` on the PR, and `patrol --once` exits with code 1. A person must then look at the PR.

`patrol` runs this step after publish, and it waits up to `ci.waitMinutes`. A check that still runs goes to the next cycle. The PR chip on the dashboard shows the state: `CI running`, `CI green`, `CI failed, fixing`, or `CI red`.

## 6. Sync the state back

```bash
npx bugpatrol github sync
```

Bugpatrol reads each PR and issue that has the first label, and it updates its own issues:

| On GitHub | In Bugpatrol |
| --- | --- |
| The PR is merged | The fix shows the PR as merged |
| The PR is closed with no merge | The fix is rejected. The judge and the fixer get a lesson, so they do not propose that change again |
| The issue is closed as completed | The issue is `fixed` |
| The issue is closed as not planned | The issue is `dismissed`, and the finding does not come back |
| The issue is opened again | The issue is `filed` again |

`publish` runs a sync after it publishes. While the dashboard runs, it syncs every 5 minutes. The Issues page shows the PR or issue number and its state. `bugpatrol issue list` shows the numbers too.

## 7. Review a pull request

```bash
npx bugpatrol review 123                # the number or the URL of the pull request
npx bugpatrol review 123 --dry-run      # write the review to a local file, and send nothing to GitHub
```

`review` tests a pull request of your team in the running app, and it posts a GitHub review of the problems that the pull request introduces. It does not open a PR or an issue.

1. Bugpatrol fetches the pull request and its base branch. It compares the pull request commit with the merge base: the base branch as it was when the pull request left it.
2. It starts the app from the pull request commit, in its own worktree. The explorer reads the diff, and it tests the screens and the flows that the change can affect. It does not test the rest of the app.
3. If the explorer reports nothing, the review ends here. If not, Bugpatrol starts the app from the merge base, and the explorer repeats the flow of each report on that build. Bugpatrol watches the background setup commands that serve the app. One that exits 0 launched the server and left, as `docker compose up -d` does; one that fails or is killed after it was ready was the server. A report that the explorer made after a server exited shows the dead server, not the change: the judge does not see it, and the review lists it as **Could not compare** with the command that exited. A base build whose server exits while the explorer repeats the flows gives no base screen, and the review says **Base unavailable** with the reason.
4. The judge compares the two screenshots of each report, and it reads the diff. It gives each report one verdict:

   | Verdict | Meaning | In the review |
   | --- | --- | --- |
   | Introduced | The pull request build shows the problem, and the base build does not | A line in the PR comment. On the changed line that causes it, a comment with both screenshots and the steps. When the judge finds no such line in the diff, the PR comment holds the screenshots and the steps |
   | Already on the base branch | The base build shows the problem too | A row of the folded "Other findings" table. A later `bugpatrol judge` can file it as a normal issue |
   | Could not compare | The flow did not reach the same screen on the base build, and the diff does not show the cause | A row of "Other findings". The dashboard shows the finding as not compared, never as dismissed, and a later `bugpatrol judge` does not file it |
   | Not a bug | The difference is what the pull request intends, or the explorer made a mistake | A row of "Other findings" |

5. Bugpatrol keeps one comment on the pull request and edits it on each push. The comment starts with the number of problems that the pull request introduces and the two commits that it compared. With no problem introduced, a review where some report could not be compared says **Comparison incomplete**, or **Base unavailable** with the error when the base build did not run, never **No problem introduced**. Then come a hint for the next run when one would help (for example, raise `agents.explorer.maxSteps` when the explorer used all its steps), the problems, the claims as a table, what the explorer tested and did not reach, one line each, and the other findings.
6. The comments on changed lines go in a pull request review with the event `COMMENT`. It never approves and never requests changes, so it does not block the merge. `review` sets no check, unless you turn on [blocking](#block-a-merge-on-a-disproved-claim). GitHub never deletes a submitted review, so a new test of the pull request replaces the body of each older review with one line, deletes its line comments, and hides it as outdated. A comment that a person answered stays.

`.bugpatrol/runs/reviews/pr-<number>.json` holds the last review of each pull request. When you run `review` again on the same commit, Bugpatrol tests nothing: it edits the PR comment, or posts it when the pull request has none. Use `--force` to test the same commit again.

What you must know before you run it:

- **The code of the pull request runs on your machine, with the secrets of the app.** Bugpatrol refuses a pull request from a fork. Read the diff first. If you trust it, add `--allow-fork`.
- **One machine runs one app.** `review` does not start while a patrol runs on the same machine.
- **Each build needs its dependencies.** Set `agents.fixer.retest.prepare` to the install command of your repo, for example `pnpm install --frozen-lockfile`. Bugpatrol runs it in each of the two worktrees, before the app setup of that build. A worktree holds only committed files (plus the linked `.env` files), so the same command must also fetch any generated or gitignored files the app needs before it can start, for example a bundled-files fetch the repo keeps out of git. Bugpatrol removes the worktrees after the review.
- **The pull request build changes nothing that the patrol knows.** The explorer of a review records routines only for that review, and no screen or lesson. A claim routine stays in `.bugpatrol/runs/reviews/pr-<number>/`, never in the routines or the app map of the patrol. After the merge, `bugpatrol promote <number> <claim>` keeps a proven claim's routine in `.bugpatrol/routines/`, or in the routines folder of the `--config` profile, for the patrol to replay.
- **Bugpatrol finds its comment and its reviews by a marker in the body, not by the account.** So the review can come from your `gh` login on one day and from a CI token on the next, and the same comment is still edited. In GitHub Actions, give `gh` a token in `GH_TOKEN` that has `pull-requests: write`, and `contents: write` for the screenshots on the assets branch. With `agents.review.block` on, the token also needs `checks: write`.
- **Two reviews of one pull request need a name each.** If two configs review the same pull request, for example two apps of a monorepo, set `agents.review.name` in each. A named review has its own PR comment, only replaces older reviews with the same name, and its check run is `Bugpatrol claim check (<name>)`.
- The step limit of the explorer is `agents.explorer.maxSteps`. Use `--steps N` for a different limit. The base build uses `agents.fixer.retest.maxSteps`, or 12 steps for each report when that is more.
- When the explorer reaches its step limit, its budget (`agents.explorer.budgetUsd`), or its time limit (`agents.explorer.timeoutMs`) after it tested something, the review still posts what it tested, with a hint to raise that limit. An explorer that runs out of time before its first step fails the review.
- When the app does not start from the pull request commit, `review` stops with an error and posts no review.

To review each pull request in CI, use the Bugpatrol Action (`action.yml` at the root of this repo). [Review pull requests in CI](#review-pull-requests-in-ci) shows the workflow and the inputs.

### Review pull requests in CI

The Bugpatrol Action runs `bugpatrol review` on each pull request. Set `agents.github.enabled: true` in `.bugpatrol/bugpatrol.yml`, add the API key of your LLM provider as a secret, and add this workflow:

```yaml
# .github/workflows/bugpatrol.yml
name: Bugpatrol
on: pull_request
permissions:
  contents: write        # the screenshots on the assets branch
  pull-requests: write   # the review
  checks: write          # only with agents.review.block: the claim check run
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: agent-labs-dev/bugpatrol@v0
        env:
          OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
```

`@v0` moves to each new release. On a release tag, the Action installs the bugpatrol of that release, so the Action and the CLI always match. For a fixed version, use a full tag such as `@v0.2.0`. `@main` installs `bugpatrol@latest`.

On a Blacksmith runner, change only `runs-on`, for example to `blacksmith-4vcpu-ubuntu-2404`. On your own machine, use `runs-on: self-hosted` or its labels. The Action installs Node, Bugpatrol, and Chromium for a web app. For other apps it uses what the machine has: Xvfb for a Linux desktop app, a booted emulator for Android, a Mac with a simulator for iOS. On a self-hosted Linux machine with no passwordless `sudo`, install the system libraries of Chromium first (`npx playwright install-deps chromium`).

| Input | Default | What it does |
| --- | --- | --- |
| `mode` | `review` | `review` reviews a pull request. `patrol` runs one patrol cycle ([Patrol on a schedule](#patrol-on-a-schedule)) |
| `pr` | the pull request of the event | The pull request to review |
| `github-token` | `github.token` | The token for `gh` |
| `package` | the version of the Action tag | The Bugpatrol that npm installs: a version, a tag, or a tarball |
| `node-version` | `22` | The Node.js version |
| `working-directory` | `.` | The folder that holds `.bugpatrol/` |
| `allow-fork` | `false` | Review a pull request from a fork. Its code runs with the secrets of your app |
| `force` | `false` | Test the same commit again. Without it, a rerun on the same commit only publishes the last review again |
| `claims` | `false` | Test what the pull request says it does, also when `agents.review.claims` is off |
| `steps` | `agents.explorer.maxSteps` | The step limit of the explorer |
| `args` | | More flags for `bugpatrol review` |

The job passes when the review only comments. With `agents.review.block: true`, a claim that a replay disproved twice fails the job with exit code 1, and the claim check run on the pull request fails too ([Block a merge on a disproved claim](#block-a-merge-on-a-disproved-claim)). When Bugpatrol could not test, for example because the app did not start, the job fails with exit code 4. A refused fork or a config error gives exit code 2.

### Patrol on a schedule

With `mode: patrol`, the Action runs one patrol cycle (`bugpatrol patrol --once --state branch`). It needs no pull request. The patrol keeps its JSON state on the `bugpatrol-state` branch: the issues, the triage, the lessons, the coverage, the fixes, the last tested commit, the app map, and the routines. It pulls the branch before the cycle and pushes it after, so the next run continues from it. Screenshots and videos stay off the branch, and no run commits to `main`. A dev machine with `agents.patrol.state: branch` shares the same branch.

```yaml
on:
  schedule: [{ cron: '0 */6 * * *' }]
  workflow_dispatch:
permissions:
  contents: write        # the bugpatrol-state branch
  issues: write
  pull-requests: write
jobs:
  patrol:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: agent-labs-dev/bugpatrol@v0
        with:
          mode: patrol
        env:
          OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
```

### Explore and judge on a schedule

To find bugs on a schedule without fixes, pull requests or GitHub issues, run `explore` and `judge` from a workflow. The issues stay in the run folder, and the workflow keeps it as an artifact with the screenshots. Add the API key of your LLM provider as a secret:

```yaml
# .github/workflows/bugpatrol-explore.yml
name: Bugpatrol explore
on:
  schedule: [{ cron: '0 6 * * 1-5' }]
  workflow_dispatch:
permissions:
  contents: read
jobs:
  explore:
    runs-on: ubuntu-latest
    env:
      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: |
          npm install --prefix "$RUNNER_TEMP/bugpatrol" --no-audit --no-fund bugpatrol@latest
          echo "$RUNNER_TEMP/bugpatrol/node_modules/.bin" >> "$GITHUB_PATH"
      - run: playwright install --with-deps chromium   # web and Electron apps only
      - run: bugpatrol explore --steps 40
      - run: bugpatrol judge
      - run: bugpatrol findings list && bugpatrol issue list
        if: always()
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: bugpatrol-runs
          path: .bugpatrol/runs/
```

For a profile, add `--config .bugpatrol/<name>.yml` to each `bugpatrol` command, and upload `.bugpatrol/runs/profiles/<name>/`. To keep the issues and lessons from one run to the next, use the patrol with its state branch instead ([Patrol on a schedule](#patrol-on-a-schedule)).

### The claim check

```bash
npx bugpatrol review 123 --claims       # test the claims for this run only
```

The claim check asks a second question: does the pull request do what it says? Turn it on with `agents.review.claims: true`, or with `--claims` for one run. It is off by default, and with it off `review` works as described above.

Bugpatrol lists the claims at the top of the review, before the problems that the pull request introduces. Each claim names its source: the claims section, the title, the description, a commit, or an issue that the pull request closes.

Bugpatrol tests each claim in three steps:

1. On the pull request build, the explorer finds the flow of each claim and saves it as a claim routine in `.bugpatrol/runs/reviews/pr-<number>/routines/`. The routine holds every step from the start of the app, so it runs on a build that lacks the routines of the patrol. A claim that the explorer saves, notes or skips after the app's server exited stays `untested`, with the command that exited.
2. Bugpatrol replays each claim routine on the pull request build and then on the merge base, with no model. Each replay starts from a new driver, and Bugpatrol keeps a screenshot before the first step and after each step. On web, Electron, iOS and Android it also records each replay. Both builds run the same steps.
3. The judge looks at the last screen of each build and gives each claim a verdict: `proven`, `not-proven`, `partly-proven` or `untested`. A `not-proven` verdict says what Bugpatrol saw. A judge that finishes with no verdict at all judges once more, and a second such pass fails the review with an error rather than post every claim as `untested`.

Each verdict names its evidence, and Bugpatrol sets it from how it tested the claim, never the judge. `explored` means the judge decided. That covers a flow that both builds replayed, where the judge read the two last screens, and a claim that the explorer checked on the pull request build only, because a replay cannot repeat its flow (it hangs on timing, for example). `replay` means code decided from the replay alone: the bug check of an issue repro. `assertion` means an exact check or an output diff decided, and `bench` a benchmark.

In the review, each tested claim gets a heading, its verdict and evidence, one sentence on what Bugpatrol did, and the two builds side by side. The review names the commits of both builds. The claims that Bugpatrol could not test come after, each with the reason: the explorer skipped it or did not reach it, the replay stopped partway on the pull request build, the claim needs another platform than the app's, or the machine cannot run its platform.

Before it explores, Bugpatrol checks what this machine can run. Desktop needs Linux and Xvfb, Electron on Linux needs a display or Xvfb, Android needs a running emulator or device in `adb devices`, and iOS needs macOS and a booted simulator. Bugpatrol never starts an emulator or a simulator. A claim for a platform the machine cannot run is `untested`, and the reason names what is missing, for example "No Android emulator runs on this machine." When the app itself cannot run there, Bugpatrol starts nothing, posts the review with every claim `untested`, and exits with success.

When both replays have a recording, the review shows a GIF of each build, with a link to the full MP4 under it. An MP4 or a cast over 10 MB stays off GitHub, because GitHub serves a file that large as a download. The review then names its path in the run directory, and the dashboard plays it. A GIF is at most 15 seconds, 8 to 10 frames a second, 640 px wide and 2 MB. Bugpatrol cuts the frame rate first, then the length, and keeps the end of the replay, where the result is. A recording that still does not fit, or a driver that cannot record, gives the last screen of that build instead, and the review folds the screenshot of each step below. The GIFs and the MP4s go to the assets branch next to the screenshots. The MP4s also stay in `.bugpatrol/runs/reviews/pr-<number>/<claim>/`.

Recording needs `ffmpeg` on the `PATH`. Without it, Bugpatrol logs why and the review shows screenshots, so `ffmpeg` is optional. Install it with your package manager, for example `brew install ffmpeg` or `apt-get install ffmpeg`. On iOS and Android the simulator or emulator records the replay itself, through `xcrun simctl io recordVideo` or `adb shell screenrecord`, so the MP4 needs no `ffmpeg` but the GIF does. Android stops a recording after 3 minutes, so the video of a longer replay misses its end. A recording holds the same pixels as the screenshots, so it hides a secret exactly where a screenshot does: in a password field, and nowhere else. Keep secrets out of the screens that a claim flow passes through.

### Claims of a command line app

With `app.platform: cli`, the app is a command line tool, and each step of a claim routine runs one command. Bugpatrol runs the command in a terminal of 80 by 24 (`app.connect.cli.cols` and `rows`) from the worktree of the build, and stops it after `app.connect.cli.timeoutMs` (60 seconds by default). A command that waits for input gets the text that the explorer gave it, typed at the start. The terminal comes from the `pty` module of `python3`, the same way on macOS and Linux, so `python3` must be on the `PATH`.

A full screen terminal UI stays open across steps instead. The routine starts it, sends it keys (`enter`, `escape`, `ctrl+p`, arrows, or text), waits for text on its screen, and stops it, and each step sees the screen that the program shows at that moment. The checks on the output of a step then apply to that screen. A stop, the end of the replay, or a crash of Bugpatrol kills the program and every process that it started.

When the explorer saves the flow of a claim, it can add exact checks on the last command: its exit code, texts that the output must have, and texts that it must not have. Each check gives the same result on each run, so a claim with checks gets its verdict from them, with no judge. The checks must pass on the pull request build for `proven`, and one that fails gives `not-proven`. The evidence is `assertion`. The review shows a table of each check on both builds. With `agents.review.block` on, Bugpatrol runs the commands of a disproof a second time, and only the same results fail the check run. Different results make the claim `untested`, as a flaky replay.

Each replay records the terminal as an asciicast v2 file, `<build>.cast` next to the screenshots. Bugpatrol draws the cast into the GIF of the review itself, with the Terminus bitmap font, so it needs no `ffmpeg` and no browser. The GIF is 640 px wide and at most 15 seconds and 2 MB. Bugpatrol cuts each pause to 2 seconds at most, and a cast that is still too long plays faster. Unlike a video, the GIF keeps the start of the cast, since the start shows the command. A link under each GIF opens the cast, and the dashboard plays it.

Bugpatrol redacts the secrets of `app.secrets` from the output line by line, before the screen, the cast, the GIF, or the explorer sees it. A secret that a command prints in two pieces is still redacted, unless a line break splits it.

### Claims of an API

With `app.platform: api`, each step of a claim routine is one HTTP request, sent for real to the API of each build. When the explorer saves the flow of a claim, it can add exact checks on the last response: its status code, texts that the body must have, and texts that it must not have. They work like the checks of a command line app. They decide the verdict with no judge, the evidence is `assertion`, and the review shows a table of each check on both builds. A failed status check names the status that the build gave, for example `Failed, the status is 200`.

Each replay records its requests and responses as an asciicast v2 file, `<build>.cast`, and the review shows its GIF for each build, drawn the same way as for a command line app, so it needs no `ffmpeg`. The terminal is 100 by 30, wide enough for indented JSON, so the GIF is 800 px wide. The recording shows the method, path, and body of each request, then the status, content type, and body of the response. A request that got no response shows why, for example a timeout. Request headers show by name, and the value of each credential header is `[redacted]`. Bugpatrol writes `[redacted]` for each JSON value whose key ends in `token`, `password`, `secret`, `authorization` or `cookie`, and replaces the value of each secret of `app.secrets` with its `{{NAME}}`, before the recording sees the text.

### Claims that a behavior stays the same

Some claims say that two builds behave the same, such as a refactor, or a new pagination that returns the same data. For those, on a command line app or an API, the explorer saves the claim flow with `same` set instead of exact checks. Bugpatrol replays the same commands or requests on both builds and diffs what each one gave: the exit code and the output of a command, or the status, the content type and the body of a response.

Before the diff, Bugpatrol normalises each output, so a value that changes on every run does not count as a change:

- JSON bodies get their keys sorted.
- ISO 8601 times and HTTP dates become `<time>`.
- UUIDs become `<uuid>`, and hex ids of 24 or more digits become `<hex>`.
- Unix times in seconds or milliseconds (10 or 13 digits) become `<epoch>`.
- Durations such as `12ms` or `1.5s` become `<duration>`.
- Spaces at the end of a line are dropped.

Equal outputs give `proven`. Any difference gives `not-proven`, and the review shows the changed lines of each output that differs, base lines after `-` and pull request lines after `+`. The review lists the rules under each claim. The evidence is `assertion`, so with blocking on a diff can fail the check, but only after Bugpatrol replays the flow a second time on both builds and each build gives the same outputs as on its first replay.

A replay that stops partway on the pull request build makes the claim `untested`, never `not-proven`. A base build that stops partway is evidence: the judge sees where it stopped, and a new control is often missing there. An app that does not start on either build stops the review with an error, as above.

To choose the claims yourself, add a `Claims` heading to the pull request description with a list under it:

```markdown
## Claims

- The page goes dark when the dark mode switch changes.
- `GET /projects/:id` returns 404 for a missing project.
```

Bugpatrol keeps each list item as written. The judge only marks where a test of each item runs, and whether a test can show it at all. Without that section, the judge writes the claims from the title, the description, the commits, the issues that the pull request closes, and the diff. A claim with nothing to see, such as "clean up the code", goes in a folded list with the reason, and Bugpatrol does not test it.

### Issues that Bugpatrol filed

A pull request that closes a Bugpatrol issue gets one more claim, "Fixes #12: <issue title>". Bugpatrol reads the routine id from the hidden line in the issue body and loads the routine from `.bugpatrol/routines/` of the checkout, or from `.bugpatrol/<profile>/routines/` when the line names a profile, so a fresh clone in CI finds it. Only a review with the same profile replays it: a review with another config lists the claim as untested and names the profile to review with. The explorer and the judge play no part in this claim. Bugpatrol replays the repro routine on both builds and decides from the routine's bug check alone.

The explorer writes the bug check when it reports the bug, and Bugpatrol checks it against the screen right then. It has up to three parts, and each part that is set must hold at the end of a full replay:

| Part | The bug shows when |
| --- | --- |
| `shows` | The last screen has this text, in an element's name, text, value or test id, or in the status, headers, or body of an API response |
| `lacks` | The last screen does not have this text |
| `error` | A console or network error during the replay has this text |

| Base build | Pull request build | Verdict |
| --- | --- | --- |
| The bug shows | The bug does not show | `proven`, evidence `replay` |
| The bug shows | The bug shows | `not-proven`, evidence `replay` |
| The bug does not show, or the replay stops | any | `untested`: the repro no longer reproduces on the base build |

A stale repro never counts as proof. An issue filed before the bug check existed has a routine with no check, and its claim is `untested` with the reason. So is an issue whose routine is missing from the checkout. With [blocking](#block-a-merge-on-a-disproved-claim) on, a `not-proven` repro gets the second replay like any other replayed claim, and both replays must show the bug before the check fails.

### Speed claims and benchmarks

A claim such as "p99 drops from 2.4s to 21ms" needs a measurement, and Bugpatrol measures only with benchmarks that you declare in `agents.review.benches` (see [Configuration](configuration.md)). Each benchmark has a command (a k6 script, a hyperfine command, a page load trace), the metric it prints, a `parse` regular expression whose first group is the number, and whether lower or higher is better.

Before the explorer starts, the judge picks which declared benchmarks measure which claims. It can name a declared benchmark only, and the explorer does not test a claim that a benchmark measures. Bugpatrol then checks out both builds and runs each picked command in the worktree of each build, in turn: base, pull request, base, pull request, `runs` times on each (5 by default). Taking turns means a runner that slows down partway slows both builds alike. The command starts whatever it measures, because Bugpatrol does not start the app for a benchmark.

The review shows the median and the spread (lowest to highest) of each build, and folds the command and each number below. The judge compares the numbers with the claim and gives the verdict. When the two spreads overlap, the difference may be noise, so the verdict is at most `partly-proven`: a `proven` or a `not-proven` from the judge becomes `partly-proven`. The evidence is `bench`. A benchmark never fails a check, because runner noise must never block a merge. A command that fails, or prints no number that `parse` matches, leaves its claims `untested` with the reason.

`agents.review.maxSteps`, `agents.review.budgetUsd` and `agents.review.timeoutMs` limit the whole claim check of one review, across its sessions: the judge that writes or marks the claims, the judge that picks the benchmarks, the judge that gives the verdicts, the replays and the benchmarks. The explorer finds the claim flows in the same session that tests the diff. Its tool calls from `start_claim` until the claim is saved count against the claim check, with the same share of its cost, and the rest of that session stays under `agents.explorer`. The replays and the benchmarks use no model, so only the time limit stops them. When a limit runs out, each claim left over is `untested`, and the reason names the limit. The review record in `.bugpatrol/runs/reviews/pr-<number>.json` keeps the claims next to the findings, and `--dry-run` writes them to the local review file, with the screenshots at their local paths. When the last review of the same commit ran without the claim check, `--claims` tests the commit again.

### Block a merge on a disproved claim

The claim check only comments by default. To let it fail a check, set `agents.review.block: true`. Then `review` sets one check run, `Bugpatrol claim check`, on the pull request commit.

Only a deterministic disproof fails that check: a `not-proven` verdict whose evidence is `replay` or `assertion`, so code decided it with no model. A verdict that the judge gave is `explored`, even when it read the screens of a replay, and it never fails the check. Neither does a `bench` verdict.

Before a disproof counts, Bugpatrol replays it a second time on the pull request build. An issue repro and a claim that a behavior stays the same rest on both builds, so their second replay also runs on the base build. The second replay must give the same results that code decides as the first: it stops at the same step, the bug check gives the same answer, and the exact checks and the normalised outputs match. Bugpatrol does not compare screenshots, so a clock on the screen does not matter. If a result differs, the verdict becomes `untested` with the reason "Flaky replay" ([ADR 0007](adr/0007-only-a-repeated-replay-blocks.md)).

| Result | Check run | Exit code of `review` |
| --- | --- | --- |
| No deterministic disproof | `neutral` | 0 |
| A disproof that the second replay repeated | `failure`, with each claim, what Bugpatrol saw, and the evidence | 1 |
| The app did not start | none | 4 |

With `block` off, `review` sets no check and exits 0 when it only comments. The token needs `checks: write` to set the check. Without it, Bugpatrol logs that it could not set the check, and the exit code still carries the result.

## Troubleshooting

### Scheduled explore and judge

Run exploration and judging from a scheduled workflow with a disposable checkout and the same committed
profile used locally. Install the profile's app dependencies and driver runtime before the doctor step.
This example uses model runtimes configured for OpenRouter. Keep credentials in repository or environment
secrets, and leave publishing off until the findings have been reviewed:

```yaml
name: Bugpatrol explore
on:
  schedule: [{ cron: '17 3 * * *' }]
  workflow_dispatch:
permissions: { contents: read }
jobs:
  explore:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    env:
      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
        with: { persist-credentials: false }
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4
        with: { node-version: 22 }
      - run: npx -y bugpatrol@latest doctor --config .bugpatrol/bugpatrol.yml
      - run: npx -y bugpatrol@latest explore --config .bugpatrol/bugpatrol.yml --steps 30
      - run: npx -y bugpatrol@latest judge --config .bugpatrol/bugpatrol.yml
      - uses: actions/upload-artifact@65c4c4a1ddee5b72f698fdd19549f0f0fb45cf08 # v4
        if: always()
        with:
          name: bugpatrol-runs
          path: .bugpatrol/runs/
```

Use the repository's package-manager runner when its manifest requires one, as described in the skill.
Review `.bugpatrol/runs/` as an artifact or run `issue list` in a follow-up job before publishing.

| Message | Action |
| --- | --- |
| `GitHub is off` | Set `agents.github.enabled: true`, or use `publish --dry-run` |
| `the gh CLI is not installed` | Install it from https://cli.github.com |
| `gh cannot read <repo>` | The rest of the message is gh's own. For `HTTP 401` or a login prompt, run `gh auth login`. For `HTTP 404`, check `agents.github.repo` and that the credentials can see the repo |
| `PR #<n> comes from a fork` | A review runs the code of the pull request. Read the diff, then add `--allow-fork` |
| `A patrol runs (pid <n>)` | Stop the patrol, or run `review` when the patrol waits for a new commit |
| `unpublished` | The publisher stopped or finished before it published or skipped the item. The line gives the reason. Fix the cause and run `publish` again |
| `Nothing to publish` | No item matches the table in [What Bugpatrol publishes](#what-bugpatrol-publishes). Run `bugpatrol issue list`, and check the severities and the fixes |
| The commit hook rejected a commit | The fixer gets a lesson with the hook error. Fix the hook error in the worktree, or run `bugpatrol fix --issue <id>` again |
| The images do not show | The repo is private, and the reader is not signed in to GitHub, or has no access |
