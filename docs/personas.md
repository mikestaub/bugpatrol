# Personas and friction

A persona gives the explorer one task and a visible definition of success.
Commit one Markdown file per person in `.bugpatrol/personas/`. All profiles
read this directory. Give each person a unique name.

## Write a task

For example, save this as `.bugpatrol/personas/reader.md`.

```markdown
---
name: Sam
role: Library visitor
experience: new
goal: Find a book about trees and open it
success: The reader displays a page of a book about trees
patience: 2
maxSteps: 12
---
I usually browse by subject. I have never used this catalogue.
```

All seven fields are required. Use positive integers for patience (failed
attempts) and the step limit. Put background in the Markdown body. For a
second perspective, try a familiar reader returning to a saved page.

```markdown
---
name: Lee
role: Returning reader
experience: familiar
goal: Resume reading a saved book
success: The saved book opens at its bookmarked page
patience: 3
maxSteps: 15
---
I remember the library screen and expect to see my recently opened books.
```

## Configure patrol and issues-only publishing

Merge this example into `.bugpatrol/bugpatrol.yml` and set the repository.

```yaml
agents:
  explorer:
    personas:
      mode: all
  judge:
    enabled: true
  fixer:
    enabled: false
  github:
    enabled: true
    repo: owner/repository
    pullRequests: off
    labels: [bugpatrol]
    frictionLabel: friction
    frictionMinSeverity: minor
```

Run `bugpatrol patrol --once`. The default `all` runs each file in filename
order, with separate setup, driver and teardown for each person. One judge
reviews the eligible sessions from that night. Use `rotate` to run one person
at a time. Patrol remembers the last tested commit per person, so the next
person can test an unchanged commit. Use `--force` to repeat a revision.
The judge must be enabled. With `pullRequests: off`, publishing and sync
make no pull-request calls. The fixer setting independently controls local fixes.

## Limit prior knowledge

Keep safety instructions outside experience markers in the app guide.

```markdown
Use the sample account only. Never submit an order.

<!-- bugpatrol: experience familiar expert -->
The library has a saved books section.
<!-- /bugpatrol -->

<!-- bugpatrol: experience expert -->
Use the keyboard shortcut to reopen the last page.
<!-- /bugpatrol -->
```

A new visitor sees no map. A familiar visitor sees the map. Both can run
only `enter-app`. An expert can also run the other routines. Persona sessions
do not teach the shared map, save routines or reflect on lessons.

## Read the results

Open a persona session on the dashboard to compare the goal, success criteria,
judged outcome, wrong turns, recovery and first suggested change. The explorer
can include final friction in `finish_task` even at the step limit. A verified
report can say the person met the goal, missed it or gave up. A confirmed bug
or crash also counts as tested. Without evidence of either kind the attempt is
incomplete and a one-off patrol exits with infrastructure code 4.

The judge groups confusion by meaning. A misunderstanding of intended
behaviour goes to friction. A single observation stays on watch in the
summary and dashboard unless it caused abandonment. Two distinct people or
two distinct nights also qualify a theme for filing. Retries within a night
count once for that night. Quarantined observations never count.

Only a documented agent malfunction with confidence at least 0.85 can be
dismissed for that person. Repetition never suppresses a theme, authorizes
a fix or fails a Check. Closing a friction issue as **not planned** keeps
later observations on the theme without filing again. For bugs, the judge
compares causes before applying a closure to a matching title.

The default profile stores raw observations in
`.bugpatrol/runs/friction.jsonl`. The state branch shares
`friction-themes.json` and patrol progress. Raw logs and session reports
stay local.
