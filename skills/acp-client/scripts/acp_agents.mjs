import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

export const AGENT_PRESETS = {
  opencode: {
    command: "opencode", args: ["acp"], authHint: "opencode auth login",
    platform: "opencode", label: "OpenCode · ACP nativo",
  },
  codex: {
    command: "codex-acp", args: [], pkg: "@agentclientprotocol/codex-acp",
    authHint: "codex login", platform: "codex", label: "Codex · adaptador oficial",
  },
  claude: {
    command: "claude-agent-acp", args: [], pkg: "@agentclientprotocol/claude-agent-acp",
    authHint: "claude auth login", platform: "claude", label: "Claude Code · adaptador ACP",
  },
};

export function findExecutable(command) {
  return (process.env.PATH ?? "").split(path.delimiter).map((dir) => path.resolve(dir, command)).find((file) => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

export function resolveAgentPreset(agent, { noEnsure = false } = {}) {
  const preset = AGENT_PRESETS[agent];
  const command = findExecutable(preset.command);
  if (command) return { ...preset, command };
  if (!preset.pkg) return preset;
  const args = [...(noEnsure ? ["--offline"] : []), "-y", preset.pkg];
  return { ...preset, command: "npx", args };
}

export function depsExcludedFor(agent) {
  return Object.values(AGENT_PRESETS)
    .filter(({ platform }) => platform !== agent)
    .map(({ command }) => command);
}

export function authRequired(error) {
  return [-32000, -32003].includes(error.acpError?.code)
    || /\bauth(?:entication)?[ _-]+required\b|\bnot (?:logged in|authenticated)\b|\bplease (?:run \/login|log in)\b/i.test(error.message);
}
