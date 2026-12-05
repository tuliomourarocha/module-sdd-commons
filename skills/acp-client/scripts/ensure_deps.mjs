#!/usr/bin/env node
/**
 * ensure_deps.mjs — bootstrap idempotente das dependências do fluxo ACP.
 *
 * Verifica e, se ausente, instala (método oficial de cada uma):
 *   - lavish-axi   → npm install -g lavish-axi          (console HTML do usuário)
 *   - codegraph    → npm install -g @colbymchenry/codegraph
 *   - rtk          → brew install rtk-ai/tap/rtk | curl installer (verifica rtk gain
 *                    p/ descartar o "Rust Type Kit" homônimo)
 *   - opencode     → curl -fsSL https://opencode.ai/install | bash (o AGENT do ACP)
 *   - codex-acp, claude-agent-acp → adaptadores npm do Agent Client Protocol
 *
 * Uso:
 *   node ensure_deps.mjs                 # garante tudo (idempotente)
 *   node ensure_deps.mjs --only lavish   # garante uma
 *   node ensure_deps.mjs --doctor        # só diagnostico, não instala
 *   node ensure_deps.mjs --json          # saída máquina
 *
 * Acionado automaticamente pelo acp_client.mjs no startup (opt-out:
 * --no-ensure ou env ACP_SKIP_ENSURE=1). Instalação é falha-em-aberto:
 * dependência que falha não derruba o run — vira warning + hint.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { AGENT_PRESETS, findExecutable } from "./acp_agents.mjs";

const exec = promisify(execFile);
const firstLine = (value) => value.trim().split("\n")[0];

async function probe(name, args = ["--version"]) {
  try {
    return await exec(name, args, { encoding: "utf8", timeout: 15_000 });
  } catch (error) {
    return { stdout: error.stdout ?? "", stderr: error.stderr ?? "", error };
  }
}

function versionOf({ stdout, stderr, error }) {
  return error ? null : firstLine(stdout || stderr);
}

async function checkDependency({ id, versionArgs, validate }) {
  const executable = findExecutable(id);
  const result = await probe(id, versionArgs);
  let version = versionOf(result);
  if (version && validate) version = await validate(version);
  return { version, result, executable };
}

function checkError(name, { stdout, stderr, error }) {
  const failure = typeof error?.code === "number" ? `código ${error.code}` : error?.message;
  const detail = firstLine(stderr || stdout || failure || "código desconhecido");
  return `${name} existe no PATH, mas não iniciou: ${detail}`;
}

const npmInstall = async (pkg, log, opts) =>
  run(versionOf(await probe("npm")) ? ["npm", "install", "-g", pkg] : null, log, opts);

const DEPS = [
  {
    id: "lavish-axi",
    install: (log, o) => npmInstall("lavish-axi", log, o),
    fallbackHint: "npx -y lavish-axi (AXI: funciona on-demand sem install global)",
    required: false,
  },
  {
    id: "codegraph",
    install: (log, o) => npmInstall("@colbymchenry/codegraph", log, o),
    fallbackHint: "opencode mcp add codegraph --env CODEGRAPH_TELEMETRY=0 -- codegraph serve --mcp",
    required: false,
  },
  {
    id: "rtk",
    // rtk correto valida com `rtk gain` (dashboard) — descarta o Rust Type Kit homônimo
    validate: async (version) => {
      const { stderr, error } = await probe("rtk", ["gain"]);
      if (!error) return version;
      const detail = firstLine(stderr || (typeof error.code === "number" ? "erro desconhecido" : error.message));
      return `${version} (aviso: 'rtk gain' falhou: ${detail})`;
    },
    install: async (log, o) => {
      if (versionOf(await probe("brew"))) return run(["brew", "install", "rtk-ai/tap/rtk"], log, o);
      log("sem brew — usando installer oficial (curl)");
      return run(["sh", "-c", "curl -fsSL raw.githubusercontent.com/rtk-ai/rtk/master/install.sh | sh"], log, o);
    },
    fallbackHint: "curl -fsSL raw.githubusercontent.com/rtk-ai/rtk/master/install.sh | sh",
    required: false,
  },
  {
    id: "opencode",
    install: (log, o) => {
      log("instalando opencode via installer oficial…");
      return run(["sh", "-c", "curl -fsSL https://opencode.ai/install | bash"], log, o);
    },
    fallbackHint: "curl -fsSL https://opencode.ai/install | bash",
    required: true, // o agente default do ACP
  },
  ...[AGENT_PRESETS.codex, AGENT_PRESETS.claude].map(({ command, pkg, platform }) => ({
    id: command,
    versionArgs: platform === "claude" ? ["--cli", "--version"] : ["--version"],
    install: (log, o) => npmInstall(pkg, log, o),
    fallbackHint: `npx -y ${pkg}`,
    required: false,
  })),
];

function run(cmd, log, { inherit = false } = {}) {
  if (!cmd) return { ok: false, error: "nenhum método de install disponível" };
  try {
    const out = execFileSync(cmd[0], cmd.slice(1), {
      encoding: "utf8",
      // install com progresso ao vivo — execução bloqueante sem saída parece tela travada
      stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      timeout: 600_000,
    });
    log?.((out || "").split("\n").slice(-3).join(" ").trim());
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.stderr || err.message || err).split("\n").slice(-3).join(" ").trim() };
  }
}

export async function ensureDeps({ only = null, exclude = [], doctor = false, log = console.error, inherit = true } = {}) {
  const deps = DEPS.filter((dep) => !exclude.includes(dep.id) && (!only || dep.id.startsWith(only)));
  const checks = await Promise.all(deps.map(checkDependency));
  const results = [];
  for (const [index, dep] of deps.entries()) {
    const checked = checks[index];
    let { version, result } = checked;
    const executable = !version && findExecutable(dep.id);
    // Uma instalação anterior pode ter disponibilizado o executável após a sondagem.
    if (executable && executable !== checked.executable) {
      ({ version, result } = await checkDependency(dep));
    }
    let action = "ok";
    if (!version && executable) {
      action = "falhou";
      log(`[ensure-deps] ${checkError(dep.id, result)}. Verifique permissões e configuração; a instalação não será repetida.`);
    } else if (!version && !doctor) {
      log(`[ensure-deps] ${dep.id} ausente — instalando…`);
      const r = await dep.install((s) => log(`[ensure-deps] ${dep.id}: ${s}`), { inherit });
      ({ version } = await checkDependency(dep));
      action = r.ok && version ? "instalado" : "falhou";
      if (action === "falhou") log(`[ensure-deps] ${dep.id} NÃO instalado (${r.error ?? "?"}). Hint: ${dep.fallbackHint}`);
    } else if (!version && doctor) {
      action = "ausente";
      log(`[ensure-deps] ${dep.id} ausente. Hint: ${dep.fallbackHint}`);
    }
    results.push({ id: dep.id, version: version ?? null, action, required: dep.required });
    if (version) log(`[ensure-deps] ${dep.id} ${version}`);
  }
  return results;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (isMain) {
  const a = process.argv.slice(2);
  const only = a.includes("--only") ? a[a.indexOf("--only") + 1] : null;
  const doctor = a.includes("--doctor");
  const json = a.includes("--json");
  const results = await ensureDeps({ only, doctor });
  if (json) console.log(JSON.stringify(results));
  const blocked = results.some((r) => r.required && !r.version);
  process.exit(blocked ? 4 : 0);
}
