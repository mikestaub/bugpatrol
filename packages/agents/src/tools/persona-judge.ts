import { appendFile } from 'node:fs/promises';
import {
  type Candidate,
  type FrictionObservation,
  type FrictionTheme,
  fitLesson,
  type Issue,
  isSessionEligible,
  paths,
  shortHash,
} from '@bugpatrol/core';
import { z } from 'zod';
import { evidenceParts } from '../evidence.js';
import type { AgentSession } from '../session.js';
import type { Tool, ToolResult } from '../types.js';

const words = z.string().trim().min(1);
const review = z.strictObject({ session_id: words });
const check = review.extend({ outcome: z.enum(['goal_met', 'not_met', 'gave_up']), reason: words });
const reroute = z.strictObject({
  candidate_id: words,
  expectation: words,
  what_happened: words,
  consequence: words,
  recovery: words,
  attempts: z.number().int().nonnegative(),
});
const triage = z.strictObject({
  theme_id: words.describe('Stable semantic identifier. Reuse an existing id for the same cause.'),
  observation_ids: z.array(words).min(1),
  title: words,
  consequence: words,
  severity: z.enum(['cosmetic', 'minor', 'major', 'critical']),
  decision: z.enum(['file_issue', 'watch', 'dismiss']),
  reason: words,
  confidence: z.number().min(0).max(1).optional(),
  malfunction: z.enum(['tool_misfire', 'wrong_element', 'agent_error']).optional(),
});
const reply = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], isError });

export function misunderstanding(reason: string): boolean {
  return /misunderst|misinterpret|confus|intended|by design|as designed|did(n't| not) understand|works as expected/i.test(
    reason,
  );
}

