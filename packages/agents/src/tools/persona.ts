import { randomUUID } from 'node:crypto';
import type { FrictionObservation, Persona, PersonaSessionReport } from '@bugpatrol/core';
import { z } from 'zod';
import type { AgentSession } from '../session.js';
import { isExplorerAction, type Tool, type ToolResult } from '../types.js';

const words = z.string().trim().min(1);
const wrongTurn = z.strictObject({ expectation: words, what_happened: words });
const friction = z.strictObject({
  ...wrongTurn.shape,
  screen: words.optional(),
  attempts: z.number().int().nonnegative(),
  recovery: words,
  consequence: words.describe('One sentence explaining what this cost the person.'),
});
const report = z.strictObject({
  outcome: z.enum(['goal_met', 'not_met', 'gave_up']),
  wrong_turns: z.array(wrongTurn),
  recovery: words,
  first_change: words,
  final_friction: friction.optional(),
});
const reply = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });

function withExpectation(session: AgentSession, tool: Tool): Tool {
  const properties = tool.inputSchema.properties as Record<string, unknown>;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...properties,
        expectation: { type: 'string', description: 'What you expect to happen before acting.' },
      },
    },
    async run({ expectation, ...input }) {
      if (expectation !== undefined) {
        const stated = session.vars.redact(words.parse(expectation)) as string;
        // The normal event sink is asynchronous. Wait for this write before dispatching the action.
        await session.workspace.appendEvent(session.sessionId, {
          role: 'explorer',
          sessionId: session.sessionId,
          kind: 'thought',
          tool: tool.name,
          summary: `Expectation: ${stated}`,
          input: { expectation: stated },
        });
      }
      return tool.run(input);
    },
  };
}

export function personaTools(session: AgentSession, persona: Persona, tools: Tool[]): Tool[] {
  const { workspace, sessionId } = session;
  async function record(input: z.infer<typeof friction>): Promise<FrictionObservation> {
    const header = await workspace.readSession(sessionId);
    const observation: FrictionObservation = {
      ...input,
      id: randomUUID(),
      persona: persona.name,
      goal: persona.goal,
      sessionId,
      commit: header?.revision,
      night: header?.night ?? sessionId,
      eligibility: header?.eligibility ?? 'quarantined',
      screen: input.screen || session.lastObservation?.title || session.lastObservation?.location || 'unrecorded',
      screenshots:
        session.lastObservation?.capture.kind === 'image' && session.lastCapture ? [session.lastCapture] : [],
    };
    const safe = session.vars.redact(observation) as FrictionObservation;
    await workspace.appendFriction(safe);
    return safe;
  }
  const available = tools
    .filter((tool) => !['save_routine', 'save_lesson', 'finish', 'accessibility_snapshot'].includes(tool.name))
    .map((tool) => (isExplorerAction(tool.name) ? withExpectation(session, tool) : tool));
  return [
    ...available,
    {
      name: 'report_friction',
      description: 'Record a hesitation, surprise, wrong turn, retry or abandonment and its consequence.',
      inputSchema: z.toJSONSchema(friction),
      async run(input) {
        await record(friction.parse(input));
        return reply('Recorded friction.');
      },
    },
    {
      name: 'finish_task',
      description: 'End the task with its visible outcome and any final friction in this call.',
      inputSchema: z.toJSONSchema(report),
      async run(input) {
        const { final_friction, ...fields } = report.parse(input);
        const result = session.vars.redact(fields) as PersonaSessionReport;
        if (final_friction) result.final_friction = await record(final_friction);
        await workspace.saveSessionReport(sessionId, result);
        return { ...reply(result.outcome), done: true };
      },
    },
  ];
}
