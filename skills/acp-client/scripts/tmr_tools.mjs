import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { clip, logText } from "./acp_diffs.mjs";
import { findExecutable } from "./acp_agents.mjs";

const graphEnv = { ...process.env, CODEGRAPH_TELEMETRY: "0", CODEGRAPH_NO_UPDATE_CHECK: "1" };

export function codegraphServer(cwd) {
  const command = findExecutable("codegraph");
  if (!command) return null;
  const env = ["PATH", "CODEGRAPH_TELEMETRY", "CODEGRAPH_NO_UPDATE_CHECK", "CODEGRAPH_DIR"]
    .filter((name) => graphEnv[name] !== undefined).map((name) => ({ name, value: graphEnv[name] }));
  return { name: "codegraph", command, args: ["serve", "--mcp", "--path", cwd], env };
}

async function command(bin, args, { cwd, env, onTool, label = [bin, ...args].join(" "), showOutput = false, timeout = 60000 }) {
  const report = (status) => onTool(label, status);
  report("running");
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("tempo limite excedido"));
      }, timeout);
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout = (stdout + chunk).slice(-100000); });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout.trim());
        else reject(new Error(stderr.trim() || stdout.trim().slice(-2000) || `código ${code}`));
      });
    });
    if (showOutput && output) console.log(output.slice(0, 4000));
    report("completed");
    return output;
  } catch (error) {
    report("failed");
    throw new Error(`${label}: ${error.message}`);
  }
}

const rtkIntegration = {
  opencode: {
    show: ["--opencode"], hook: /\[ok\] OpenCode: plugin installed/,
    install: ["--global", "--opencode", "--no-patch"],
  },
  claude: {
    show: [], hook: /\[ok\] settings\.json: RTK hooks configured/,
    install: ["--global", "--auto-patch"],
  },
};

async function prepareRtk(harness, opts, ask) {
  if (process.env.RTK_DISABLED === "1") return false;
  try {
    await command("rtk", ["hook", harness, "--help"], opts);
    // O Codex revisa seu hook de sessão pelo ACP, depois de iniciar o adaptador.
    if (harness === "codex") return true;
    const { show, hook, install } = rtkIntegration[harness];
    const isConfigured = () => {
      const config = spawnSync("rtk", ["init", "--show", ...show], { cwd: opts.cwd, encoding: "utf8", timeout: 5000 });
      return config.status === 0 && hook.test(config.stdout);
    };
    if (isConfigured()) return true;
    if (await ask(`Vincular o RTK ao ${harness}?`, "s", "O RTK atualizará a configuração do usuário deste harness.")) {
      await command("rtk", ["init", ...install, "--hook-only", "--no-trust-filters"], { ...opts, showOutput: true });
      if (isConfigured()) return true;
      throw new Error(`O vínculo nativo com ${harness} não foi encontrado após a configuração.`);
    }
  } catch (error) {
    console.error(`RTK indisponível · ${error.message}`);
  }
  return false;
}

export async function prepareTools({ harness, cwd, ask, onTool }) {
  const opts = { cwd, onTool };
  const rtk = await prepareRtk(harness, opts, ask);
  const mcpServer = codegraphServer(cwd);
  if (!mcpServer) console.error("CodeGraph indisponível · executável ausente no PATH.");

  const graph = { ...opts, env: graphEnv };
  const index = path.resolve(cwd, process.env.CODEGRAPH_DIR || ".codegraph");
  const indexed = await fs.stat(index).then((entry) => entry.isDirectory()).catch(() => false);
  if (mcpServer) try {
    if (!indexed) await command("codegraph", ["init", "--yes", "--local-only", cwd], { ...graph, timeout: 180000 });
    await command("codegraph", ["status", cwd], { ...graph, showOutput: true });
  } catch (error) {
    console.error(`Índice do CodeGraph indisponível · ${error.message}`);
  }

  return {
    rtk, mcpServer,
    async semanticContext(title) {
      if (!mcpServer) return "";
      try {
        return await command("codegraph", ["context", "--path", cwd, "--max-nodes", "12", "--", title], { ...graph, label: "codegraph context · issue" });
      } catch (error) {
        console.error(`Contexto do CodeGraph indisponível · ${error.message}`);
        return "";
      }
    },
  };
}

function outputText(value) {
  if (typeof value === "string") return stripVTControlCharacters(value);
  if (value && typeof value === "object") return Object.values(value).map(outputText).filter(Boolean).join("\n");
  return "";
}

export function toolOutput(update, status) {
  const chunks = [update._meta?.terminal_output_delta, update._meta?.terminal_output];
  if (status === "completed" || status === "failed") chunks.push(update.content, update.rawOutput);
  return outputText(chunks);
}

const statusLabel = {
  pending: "aguardando", in_progress: "em execução", completed: "concluída", failed: "falhou",
};

