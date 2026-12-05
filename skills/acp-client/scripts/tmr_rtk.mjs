import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findExecutable } from "./acp_agents.mjs";

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const codexHook = "rtk hook codex";

export function codexRtkEnv(env) {
  const config = JSON.parse(env.CODEX_CONFIG || "{}");
  const hooks = config.hooks ?? {};
  const preToolUse = hooks.PreToolUse ?? [];
  if (preToolUse.some((group) => group.matcher === "Bash" &&
    group.hooks?.some((hook) => hook.type === "command" && hook.command === codexHook))) return env;
  return { ...env, CODEX_CONFIG: JSON.stringify({ ...config, hooks: { ...hooks,
    PreToolUse: [...preToolUse, { matcher: "Bash", hooks: [{ type: "command", command: codexHook }] }],
  } }) };
}

export async function reviewCodexRtk(rpc, cwd, confirm, warn) {
  try {
    const { hooks } = await rpc.request("_codex/hooks/list", { cwd }, 5_000);
    const hook = hooks.find((item) => item.enabled && item.eventName === "preToolUse" &&
      item.matcher === "Bash" && item.command === codexHook);
    if (hook?.trustStatus === "trusted") return;
    if (hook && await confirm("Autorizar o hook do RTK no Codex?", "n", `PreToolUse · Bash\n${codexHook}\n${hook.currentHash}`)) {
      const { trusted } = await rpc.request("_codex/hooks/trust", { cwd, hooks: [{ key: hook.key, currentHash: hook.currentHash }] }, 5_000);
      if (trusted) return;
    }
    warn("O hook do RTK para esta sessão do Codex está desativado ou aguardando autorização.");
  } catch (error) {
    warn(`Codex ACP não confirmou o hook do RTK · ${error.message}`);
  }
}

// O executável intermediário mantém o hook nativo responsável pela reescrita.
// O arquivo temporário registra a decisão mesmo quando o harness captura o stderr.
export function observeRtk(report, warn) {
  if (process.env.RTK_VISIBILITY === "0" || process.env.RTK_DISABLED === "1") return null;
  if (process.platform === "win32") {
    warn("O registro por comando do RTK no TMR requer um ambiente Unix.");
    return null;
  }
  const rtk = findExecutable("rtk");
  if (!rtk) {
    warn("O executável do RTK não está no PATH do ACP.");
    return null;
  }
  const dir = mkdtempSync(path.join(process.env.SDD_TMR_TMP ?? os.tmpdir(), "rtk-"));
  const logFile = path.join(dir, "hooks.jsonl");
  const seen = new Set();
  let cursor = 0;
  let watcher;
  const drain = () => {
    const content = readFileSync(logFile);
    for (let end; (end = content.indexOf(10, cursor)) !== -1; cursor = end + 1) {
      const { id, ...event } = JSON.parse(content.toString("utf8", cursor, end));
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      report(event);
    }
  };
  try {
    writeFileSync(logFile, "", { mode: 0o600 });
    const audit = [process.execPath, fileURLToPath(import.meta.url), rtk, logFile].map(quote).join(" ");
    writeFileSync(path.join(dir, "rtk"), [
      "#!/bin/sh",
      'case "$1:$2" in',
      `  hook:claude|hook:codex|hook:opencode) exec ${audit} "$@" ;;`,
      "esac",
      `exec ${quote(rtk)} "$@"`,
      "",
    ].join("\n"), { mode: 0o700 });
    watcher = watch(logFile, () => {
      try { drain(); } catch (error) { warn(`Falha ao ler o log do RTK · ${error.message}`); }
    });
    watcher.on("error", (error) => warn(`Falha ao acompanhar o log do RTK · ${error.message}`));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    warn(`Registro de comandos do RTK indisponível · ${error.message}`);
    return null;
  }
  watcher.unref();
  return {
    env: { ...process.env, PATH: [dir, process.env.PATH].join(path.delimiter), SDD_TMR_RTK_AUDIT: "1" },
    close() {
      watcher.close();
      try { drain(); } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

function forwardHook([rtk, logFile, ...args]) {
  const readsStdin = args[1] !== "opencode" && args[2] !== "--help";
  const stdin = readsStdin ? readFileSync(0) : undefined;
  const result = spawnSync(rtk, args, { input: stdin, encoding: "utf8", timeout: 4000, maxBuffer: 2 * 1024 * 1024 });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.status ?? 1;

  if (args[2] === "--help" || (!readsStdin && args.length < 3)) return;
  let command = args.at(-1);
  try {
    const payload = readsStdin ? JSON.parse(stdin) : undefined;
    if (readsStdin) command = payload.tool_input?.command;
    if (typeof command !== "string" || !command.trim()) return;
    let status = "falhou";
    if (result.status === 0) {
      try {
        const answer = JSON.parse(result.stdout?.trim() || "{}");
        const rewritten = readsStdin ? answer.hookSpecificOutput?.updatedInput?.command : answer.command;
        status = rewritten && rewritten !== command ? "reescrito" : "sem reescrita";
      } catch {}
    }
    appendFileSync(logFile, JSON.stringify({ id: payload?.tool_use_id, status, command: command.trim().replace(/\s*\n\s*/g, " ").slice(0, 500) }) + "\n");
  } catch {
    // A observabilidade não deve alterar a resposta do hook ao harness.
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  forwardHook(process.argv.slice(2));
}
