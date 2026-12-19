import type { AgentRole } from '../types/agents.js';

/**
 * Local agent CLIs that can run a role (ADR 0005). A preset is the command a
 * role needs: the explorer and the judge act only through the Bugpatrol MCP
 * tools, so their command loads `{mcp}`, pre-approves those tools, and, where
 * the CLI allows it, turns its own file and shell tools off. The
 * fixer edits files and runs the repo's tests in its worktree, so its command
 * uses the CLI's auto permission mode, or skips the prompts when the CLI has
 * no auto mode.
 *
 * `use: claude` in bugpatrol.yml expands to the preset for that role. A
 * `command` wins over the preset, for teams that need extra flags.
 */
export const CLI_AGENTS = ['claude', 'codex', 'kimi', 'opencode', 'pi'] as const;
export type CliAgent = (typeof CLI_AGENTS)[number];

const PRESETS: Record<CliAgent, { tools: string; fixer: string }> = {
  claude: {
    tools:
      "claude -p --output-format stream-json --verbose --tools '' --mcp-config {mcp} --strict-mcp-config --allowedTools mcp__bugpatrol",
    fixer: 'claude -p --output-format stream-json --verbose --permission-mode auto',
  },
  // `-c` parses its value as TOML and keeps a bare URL as a string.
  // `--ignore-user-config` keeps the operator's own `config.toml` out of the session, so none of their MCP servers
  // load beside the Bugpatrol one (a signed-in server would be reachable from an agent reading pull request
  // content); the login still comes from `CODEX_HOME`. A model is chosen with `-m` in a `command`.
  // `approval_policy=never` replaces the default prompt-only policy that `--ignore-user-config` would otherwise leave
  // in place: `codex exec` cannot answer a human prompt and exits before using the already-approved Bugpatrol tools.
  // `--approve-for-me` is the codex auto mode, in the workspace-write sandbox.
  codex: {
    tools:
      'codex exec --json --skip-git-repo-check --ignore-user-config -c approval_policy=never -c mcp_servers.bugpatrol.url={mcpUrl} -c mcp_servers.bugpatrol.default_tools_approval_mode=approve -',
    fixer: 'codex exec --json --skip-git-repo-check --approve-for-me -',
  },
  // Print mode approves tool calls on its own. The inline config gives kimi
  // only the URL, in the form its MCP loader expects.
  kimi: {
    tools: `kimi --quiet --mcp-config '{"mcpServers":{"bugpatrol":{"url":"'{mcpUrl}'"}}}'`,
    fixer: 'kimi --quiet --yolo',
  },
  // opencode 1.x (`opencode-ai`). The inline config denies every tool but the
  // Bugpatrol ones, and `--pure` keeps plugins out. Where the installed
  // opencode is 2.x, the run uses a pinned 1.x through npx
  // (packages/agents/src/runtime/opencode.ts).
  opencode: {
    tools: `OPENCODE_CONFIG_CONTENT='{"mcp":{"bugpatrol":{"type":"remote","url":"'{mcpUrl}'","oauth":false}},"permission":{"*":"deny","bugpatrol_*":"allow"}}' opencode run --pure --auto --format json`,
    fixer: 'opencode run --auto --format json',
  },
  // pi has no MCP of its own: `--mcp-config` comes from the pi-mcp-adapter
  // extension (`pi install npm:pi-mcp-adapter`).
  pi: {
    tools: 'pi -p --no-session --mcp-config {mcp}',
    fixer: 'pi -p --no-session',
  },
};

export function cliPreset(agent: CliAgent, role: AgentRole): string {
  return role === 'fixer' ? PRESETS[agent].fixer : PRESETS[agent].tools;
}
