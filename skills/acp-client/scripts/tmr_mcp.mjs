import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);

export function mcpAgentEnv(env, platform, servers) {
  // O instalador também registra codegraph. O Codex deve usar a conexão da sessão
  // para o observador acompanhar o handshake, mantendo os demais MCPs configurados.
  if (platform === "codex" && servers.length) return { ...env, DISABLE_MCP_CONFIG_FILTERING: "true" };
  return env;
}

export function observeMcp(server, report) {
  const dir = mkdtempSync(path.join(tmpdir(), "sdd-mcp-"));
  const statusFile = path.join(dir, "status");
  const explorationFile = path.join(dir, "exploration");
  let previous = "connecting";
  report(previous);
  const update = () => {
    let status;
    try { status = readFileSync(statusFile, "utf8"); } catch { return; }
    if (!["connected", "failed"].includes(status) || status === previous) return;
    previous = status;
    report(status);
  };
  let watcher;
  try {
    watcher = watch(dir, update);
    watcher.on("error", () => watcher.close());
  } catch {
    // A leitura ao encerrar a sessão ainda registra o último estado.
  }
  return {
    server: { ...server, command: process.execPath, args: [script, statusFile, explorationFile, server.command, ...server.args] },
    update,
    hasExploration: () => existsSync(explorationFile),
    close() {
      watcher?.close();
      update();
      if (previous === "connecting") report("unconfirmed");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function explorationReturned(result) {
  if (result?.isError || !Array.isArray(result?.content)) return false;
  // CodeGraph can return setup guidance as a successful MCP message.
  return result.content.some((item) => {
    const text = item?.type === "text" && typeof item.text === "string" ? item.text.trim() : "";
    return text && !/^(?:No CodeGraph project is loaded|CodeGraph is not initialized|The project at .+ isn't indexed with codegraph)/i.test(text);
  });
}

function forwardMcp(statusFile, explorationFile, command, args) {
  const server = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map();
  const report = (status) => {
    try { writeFileSync(statusFile, status); } catch { /* sessão já encerrada */ }
  };
  const observe = (stream, handle) => createInterface({ input: stream }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message && typeof message === "object") handle(message);
  });
  // Observe as mensagens sem modificar o transporte stdio do MCP.
  observe(process.stdin, ({ id, method, params }) => {
    if (id == null) return;
    if (method === "initialize" || method === "tools/list" ||
        (method === "tools/call" && params?.name === "codegraph_explore")) pending.set(id, method);
  });
  observe(server.stdout, ({ id, method: serverMethod, result, error }) => {
    if (id == null || serverMethod !== undefined) return;
    const method = pending.get(id);
    pending.delete(id);
    if (method === "tools/call") {
      if (!error && explorationReturned(result)) {
        try { writeFileSync(explorationFile, ""); } catch { /* sessão já encerrada */ }
      }
    } else if (method && error) report("failed");
    else if (method === "tools/list" && Array.isArray(result?.tools)) report("connected");
  });
  server.stdin.on("error", () => {});
  process.stdout.on("error", () => server.kill());
  server.on("error", () => report("failed"));
  server.on("close", (code) => {
    if (!process.stdin.readableEnded) report("failed");
    process.stdin.destroy();
    process.exitCode = code ?? 1;
  });
  process.on("SIGTERM", () => server.kill());
  process.on("SIGINT", () => server.kill("SIGINT"));
  process.stdin.pipe(server.stdin);
  server.stdout.pipe(process.stdout);
}

if (process.argv[1] === script) {
  const [, , statusFile, explorationFile, command, ...args] = process.argv;
  forwardMcp(statusFile, explorationFile, command, args);
}
