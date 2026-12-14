# ADR 0010 — Personas and friction

**Status** Proposed

## Context

An explorer can learn a shortcut that hides a first-time user's difficulty.
A task can also fail while the software behaves as designed. Treating that
experience as a dismissed bug would teach future explorers to ignore it.

## Decision

Persona patrols start each task in a fresh app session with a bounded view of
the guide, map and routines. One judge reviews the eligible sessions together.
It compares each task report with the recorded success criteria and final
evidence. A checked report, a confirmed bug or an app crash establishes that
the task was tested. A partial attempt leaves the revision due for that persona.

The judge compares causes before merging persona reports. A fingerprint still
identifies the original GitHub issue. A second cause sharing that fingerprint
uses a stable hash of the fingerprint and cause key. Human closures follow
the issue. Automated dismissals stay within the persona.

Raw observations stay with local runs. The state branch shares semantic theme
decisions and the observation references needed to count distinct people and
nights. Local eligibility takes precedence over a saved observation reference.
The judge can watch a theme, file it after corroboration or abandonment, or
dismiss a well-evidenced agent malfunction for one persona.

## Consequences

Friction remains visible even when it describes intended behaviour. It has
its own publication threshold and label. It cannot trigger a fix or fail a
Check. Issues-only publication avoids pull-request calls. Running every
persona costs one explorer session per task plus the shared judge pass.

See [Personas and friction](../personas.md) for configuration and examples.