export function personaJudgeTools(
  session: AgentSession,
  ids: string[],
  runtime: string,
  pending: () => Promise<Candidate[]>,
): Tool[] {
  const { workspace } = session;
  const reviewed = new Set<string>();
  async function get(id: string) {
    if (!ids.includes(id)) return undefined;
    const record = await workspace.readSession(id);
    return record?.persona && record.profile === workspace.profile && isSessionEligible(record) ? record : undefined;
  }
  return [
    {
      name: 'review_persona_session',
      description: 'Inspect the task, success criteria, finish_task claim and final evidence.',
      inputSchema: z.toJSONSchema(review),
      async run(input) {
        const record = await get(review.parse(input).session_id);
        if (!record) return reply('Unknown or quarantined persona session.', true);
        const evidence = record.finalEvidence ? await evidenceParts(session.root, record.finalEvidence) : [];
        if (evidence.length && record.personaSuccess) reviewed.add(record.id);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                persona: record.persona,
                goal: record.personaGoal,
                success: record.personaSuccess,
                finish_task: record.personaReport ?? null,
                evidenceAvailable: !!evidence.length,
              }),
            },
            ...evidence,
          ],
        };
      },
    },
    {
      name: 'judge_persona_outcome',
      description:
        'Verify or correct a finish_task claim using the final evidence. Explain the comparison with success.',
      inputSchema: z.toJSONSchema(check),
      async run(input) {
        const { session_id: id, outcome, reason } = check.parse(input);
        const record = await get(id);
        const report = record?.personaReport;
        if (!report || !reviewed.has(id))
          return reply('Requires finish_task and review_persona_session with final evidence.', true);
        await workspace.updateSession(id, {
          personaReport: {
            ...report,
            claimedOutcome: report.claimedOutcome ?? report.outcome,
            outcome,
            successJudged: true,
            successCheckReason: session.vars.redact(reason) as string,
          },
          outcomeStatus: 'tested',
          outcomeReason: session.vars.redact(reason) as string,
        });
        return reply('Checked task outcome.');
      },
    },
    {
      name: 'reroute_to_friction',
      description: 'Convert a misunderstood interaction into friction. Preserve the expectation, result and cost.',
      inputSchema: z.toJSONSchema(reroute),
      async run(input) {
        const { candidate_id, ...fields } = reroute.parse(input);
        const candidate = (await pending()).find((c) => c.id === candidate_id);
        const record = candidate && (await get(candidate.sessionId));
        if (!candidate || !record?.persona || !record.personaGoal)
          return reply('Expected a pending persona candidate.', true);
        const capture = candidate.evidence.capture;
        const observation: FrictionObservation = {
          ...fields,
          id: candidate_id,
          sessionId: record.id,
          persona: record.persona,
          goal: record.personaGoal,
          commit: record.revision,
          night: record.night ?? record.id,
          eligibility: 'eligible',
          screen: candidate.screenId ?? 'unrecorded',
          screenshots: capture.kind === 'image' ? [capture.screenshot] : [],
        };
        await workspace.appendFriction(session.vars.redact(observation) as FrictionObservation);
        await appendFile(
          paths.sessionDecisions(session.root, record.id, workspace.profile),
          `${JSON.stringify({
            candidateId: candidate_id,
            decision: 'friction',
            reason: fields.consequence,
            at: new Date().toISOString(),
          })}\n`,
        );
        return reply(`Recorded friction ${candidate_id}. Include it in triage.`);
      },
    },
    {
      name: 'list_friction',
      description: 'List eligible observations and prior semantic themes, including watched and closed themes.',
      inputSchema: z.toJSONSchema(z.strictObject({})),
      async run() {
        return reply(
          JSON.stringify({
            observations: (await workspace.readFriction()).filter((o) => o.eligibility === 'eligible'),
            themes: Object.values((await workspace.readFrictionThemes()).themes),
          }),
        );
      },
    },
    {
      name: 'triage_friction_theme',
      description:
        'Group observations by meaning. Dismiss only a proven agent malfunction with confidence and malfunction type.',
      inputSchema: z.toJSONSchema(triage),
      async run(input) {
        const {
          theme_id: id,
          observation_ids,
          title,
          consequence,
          severity,
          reason,
          confidence,
          malfunction,
          decision,
        } = triage.parse(session.vars.redact(input));
        const file = await workspace.readFrictionThemes();
        const prior = Object.hasOwn(file.themes, id) ? file.themes[id] : undefined;
        const raw = await workspace.readFriction();
        const eligible = raw.filter((o) => o.eligibility === 'eligible');
        const selected = eligible.filter((o) => observation_ids.includes(o.id));
        if (!selected.length || selected.length !== new Set(observation_ids).size)
          return reply('Unknown or quarantined observation.', true);
        const assigned = Object.values(file.themes).find(
          (theme) => theme.id !== id && theme.observationIds.some((key) => observation_ids.includes(key)),
        );
        if (assigned) return reply(`Already assigned to ${assigned.id}. Reuse that theme for this observation.`, true);
        const people = new Set(selected.map((o) => o.persona));
        const person = selected[0]!.persona;
        if (prior?.persona && (prior.persona !== person || people.size !== 1))
          return reply('Use a separate theme for a persona-specific dismissal.', true);
        if (decision === 'dismiss') {
          if (
            !malfunction ||
            (confidence ?? 0) < 0.85 ||
            misunderstanding(reason) ||
            people.size !== 1 ||
            (prior && prior.status !== 'dismissed') ||
            selected.some((o) => o.id.startsWith('can_'))
          )
            return reply(
              'Dismiss only a single persona’s proven agent malfunction at confidence >= 0.85. Watch misunderstandings.',
              true,
            );
          await workspace.upsertLessons([
            {
              role: 'explorer',
              source: 'dismissal',
              scope: `persona:${person}`,
              text: fitLesson(`${title} — ${reason}`),
            },
          ]);
        }
        const observationIds = [
          ...new Set([
            ...(prior?.status === 'dismissed' && decision !== 'dismiss' ? [] : (prior?.observationIds ?? [])),
            ...observation_ids,
          ]),
        ];
        const observations = eligible.filter((o) => observationIds.includes(o.id));
        // Shared state remembers eligible counts without copying the raw log. Local eligibility always wins.
        const local = new Set(raw.map((o) => o.id));
        const sightings = [
          ...(prior?.sightings ?? []).filter((s) => observationIds.includes(s.id) && !local.has(s.id)),
          ...observations.map(({ id, persona, night }) => ({ id, persona, night })),
        ];
        let threshold =
          new Set(sightings.map((s) => s.persona)).size >= 2 || new Set(sightings.map((s) => s.night)).size >= 2;
        for (const observation of observations) {
          const report = await workspace.readSessionReport(observation.sessionId);
          if (
            report?.outcome === 'gave_up' &&
            (report.final_friction?.id === observation.id ||
              (!report.final_friction && eligible.filter((o) => o.sessionId === observation.sessionId).length === 1))
          )
            threshold = true;
        }
        const existing = prior?.issueId ? await workspace.readIssue(prior.issueId) : undefined;
        const closed =
          prior?.status === 'not_planned' ||
          existing?.github?.stateReason === 'not_planned' ||
          existing?.status === 'dismissed';
        const fileIssue = !closed && (!!existing || (decision === 'file_issue' && threshold));
        const theme: FrictionTheme = {
          id,
          title,
          consequence,
          severity,
          reason,
          observationIds,
          sightings,
          decision: fileIssue || closed ? 'file_issue' : decision === 'dismiss' ? 'dismiss' : 'watch',
          status: closed ? 'not_planned' : fileIssue ? 'filed' : decision === 'dismiss' ? 'dismissed' : 'watch',
          ...(decision === 'dismiss' && { persona: person }),
          issueId: prior?.issueId,
        };
        if (fileIssue) {
          const fingerprint = shortHash(`friction:${id}`);
          const now = new Date().toISOString();
          const screenshots = [...new Set(observations.flatMap((o) => o.screenshots))];
          const body = [
            consequence,
            ...observations.map(
              (o) => `- ${o.persona} on ${o.screen} expected ${o.expectation}. ${o.what_happened}. ${o.consequence}`,
            ),
          ].join('\n');
          const issue: Issue = {
            version: 1,
            id: `iss_${fingerprint}`,
            fingerprint,
            kind: 'friction',
            themeId: id,
            status: 'new',
            candidateIds: [],
            firstSeenAt: now,
            evidence: {
              capture: screenshots[0]
                ? { kind: 'image', screenshot: screenshots[0] }
                : { kind: 'diagnostic', summary: title, excerpt: body },
            },
            ...existing,
            title,
            body,
            severity,
            consequence,
            screenshots,
            observationIds,
            occurrences: sightings.length,
            lastSeenAt: now,
            judgement: { by: runtime, at: now, reason },
          };
          await workspace.saveIssue(issue);
          theme.issueId = issue.id;
          session.emit({ kind: 'issue', summary: `Friction: ${title}` });
        }
        file.themes = { ...file.themes, [id]: theme };
        await workspace.writeFrictionThemes(file);
        return reply(
          theme.status === 'watch'
            ? 'watch: awaiting two personas, two nights or goal abandonment.'
            : String(theme.status),
        );
      },
    },
  ];
}