function diagnostic(value) {
  if (typeof value === "string") return clip(logText(value), 5500);
  if (value == null) return "";
  return clip(logText(JSON.stringify(value, (key, item) =>
    /(?:password|passwd|secret|token|api[_-]?key|authorization|credentials|^env$)/i.test(key) ? "[oculto]" : item, 2)), 5500);
}

function toolSubject(tool, locations) {
  const input = tool.rawInput;
  const command = Array.isArray(input?.command) ? diagnostic(input.command) : input?.command;
  const subject = [command, input?.path, input?.file_path, input?.query, input?.pattern, input?.url, locations[0]]
    .find((value) => typeof value === "string" && value.trim());
  if (!subject) return "";
  const singleLine = logText(subject).trim().replace(/\s*\n\s*/g, " ");
  return singleLine.length > 240 ? singleLine.slice(0, 239) + "…" : singleLine;
}

export function mergeToolUpdate(previous, update) {
  const fields = Object.entries(update).filter(([, value]) => value != null);
  return { ...previous, ...Object.fromEntries(fields) };
}

export function formatToolEvent(event) {
  if (event.type === "file_diff") {
    const context = event.toolCallId ? ` · ${logText(event.toolCallId)}` : "";
    return `${event.action} · ${event.path}${context}\n${event.patch}`;
  }
  const identity = [event.kind, event.name !== event.title ? event.name : null, event.toolCallId].filter(Boolean);
  const elapsed = event.durationMs === undefined ? "" : ` · ${event.durationMs} ms`;
  const subject = event.subject && !event.title.includes(event.subject) ? ` · ${event.subject}` : "";
  const status = Object.hasOwn(statusLabel, event.status) ? statusLabel[event.status] : "atualização";
  const header = `${event.title}${subject} · ${status}${elapsed}`;
  return [
    identity.length ? `${header} [${identity.join(" · ")}]` : header,
    event.locations?.length ? `Arquivos · ${event.locations.join(", ")}` : "",
    event.input ? `Entrada\n${event.input}` : "",
    event.output ? `Saída\n${event.output}` : "",
  ].filter(Boolean).join("\n");
}

export function createToolLogger(emit, reportDiff) {
  const calls = new Map();
  return (update, sessionId) => {
    const id = update.toolCallId;
    const key = JSON.stringify([sessionId, id]);
    const previous = id ? calls.get(key) : undefined;
    const tool = mergeToolUpdate(previous?.tool, update);
    tool.status ??= "pending";
    const now = performance.now();
    const started = previous?.started ?? now;
    const initial = update.sessionUpdate === "tool_call" && !previous;
    const terminal = tool.status === "completed" || tool.status === "failed";
    const statusChanged = tool.status !== previous?.tool.status;
    const input = diagnostic(tool.rawInput);
    const locations = Array.isArray(tool.locations) ? tool.locations
      .filter(({ path }) => typeof path === "string")
      .map(({ path, line }) => logText(line == null ? path : `${path}:${line}`)) : [];
    const content = Array.isArray(tool.content) ? tool.content : [];
    const chunks = content.filter((item) => item.type === "content" && item.content?.type === "text")
      .map((item) => diagnostic(item.content.text));
    const output = [...new Set([diagnostic(tool.rawOutput), ...chunks, diagnostic(update._meta?.terminal_output)].filter(Boolean))].join("\n");
    const delta = diagnostic(update._meta?.terminal_output_delta);
    const shownOutput = [output !== previous?.output ? output : "", delta].filter(Boolean).join("\n");
    if (id) calls.set(key, { tool, started, input, locations, output });
    const metadataChanged = ["title", "name", "kind"].some((field) => tool[field] !== previous?.tool[field]);
    if (initial || statusChanged || metadataChanged || input !== previous?.input || shownOutput || locations.join("\n") !== previous?.locations.join("\n")) {
      emit({
        type: initial ? "tool_call" : "tool_update",
        title: logText(tool.title ?? tool.name ?? "Ferramenta ACP"),
        name: tool.name == null ? undefined : logText(tool.name),
        kind: tool.kind == null ? undefined : logText(tool.kind),
        toolCallId: id == null ? undefined : logText(id),
        status: tool.status,
        subject: toolSubject(tool, locations),
        durationMs: terminal && statusChanged ? Math.round(now - started) : undefined,
        locations: initial || statusChanged || locations.join("\n") !== previous?.locations.join("\n") ? locations : [],
        input: input !== previous?.input ? input : "",
        output: clip(shownOutput, 5500),
      });
    }
    const previousContent = Array.isArray(previous?.tool.content) ? previous.tool.content : [];
    for (const item of content) {
      if (item.type === "diff" && typeof item.path === "string" &&
          !previousContent.some((old) => old.type === "diff" && old.path === item.path &&
            old.oldText === item.oldText && old.newText === item.newText)) {
        reportDiff(item.path, item.oldText, item.newText, "ACP", id);
      }
    }
  };
}
