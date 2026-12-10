#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Rpc, handleNotification, permissionChoices, permissionResult } from "./acp_client.mjs";
import { AGENT_PRESETS, authRequired, depsExcludedFor, resolveAgentPreset } from "./acp_agents.mjs";
import { ensureDeps } from "./ensure_deps.mjs";
import { loadModelPools, modelPricing, rankModels, chooseVariant, loadDefaults } from "../../../bin/lib/model-picker.js";
import { configureCodexMode, configurePhaseModel, groupSessionModels, mergeAvailableModels } from "./tmr_models.mjs";
import * as ui from "./tmr_ui.mjs";
import * as input from "./tmr_web_input.mjs";
import * as review from "./tmr_review.mjs";
import { serveTmr } from "./tmr_web.mjs";
import { codegraphServer, createToolLogger, formatToolEvent, mergeToolUpdate, prepareTools, toolOutput } from "./tmr_tools.mjs";
import { observeDiffs } from "./acp_diffs.mjs";
import { mcpAgentEnv, observeMcp } from "./tmr_mcp.mjs";
import { deliveryStart, runDelivery } from "./tmr_delivery.mjs";
import { agentHandoff, readPlanningContext, writePlanningCheckpoint } from "./tmr_planning.mjs";
import { changesRequested, fixerFor, needsCodegraphExploration, phaseProblem, settleStage } from "./tmr_recovery.mjs";
import { codexRtkEnv, observeRtk, reviewCodexRtk } from "./tmr_rtk.mjs";
import { createToolSavings } from "./tmr_savings.mjs";
import { SessionUsage, summarizeUsage } from "./tmr_usage.mjs";
import { SQUAD, narrate } from "./tmr_futebol.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
// scripts → acp-client → skills → raiz do pacote/repo
const SOURCE_ROOT = path.resolve(SCRIPT_DIR, "../../..");
const REVIEW_FIND_SKILL = path.join(SOURCE_ROOT, "skills", "find-skills", "scripts", "find_skill.py");

const ROLES = ["planner", "builder", "reviewer", "shipper"];
const ROLE_DESC = {
  planner: "planeja produto e arquitetura — produz PRD + PLAN em memória",
  builder: "implementa o plano — código, testes e verificação local",
  reviewer: "revisa arquitetura e risco — parecer APPROVED ou CHANGES_REQUESTED",
  shipper: "sincroniza a base, publica a entrega e aguarda os checks do PR antes de encerrar a issue",
};

const fail = (msg, code = 1) => { throw Object.assign(new Error(msg), { exitCode: code }); };
const bump = (m, k, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
const ask = input.ask;
const askYN = input.confirm;

// ------------------------------------------------------------------- artefatos da squad
/** Instala os artefatos da squad (agents/skills/commands/hooks/plugins) + MCP
 *  para o harness escolhido — no RUNTIME, via bin/sdd-harness.js --artifacts-only. */
async function installArtifacts(cwd, harness) {
  const marker = { opencode: ".opencode/agents", claude: ".claude/agents", codex: ".codex" }[harness];
  const already = fsSync.existsSync(path.join(cwd, marker));
  ui.stepHeader(2, 4, "Artefatos da squad");
  if (already) {
    console.log(`  ${ui.icons.info} artefatos já presentes (${marker})`);
    if (!(await askYN("Atualizar (reinstalar) os artefatos?", "n"))) { console.log(`  ${ui.paint.gray("(mantidos)")}`); return; }
  } else if (!(await askYN(`Instalar artefatos da squad para ${harness} neste projeto? (agents/skills/hooks/plugins + MCP)`, "s"))) {
    console.log(`  ${ui.paint.yellow("⚠")} ${ui.paint.dim("sem artefatos — o harness roda com o ambiente que já tiver")}`);
    return;
  }
  console.log(`  ${ui.paint.gray("─")} instalando artefatos para ${harness} (saída ao vivo)…`);
  const installer = path.join(SOURCE_ROOT, "bin", "sdd-harness.js");
  // spawn async com linhas roteadas pelo console.log (compatível com split screen)
  const status = await new Promise((resolve) => {
    const child = spawn(process.execPath, [installer, `--${harness}`, "--target", cwd, "--artifacts-only"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const pump = (stream) => { stream.setEncoding("utf8"); let buf = ""; stream.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) console.log(`    ${ui.paint.gray(l)}`); } }); };
    pump(child.stdout); pump(child.stderr);
    child.on("error", (error) => { console.error(error.message); resolve(1); });
    child.on("close", (code) => resolve(code));
  });
  if (status === 0) console.log(`  ${ui.icons.ok} ${ui.paint.green("artefatos instalados")} ${ui.paint.gray(`(${harness}) + MCP codegraph`)}`);
  else console.log(`  ${ui.icons.fail} ${ui.paint.red("instalação falhou")} — rode manualmente: sdd-harness --${harness} --target ${cwd} --artifacts-only`);
}

// ------------------------------------------------------------------- .planning
async function maybeCleanPlanning(cwd) {
  const dir = path.join(cwd, ".planning");
  let files = [];
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith(".md") || f.endsWith(".json"));
  } catch { console.log("(.planning/ inexistente ou vazio — nada a limpar)"); return false; }
  if (!files.length) { console.log("(.planning/ vazio — nada a limpar)"); return false; }
  if (!(await askYN("Apagar estes arquivos de .planning/?", "n", files.join("\n")))) { console.log("(mantidos)"); return false; }
  for (const f of files) await fs.rm(path.join(dir, f), { force: true });
  console.log(`✓ .planning/ limpo (${files.length} arquivos)`);
  return true;
}

// ------------------------------------------------------------------- issue gh
const execOut = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 1 << 20, timeout: 20_000 });
  return r.status === 0 ? r.stdout : null;
};

async function fetchIssue(input, cwd) {
  let m = input.match(/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/);
  if (!m) m = input.match(/^([\w.-]+)\/([\w.-]+)#(\d+)$/);
  if (!m && /^#?\d+$/.test(input.trim())) {
    const num = input.trim().replace("#", "");
    const url = execOut("git", ["-C", cwd, "remote", "get-url", "origin"], cwd)?.trim();
    const repo = url?.match(/[:/]([\w.-]+)\/([\w.-]+?)(\.git)?$/)?.slice(1, 3).join("/");
    if (!repo) return null;
    m = [null, ...repo.split("/"), num];
  }
  if (!m) return null;
  const [, owner, repo, num] = m;
  const out = execOut("gh", ["issue", "view", num, "-R", `${owner}/${repo}`, "--json", "number,title,body,labels,url"], cwd);
  if (!out) return null;
  try {
    const j = JSON.parse(out);
    return {
      url: j.url, number: j.number, title: j.title,
      body: (j.body ?? "").slice(0, 6000),
      labels: (j.labels ?? []).map((l) => l.name ?? l).join(", "),
    };
  } catch { return null; }
}

// ------------------------------------------------------------------- modelos
async function pickModelForRole(platform, role, catalog, previous) {
  const { entries, choices } = await catalog;
  const options = entries.map(({ modelValue, label, input, output, context }, index) => ({
    id: modelValue, label, input, output, context, recommended: index === 0,
  }));
  const defaultIndex = Math.max(0, options.findIndex(({ id }) => id === previous));
  const index = await input.pickModel(`Modelo para ${role}`, options, defaultIndex);
  const entry = entries[index];
  return { entry, choice: choices.get(entry.modelValue) };
}

function pickEffortForRole(role, roleDefault, entry, options, current) {
  const variants = options.map(({ value }) => value);
  const preferred = current ?? chooseVariant({ variants }, role, roleDefault?.variant ?? null);
  return input.pickEffort(entry, options, preferred);
}

// ------------------------------------------------------------------- métricas
const MARK_SKILL = /⟐\s*skill ✓\s*—?\s*skill\s+"?([\w.@/-]+)"?/g;
const MARK_HOOK = /⟐\s*hook ✓\s*—?\s*([\w-]+)/g;
const CMD_RE = /^(rtk|codegraph|ast-grep|sg|git|npm|npx|gh|node|py(thon3?)?|pytest|supabase|vercel)\b/;

class Metrics {
  constructor(saved = {}, savings) {
    this.phases = new Map(ROLES.map((r) => [r, { sessions: saved[r] ?? [], skills: new Map(), hooks: new Map(), cmds: new Map() }]));
    this.times = new Map(); // role -> { startedAt, endedAt }
    this.savings = savings;
  }
  phase(role) { return this.phases.get(role); }
  start(role) { if (!this.times.get(role)) this.times.set(role, { startedAt: Date.now() }); }
  end(role) { const t = this.times.get(role); if (t && !t.endedAt) t.endedAt = Date.now(); }
  duration(role) {
    const t = this.times.get(role);
    if (!t?.startedAt) return "—";
    const s = Math.max(0, Math.floor(((t.endedAt ?? Date.now()) - t.startedAt) / 1000));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }
  scanToolOutput(role, text) {
    if (!text) return;
    const p = this.phase(role);
    for (const m of text.matchAll(MARK_SKILL)) bump(p.skills, m[1]);
    for (const m of text.matchAll(MARK_HOOK)) bump(p.hooks, m[1]);
    if (/⟐\s*codegraph ✓/.test(text)) {
      bump(p.cmds, "codegraph");
      this.savings.observe("CodeGraph");
    }
  }
  addTool(role, title) {
    if (!title) return;
    const p = this.phase(role);
    const first = String(title).trim().split(/\s+/).slice(0, 2).join(" ");
    if (CMD_RE.test(first)) bump(p.cmds, first);
  }
  usageByRole() { return Object.fromEntries([...this.phases].map(([role, { sessions }]) => [role, sessions])); }
  totals() {
    const sessions = [];
    const skills = new Map(), hooks = new Map(), cmds = new Map();
    for (const [, p] of this.phases) {
      sessions.push(...p.sessions);
      for (const [k, v] of p.skills) bump(skills, k, v);
      for (const [k, v] of p.hooks) bump(hooks, k, v);
      for (const [k, v] of p.cmds) bump(cmds, k, v);
    }
    return { ...summarizeUsage(sessions), skills, hooks, cmds };
  }
}

const phaseText = new Map();
const steeringQueue = [];
const tools = new Map();

async function finishCancelledPrompt(response) {
  let timer;
  try {
    return await Promise.race([
      response.catch(() => null),
      new Promise((resolve) => { timer = setTimeout(resolve, 2_000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------- run de fase via ACP
async function runPhase({ preset, cwd, role, model, forcedModel, selectModel, selectEffort, onModel, rolePrompt, task, prevContext, metrics, renderer, mcpServer, reportMcp, rtk, confirmRtk, skillsPrompt, requiredSkills = [], onChange }) {
  const diagnoseDelivery = role === "shipper";
  if (!mcpServer && !diagnoseDelivery) {
    reportMcp("failed");
    return { stopReason: "error", output: "", codegraphBlocked: true, error: "CodeGraph é obrigatório e o executável codegraph não está no PATH do sdd-acp." };
  }
  const codegraphCall = preset.platform === "opencode"
    ? 'Em Code Mode, use a ferramenta execute com: return await tools.codegraph.codegraph_explore({ query: "símbolos ou arquivos relevantes à tarefa" }); Se o catálogo expuser a exploração diretamente, use o nome exibido (por exemplo, codegraph_codegraph_explore).'
    : "Use a ferramenta de exploração do servidor MCP codegraph conforme o nome exposto no catálogo desta sessão (codegraph_explore).";
  const toolCalls = new Map();
  const uniqueSession = tools.size;
  const usage = new SessionUsage();
  metrics.phase(role).sessions.push(usage);
  let rtkCalls = 0;
  const warn = (message) => input.log("warn", message);
  const codex = preset.platform === "codex";
  const env = mcpAgentEnv(rtk && codex ? codexRtkEnv(process.env) : process.env, preset.platform, mcpServer ? [mcpServer] : []);
  const audit = rtk ? observeRtk(({ status, command }) => {
    rtkCalls++;
    bump(metrics.phase(role).cmds, `RTK · ${status}`);
    const marker = status === "reescrito" ? "⟐ rtk ✓" : "⟐ rtk";
    input.log(status === "falhou" ? "warn" : "tool", `${marker} · ${status} · ${command}`);
  }, warn) : null;
  const emit = (event) => renderer.emit(event);
  const files = await observeDiffs(cwd, emit, onChange);
  const logTool = createToolLogger(emit, files.report);
  const child = spawn(preset.command, preset.args, {
    cwd, env: { ...audit?.env, ...env, ...metrics.savings.env, PATH: audit?.env.PATH ?? env.PATH, SDD_ACP_MANAGES_SHIPPER: "1" }, stdio: ["pipe", "pipe", "pipe"],
  });
  let spawnError;
  child.on("error", (error) => {
    spawnError = error;
    console.error(error.message);
  });
  child.stdin.on("error", () => {});
  let sessionId;
  let mcp;
  const rpc = new Rpc(child, {
    onEvent: (msg) => {
      handleNotification(msg, renderer, undefined, logTool);
      const u = msg.params?.update ?? {};
      if (u.sessionUpdate === "usage_update" && msg.params.sessionId === sessionId && !u._meta?.["opencode/child-session"]) {
        usage.update(u);
      }
      if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
        const previous = toolCalls.get(u.toolCallId);
        const tool = mergeToolUpdate(previous, u);
        toolCalls.set(u.toolCallId, tool);
        const key = `${uniqueSession}:${role}:${u.toolCallId}`;
        const rawCommand = tool.rawInput?.command;
        const title = typeof rawCommand === "string" ? rawCommand : tool.title ?? "Ferramenta ACP";
        if (u.toolCallId) tools.set(key, { title, role, status: tool.status ?? "pending" });
        if (u.sessionUpdate === "tool_call") metrics.addTool(role, title);
        if (tool.status === "completed" && previous?.status !== "completed") {
          if (tool.name === "skill") {
            const skill = tool.rawInput?.name ?? tool.rawInput?.id ?? tool.rawInput?.skill;
            if (typeof skill === "string" && /^[\w.@/-]+$/.test(skill)) bump(metrics.phase(role).skills, skill);
          }
          if (/(?:^|[_./\s])codegraph(?:[_./\s]|$)/i.test(`${tool.name ?? ""} ${title}`)) {
            bump(metrics.phase(role).cmds, "CodeGraph · consulta ACP");
            metrics.savings.observe("CodeGraph");
          }
          const command = Array.isArray(rawCommand) ? rawCommand[0] : title;
          if (typeof command === "string" && /^(?:ast-grep|sg)(?:\s|$)/.test(command.trim())) metrics.savings.observe("ast-grep");
        }
        // ACP pode fornecer marcadores nas partes de saída, separados do título.
        const output = toolOutput(u, tool.status);
        metrics.scanToolOutput(role, output);
      }
    },
    onRequest: async (req) => {
      const m = req.method;
      if (m === "session/request_permission") {
        const { allow, reject } = permissionChoices(req.params?.options);
        const tool = req.params?.toolCall ?? {};
        const kind = tool.kind ?? "ACP";
        const title = tool.title ?? "Ferramenta ACP";
        const { command, cwd: commandCwd, reason, description, url } = tool.rawInput ?? {};
        const text = (tool.content ?? []).filter((item) => item.type === "content" && item.content?.type === "text")
          .map((item) => item.content.text);
        const details = [...new Set([title, command, commandCwd, reason, description, url, ...text, allow?.name, ...(tool.locations ?? []).map(({ path }) => path)]
          .filter((value) => typeof value === "string" && value))];
        const approved = allow && (kind === "read" && allow.kind === "allow_once" || await askYN(`Permitir ferramenta · ${kind}?`, "n", details.join("\n")));
        const chosen = approved ? allow : reject;
        renderer.emit({ type: "permission", kind, title, choice: approved ? "permitida" : "recusada" });
        return permissionResult(chosen?.optionId);
      }
      if (m === "fs/read_text_file") {
        // paths relativos resolvem contra o CWD DA SESSÃO, não do orquestrador
        const p = path.resolve(cwd, req.params?.path ?? "");
        if (!p.startsWith(cwd + path.sep) && p !== cwd) throw new Error(`fora do cwd: ${p}`);
        let text = await fs.readFile(p, "utf8");
        const { line, limit } = req.params ?? {};
        if (line !== undefined || limit !== undefined) {
          const lines = text.split("\n");
          const start = line !== undefined ? Math.max(0, line - 1) : 0;
          const end = limit !== undefined ? start + limit : lines.length;
          text = lines.slice(start, end).join("\n");
        }
        return { content: text };
      }
      if (m === "fs/write_text_file") {
        if (diagnoseDelivery) throw new Error("O diagnóstico do shipper permite leitura do worktree.");
        const p = path.resolve(cwd, req.params?.path ?? "");
        if (!p.startsWith(cwd + path.sep) && p !== cwd) throw new Error(`fora do cwd: ${p}`);
        await files.write(p, async () => {
          await fs.mkdir(path.dirname(p), { recursive: true });
          await fs.writeFile(p, req.params?.content ?? "", "utf8");
        });
        return {};
      }
      throw new Error(`método não suportado: ${m}`);
    },
  });

  try {
    const init = await rpc.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: !diagnoseDelivery }, terminal: false },
    }, 60_000).catch((e) => {
      if (authRequired(e)) fail(`harness pediu auth — rode: ${preset.authHint}`, 3);
      fail(`initialize falhou: ${e.message}`, 4);
    });
    const steeringSupported = Boolean(init?._meta?.steering?.supported);

    if (mcpServer) mcp = observeMcp(mcpServer, reportMcp);
    const newParams = { cwd, mcpServers: mcp ? [mcp.server] : [] };
    if (preset.platform === "opencode" && model?.modelValue) newParams.model = model.modelValue;
    const info = await rpc.request("session/new", newParams, 120_000).catch((error) => {
      if (authRequired(error)) fail(`Harness requer autenticação. Execute ${preset.authHint}.`, 3);
      throw error;
    });
    sessionId = info?.sessionId;
    if (!sessionId) throw new Error("O harness não abriu uma sessão ACP.");
    mcp?.update();
    if (rtk && codex) await reviewCodexRtk(rpc, cwd, confirmRtk, warn);
    if (codex) await configureCodexMode(rpc, sessionId, info);
    const { selected, activeModel, level } = await configurePhaseModel({
      rpc, sessionId, info, platform: preset.platform, saved: model, forced: forcedModel,
      pickModel: selectModel, pickEffort: selectEffort,
    });
    const pricing = activeModel && activeModel !== selected?.modelValue
      ? await modelPricing(preset.platform, activeModel)
      : selected ?? { label: "Padrão do harness", input: null, output: null };
    onModel(selected ?? pricing);
    console.log(`  ${ui.icons.ok} ${role} · ${pricing.label}${level ? ` · ${level}` : ""}`);

    let stopRequested = false;
    let resolveStopped;
    const stopped = new Promise((resolve) => { resolveStopped = resolve; });
    input.setStopPhase(() => {
      if (stopRequested) return;
      stopRequested = true;
      steeringQueue.length = 0;
      try { rpc.notify("session/cancel", { sessionId }); } catch {}
      console.log("Parando agente; a fase poderá ser iniciada novamente.");
      resolveStopped({ stopReason: "cancelled" });
    });
    const steerInFlight = [];
    input.setSteering((t) => {
      if (steeringSupported) {
        const reportVersion = usage.reportVersion;
        steerInFlight.push(
          rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: t }] })
            .then((r) => usage.addTurn(r?.usage, pricing, { steering: true, reportVersion }))
            .catch((error) => {
              if (!stopRequested) {
                steeringQueue.push(t);
                console.error(`Envio imediato falhou (${error.message}); mensagem na fila para o próximo turno.`);
              }
            }));
      } else {
        steeringQueue.push(t);
        console.log("Mensagem na fila para o próximo turno.");
      }
    });

    const codegraphPrompt = `CodeGraph é obrigatório nesta fase. Comece consultando o repositório pelo MCP CodeGraph e use a resposta na tarefa. ${codegraphCall}`;
    const prompt = [rolePrompt, !diagnoseDelivery && codegraphPrompt, task, prevContext, skillsPrompt].filter(Boolean).join("\n\n");
    const reportVersion = usage.reportVersion;
    const promptResponse = rpc.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: prompt }],
    }).catch((e) => {
      if (authRequired(e)) fail(`auth exigida — rode: ${preset.authHint}`, 3);
      throw e;
    });
    const res = await Promise.race([stopped, promptResponse]);
    input.setSteering(null);
    if (stopRequested) {
      // Alguns adaptadores entregam o consumo junto com a confirmação de cancelamento.
      const cancelled = await finishCancelledPrompt(promptResponse);
      usage.addTurn(cancelled?.usage, pricing, { reportVersion });
      phaseText.set(role, "");
      return { stopReason: "cancelled", output: "" };
    }
    usage.addTurn(res?.usage, pricing, { reportVersion });

    // steering não-nativo (fila) ou pós-turno: entrega o resto como turno extra
    await Promise.allSettled(steerInFlight);
    const leftover = steeringQueue.splice(0);
    if (leftover.length) {
      const reportVersion = usage.reportVersion;
      const res2 = await rpc.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: leftover.join("\n\n") }],
      });
      usage.addTurn(res2?.usage, pricing, { reportVersion });
    }

    // Cobra uma vez, na mesma sessão, as skills aprovadas que o agente não declarou ter aplicado.
    const answer = phaseText.get(role) ?? "";
    const missing = review.unappliedSkills(answer, requiredSkills);
    if (missing.length && !stopRequested && !phaseProblem({ stopReason: res?.stopReason, output: answer })) {
      warn(`Skills aprovadas sem declaração de uso · ${missing.join(", ")} · cobrando o ${role}.`);
      phaseText.set(role, `${answer}\n`);
      const reportVersion = usage.reportVersion;
      const reminder = await rpc.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: `O usuário aprovou estas skills como obrigatórias e sua resposta não declarou o uso: ${missing.join(", ")}. Releia as instruções de cada uma, revise seu trabalho aplicando-as agora e declare uma linha por skill: SKILL_APLICADA: <id> — <onde e como foi aplicada>. Mantenha o restante do contrato de saída.` }],
      });
      usage.addTurn(reminder?.usage, pricing, { reportVersion });
    }

    if (stopRequested) {
      phaseText.delete(role);
      return { stopReason: "cancelled", output: "" };
    }

    const result = { stopReason: res?.stopReason ?? "error", output: phaseText.get(role) ?? "" };
    if (!diagnoseDelivery && !mcp.hasExploration() && needsCodegraphExploration(result, { requireVerdict: role === "reviewer" })) {
      warn(`CodeGraph · consulta obrigatória pendente · nova tentativa no ${role}`);
      phaseText.set(role, "");
      const skillDeclarations = requiredSkills.length ? " Inclua as declarações SKILL_APLICADA de todas as skills obrigatórias." : "";
      const reportVersion = usage.reportVersion;
      const reminder = rpc.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: `${codegraphPrompt} O servidor ainda não entregou um resultado de exploração para esta sessão. Consulte agora e entregue novamente o artefato completo da fase, revisto à luz da consulta e seguindo o contrato de saída.${skillDeclarations}` }],
      });
      try {
        const retry = await Promise.race([stopped, reminder]);
        usage.addTurn((stopRequested ? await finishCancelledPrompt(reminder) : retry)?.usage, pricing, { reportVersion });
        if (stopRequested) return { stopReason: "cancelled", output: "" };
        result.stopReason = retry?.stopReason ?? "error";
        result.output = phaseText.get(role) ?? "";
      } catch (error) {
        return { ...result, output: "", codegraphBlocked: true, error: `CodeGraph · tentativa obrigatória falhou no ${role}: ${error.message}` };
      } finally {
        phaseText.delete(role);
      }
      if (!mcp.hasExploration()) {
        return { ...result, codegraphBlocked: true, error: `CodeGraph é obrigatório. O MCP não retornou uma exploração válida para o ${role}.` };
      }
    }
    if (mcp?.hasExploration()) input.log("tool", `CodeGraph · consulta MCP verificada · ${role}`);
    phaseText.set(role, "");

    return result;
  } catch (error) {
    throw spawnError ?? error;
  } finally {
    input.setStopPhase(null);
    input.setSteering(null);
    input.clearPrompts();
    try { mcp?.close(); } catch (error) { warn(`Falha ao concluir o monitoramento MCP · ${error.message}`); }
    if (sessionId) { try { rpc.notify("session/cancel", { sessionId }); } catch {} }
    child.stdin?.end();
    child.kill();
    try { audit?.close(); } catch (error) { warn(`Falha ao concluir o log do RTK · ${error.message}`); }
    const shellCalls = [...toolCalls.values()].filter((tool) => tool.status === "completed" &&
      (tool.kind === "execute" && typeof tool.rawInput?.command === "string" ||
        /^(?:bash|shell|exec_command|unifiedExec)$/.test(tool.name ?? ""))).length;
    if (audit && rtkCalls < shellCalls) {
      warn(`RTK · ${rtkCalls} consultas observadas para ${shellCalls} comandos de shell concluídos.`);
    }
    await files.stop();
  }
}

// ------------------------------------------------------------------- role prompts
async function rolePromptFor(role) {
  if (role === "shipper") {
    return "Você é o shipper da squad SDD em um turno de diagnóstico. Examine o erro dos hooks e responda à orientação do operador usando apenas inspeção local. O orquestrador executa a entrega e o CI. Saída: === SHIP === com a causa, evidência e encaminhamento.";
  }
  const handoffContract = "Inclua uma linha HANDOFF: <síntese das decisões e pendências para o próximo agente> de até 600 caracteres. No reviewer, inclua a linha antes do veredito.";
  const file = path.join(SOURCE_ROOT, "agents", `${role}.agent.md`);
  try {
    const raw = await fs.readFile(file, "utf8");
    const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
    const contract = role === "planner"
      ? `Seu escopo é PLANEJAR — NÃO implemente nem edite arquivos de código (isso é do builder). Se a tarefa estiver clara, NÃO entreviste — produza PRD/PLAN direto; use steering só se houver ambiguidade BLOQUEANTE. Saída: === PRD === (max 1 página) e === PLAN === (subtasks [Front]/[Back]/[Infra], dependências, critérios de aceite). Inclua até três linhas SKILL_SEARCH: <termo> com tecnologias ou práticas públicas (1 a 3 palavras em inglês cada), escolhidas pelo título, descrição da issue e contexto técnico. Não inclua nomes privados, URLs ou trechos de código nessas linhas. O console busca as skills e abre a revisão Lavish após o turno. NÃO escreva em .planning/.`
      : role === "builder"
        ? `=== RESUMO === (o que fez, arquivos alterados, decisões, pendências). Implemente direto nos arquivos do repo.`
        : `=== PARECER === (arquitetura/risco/bloqueios; verdict APPROVED ou CHANGES_REQUESTED).`;
    return `Você é o macro ${role.toUpperCase()} da squad SDD, executando via ACP em um harness externo. Siga o seu papel:\n\n${body.slice(0, 12_000)}\n\nCONTRATO DE SAÍDA (texto, no fim da resposta): ${contract} ${handoffContract}` +
      `\n\nFERRAMENTAS DA SQUAD: nos comandos shell, use o hook nativo do RTK para reescrita automática; os hooks determinísticos da squad (⟐ hook ✓) rodam nas edições. Se algo impedir a conclusão da fase, escreva uma linha BLOQUEIO: <causa concreta e evidência>.`;
  } catch {
    return `Você é o macro ${role.toUpperCase()} da squad SDD. Retorne === ${role.toUpperCase()} === no fim da resposta. ${handoffContract}`;
  }
}

function reportSetupTool(title, status) {
  tools.set(`setup:${title}`, { title, kind: "Comando", status });
  input.send({ type: "state", data: { tools: [...tools.values()] } });
  if (status === "running") input.log("tool", title);
  else input.log(status === "failed" ? "warn" : "tool", `${title} · ${status === "failed" ? "falhou" : "concluído"}`);
}

function makeRenderer(role) {
  return {
    emit(obj) {
      if (obj.type === "agent_text") {
        phaseText.set(role, (phaseText.get(role) ?? "") + obj.text);
        input.log("info", obj.text, true);
      } else if (obj.type === "tool_call" || obj.type === "tool_update") {
        input.log(obj.status === "failed" ? "warn" : "tool", formatToolEvent(obj));
      } else if (obj.type === "file_diff") {
        input.log("file", formatToolEvent(obj));
      } else if (obj.type === "plan") {
        for (const e of obj.entries) input.log("info", `${e.status} · ${e.content}`);
      } else if (obj.type === "permission") {
        input.log("tool", `${obj.title} · ${obj.choice}`);
      }
    },
  };
}

async function reviewPlanner({ issue, plan, cwd }) {
  const title = `Revisar plano · #${issue.number} ${issue.title}`;
  const suggestions = await review.skillSuggestions(REVIEW_FIND_SKILL, issue, plan, cwd);
  const state = { decisions: new Map(), notes: [] };
  let finished;
  try {
    finished = await review.runLavishReview(
      review.buildReviewHtml(title, plan, suggestions),
      (prompts) => review.applyReviewPrompts(state, prompts, suggestions),
      {
        log: input.log,
        onOpen: (url) => input.send({ type: "state", data: { reviewUrl: url } }),
        reconnect: () => askYN("Reabrir revisão no Lavish?", "s", "Escolha Não para continuar a revisão no console."),
      },
    );
  } catch (error) {
    input.log("warn", `Revisão Lavish indisponível · ${error.message}`);
  } finally {
    input.send({ type: "state", data: { reviewUrl: null } });
  }
  const selectedSkills = () => suggestions.remote.filter((_, index) => state.decisions.get(index) === "aprovar");
  let selected = selectedSkills();
  // O instalador usa o slug como diretório, e duas fontes com o mesmo slug se sobrescrevem.
  while (!finished || new Set(selected.map(({ slug }) => slug.toLowerCase())).size !== selected.length) {
    const fallback = { ...suggestions, approved: [...state.decisions]
      .filter(([, decision]) => decision === "aprovar").map(([index]) => index) };
    const feedback = await input.review(finished ? "Selecione uma fonte por nome de skill" : title, plan, fallback);
    state.decisions = new Map(feedback.skills.map((index) => [index, "aprovar"]));
    if (feedback.text) state.notes.push(feedback.text);
    selected = selectedSkills();
    finished = true;
  }
  if (state.notes.length) plan += `\n\n=== FEEDBACK DA REVISÃO ===\n${state.notes.join("\n\n")}`;
  return { plan, selected, lastFeedback: state.notes.at(-1) };
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const cwd = process.cwd();
  const forcedModel = flag("--model");

  let saved = await input.receiveResume();
  if (saved && !(await askYN("Retomar a execução anterior?", "s", `Issue: ${saved.issue?.title ?? "—"}\nO contexto está disponível enquanto este servidor permanecer aberto.`))) {
    input.send({ type: "clear_checkpoint" });
    saved = null;
  }
  let harness = saved?.harness ?? flag("--agent");
  if (!harness) {
    const presets = Object.entries(AGENT_PRESETS);
    const index = await input.select("Escolha o harness", presets.map(([, { label }]) => label), 1);
    harness = presets[index][0];
  }
  if (!Object.hasOwn(AGENT_PRESETS, harness)) fail(`Harness desconhecido: ${harness}`, 2);
  input.send({ type: "state", data: { harness } });
  const noEnsure = argv.includes("--no-ensure") || process.env.ACP_SKIP_ENSURE === "1";
  if (!noEnsure) {
    await ensureDeps({ inherit: false, exclude: depsExcludedFor(harness),
      log: (message) => input.log(/falhou|NÃO instalado|não iniciou|aviso:/i.test(message) ? "warn" : "info", message) });
  }
  const preset = resolveAgentPreset(harness, { noEnsure });

  let defaults;
  if (!saved) {
    await installArtifacts(cwd, harness);
    await maybeCleanPlanning(cwd);
  }

  let issue = saved?.issue;
  while (!issue) {
    const link = await ask("Issue do GitHub", { hint: "Link da issue, organização/repo#123 ou #123", required: true });
    while (true) {
      const auth = spawnSync("gh", ["auth", "status"], { cwd, encoding: "utf8", timeout: 20_000 });
      if (auth.status === 0) break;
      const detail = auth.error?.message ?? (auth.stderr || auth.stdout).trim();
      const hint = auth.error ? "Verifique se gh está disponível no PATH do processo sdd-acp." : "Verifique a credencial com gh auth status e renove-a com gh auth login se necessário.";
      if (!(await askYN("GitHub CLI indisponível. Verificar novamente?", "n", `${detail.slice(0, 1000)}\n${hint}`))) return "cancelled";
    }
    issue = await fetchIssue(link, cwd);
    if (!issue) console.error("Issue indisponível. Confira o link e o acesso ao repositório.");
  }

  input.send({ type: "state", data: { issue } });
  let priorPlanning = saved?.priorPlanning ?? "";
  if (!saved) {
    try {
      priorPlanning = readPlanningContext(cwd, issue.url);
    } catch (error) {
      input.log("warn", `Não foi possível ler a memória em .planning/STATE.md e HANDOFF.md · ${error.message}`);
    }
  }
  const integrations = await prepareTools({ harness, cwd, ask: askYN, onTool: reportSetupTool });
  let declinedRtk = false;
  const confirmRtk = async (...args) => {
    if (declinedRtk) return false;
    const approved = await askYN(...args);
    declinedRtk = !approved;
    return approved;
  };
  const semanticContext = saved?.semanticContext ?? (await integrations.semanticContext(issue.title)).slice(0, 10000);
  const outputs = saved?.outputs ?? {};
  const handoffs = saved?.handoffs ?? Object.fromEntries(ROLES.map((role) => [role, agentHandoff(outputs[role])]));
  let installedSkills = saved?.installedSkills ?? [];
  let approvedSkills = saved?.approvedSkills ?? installedSkills.map(({ id, slug }) => ({
    id, slug, source: id.slice(0, id.lastIndexOf("/")),
  }));
  let { available: availableSkills } = await review.prepareApprovedSkills(approvedSkills, installedSkills, cwd);
  let mcpStatus = { name: "codegraph", status: integrations.mcpServer ? "queued" : "failed" };
  const models = saved?.models ?? {};
  const delivery = saved?.delivery ?? deliveryStart(cwd);
  const recoveryNotes = saved?.recoveryNotes ?? [];
  let blocker = saved?.blocker ?? null;
  const statuses = Object.fromEntries(ROLES.map((role) => [role, saved?.statuses?.[role] === "completed" ? "completed" : "queued"]));
  if (!delivery.verified) statuses.shipper = "queued";
  const savings = createToolSavings({ enabled: integrations.rtk, cwd, scratch: process.env.SDD_TMR_TMP,
    saved: saved?.savings, legacy: !!saved && !saved.savings });
  if (semanticContext) savings.observe("CodeGraph");
  const metrics = new Metrics(saved?.usage, savings);
  let checkpointSavings;
  const checkpoint = () => {
    const snapshot = savings.summary();
    checkpointSavings = JSON.stringify(snapshot);
    input.send({ type: "checkpoint", data: {
      harness, issue, semanticContext, outputs, priorPlanning, handoffs, approvedSkills, installedSkills, models, statuses, delivery, recoveryNotes, blocker,
      usage: metrics.usageByRole(), savings: snapshot,
    } });
  };
  let planningError;
  const checkpointPlanning = (outcome = "running") => {
    try {
      writePlanningCheckpoint(cwd, { issue, statuses, handoffs, files: delivery.files, blocker, outcome });
      planningError = undefined;
    } catch (error) {
      if (error.message !== planningError) {
        input.log("warn", `Não foi possível gravar a memória em .planning/STATE.md e HANDOFF.md · ${error.message}`);
        planningError = error.message;
      }
    }
  };
  const collectSavings = async () => {
    await savings.refresh();
    if (JSON.stringify(savings.summary()) !== checkpointSavings) checkpoint();
  };
  checkpoint();
  const publish = () => {
    const totals = metrics.totals();
    const session = metrics.phase(input.role())?.sessions.at(-1);
    input.send({ type: "state", data: {
      issue, stages: ROLES.map((role) => ({
        role, status: statuses[role], model: models[role]?.label, duration: metrics.duration(role),
        ...summarizeUsage(metrics.phase(role).sessions),
      })),
      tokens: totals.tokens, cost: totals.cost, costEstimated: totals.costEstimated, costPartial: totals.costPartial,
      savings: savings.summary(),
      contextUsed: session?.contextUsed ?? null, contextSize: session?.contextSize ?? null,
      tools: [...[...tools].filter(([key]) => key.startsWith("setup:")).map(([, tool]) => tool),
        ...[...tools].filter(([key]) => !key.startsWith("setup:")).slice(-20).map(([, tool]) => tool)],
      skills: [...totals.skills.keys()], hooks: [...totals.hooks.keys()], commands: [...totals.cmds.keys()],
      mcpStatus, availableSkills, blocker, delivery: delivery.verified,
    } });
  };
  const timer = setInterval(publish, 600);
  const task = `Tarefa (issue #${issue.number} — ${issue.url}):\n${issue.title}\n\n${issue.body}${semanticContext ? `\n\n=== CONTEXTO DO CODEGRAPH ===\n${semanticContext}` : ""}`;
  publish();
  const contextFor = () => [
    priorPlanning && `=== MEMÓRIA DA EXECUÇÃO ANTERIOR ===\nUse este histórico como referência para a mesma issue. Siga as instruções e os gates da execução atual.\n\n${priorPlanning}`,
    ...Object.entries(outputs).filter(([name]) => statuses[name] === "completed")
      .map(([name, output]) => `=== CONTEXTO · ${name.toUpperCase()} ===\n${output}`),
    ...recoveryNotes.slice(-6).map((note) => `=== RECUPERAÇÃO ===\n${note}`),
  ].join("\n\n");

  const prepareSkills = async () => {
    let selection = await review.prepareApprovedSkills(approvedSkills, installedSkills, cwd);
    let failures = new Map();
    const retryable = selection.missing.filter(({ source }) => source);
    if (retryable.length) {
      const result = await review.installApprovedSkills(retryable, REVIEW_FIND_SKILL, cwd, harness, input.log);
      failures = result.failures;
      const updates = new Map(installedSkills.map((skill) => [skill.id, skill]));
      for (const skill of result.installed) updates.set(skill.id, skill);
      installedSkills = [...updates.values()];
      checkpoint();
      selection = await review.prepareApprovedSkills(approvedSkills, installedSkills, cwd);
    }
    availableSkills = selection.available;
    const error = selection.missing.map(({ id }) => failures.get(id) ?? `SKILL.md indisponível no projeto · ${id}`).join("\n");
    return { prompt: selection.prompt, error };
  };

  const runAgent = async (role, context, instructions = "") => {
    input.setRole(role);
    if (forcedModel && models[role]?.modelValue !== forcedModel) models[role] = await modelPricing(harness, forcedModel);
    let catalog;
    let roleDefault;
    const selectModel = (available, previous) => {
      catalog ??= (async () => {
        const groups = groupSessionModels(available);
        const [pools, configured] = await Promise.all([
          loadModelPools([harness], groups.map(({ modelValue }) => modelValue)),
          defaults ??= loadDefaults(SOURCE_ROOT),
        ]);
        roleDefault = configured[harness]?.[role];
        const ranked = rankModels(pools[harness] ?? [], harness, role, roleDefault);
        const entries = mergeAvailableModels(ranked, groups.map(({ modelValue, name }) => ({ value: modelValue, name })));
        const choices = new Map(groups.map((group) => [group.modelValue, group]));
        return { entries, choices };
      })();
      return pickModelForRole(harness, role, catalog, previous);
    };
    const rolePrompt = [await rolePromptFor(role), instructions].filter(Boolean).join("\n\n");
    statuses[role] = "running";
    narrate(input.log, "kickoff", role);
    checkpointPlanning();
    metrics.start(role);
    publish();
    const { prompt: skillsPrompt, error } = role === "shipper" ? {} : await prepareSkills();
    if (error) return { error };
    phaseText.set(role, "");
    catalog = undefined;
    const requiredSkills = role === "builder" || role === "reviewer" ? availableSkills : [];
    const savingsTimer = setInterval(collectSavings, 2000);
    collectSavings();
    const result = await runPhase({
      preset, cwd, role, model: models[role], forcedModel, selectModel,
      selectEffort: (...args) => pickEffortForRole(role, roleDefault, ...args),
      onModel: (selected) => { models[role] = selected; },
      rolePrompt, task, prevContext: context, metrics, renderer: makeRenderer(role), mcpServer: codegraphServer(cwd),
      rtk: integrations.rtk, confirmRtk,
      skillsPrompt, requiredSkills,
      // O que o builder alterar é o escopo da entrega; o resto do worktree não é commitado.
      onChange: role === "builder" ? (file) => {
        if (!file.startsWith(".planning/") && !delivery.files.includes(file)) delivery.files.push(file);
      } : undefined,
      reportMcp: (status) => {
        mcpStatus = { ...mcpStatus, status, role };
        if (status === "connected") input.log("tool", `CodeGraph · conexão MCP verificada · ${role}`);
        if (status === "failed") input.log("warn", `CodeGraph · falha na conexão MCP · ${role}`);
        publish();
      },
    }).finally(async () => {
      clearInterval(savingsTimer);
      await savings.finishPhase();
      checkpoint();
      publish();
    });
    const handoff = agentHandoff(result.output);
    if (handoff && role !== "shipper") handoffs[role] = handoff;
    if (result.stopReason !== "cancelled") {
      const missing = review.unappliedSkills(result.output, requiredSkills);
      if (!missing.length) {
        for (const { id } of requiredSkills) bump(metrics.phase(role).skills, id);
        return result;
      }
      // Bloqueio ou veredito negativo têm prioridade: a skill é cobrada na próxima rodada.
      if (phaseProblem(result, { requireVerdict: role === "reviewer" })) return result;
      return { ...result, error: `O ${role} não aplicou as skills aprovadas: ${missing.join(", ")}.` };
    }
    return { ...result, error: `O agente ${role} foi interrompido. A fase pode ser retomada com o contexto atual.` };
  };

  const callRecoveryAgent = async (role, context, instructions, question, detail) => {
    const status = statuses[role];
    const previousRole = input.role();
    input.setRole(role);
    statuses[role] = "waiting";
    checkpointPlanning();
    publish();
    try {
      if (question && !await askYN(question, "s", detail)) return null;
      return await runAgent(role, context, instructions);
    } finally {
      statuses[role] = status;
      input.setRole(previousRole);
      checkpointPlanning(status === "blocked" ? "blocked" : "running");
      publish();
    }
  };

  // Alterações de código ficam no builder e passam novamente pelo reviewer.
  async function recover(role, error, result, { confirmed = false, guidance = "" } = {}) {
    const fixer = fixerFor(role, result);
    if (!fixer) return null;
    const next = role === "reviewer" ? "Depois da correção o reviewer revisa de novo." : "Depois da correção o fluxo volta ao reviewer antes da entrega.";
    const repair = await callRecoveryAgent(fixer, `${contextFor()}\n\n=== BLOQUEIO EM ${role.toUpperCase()} ===\n${error}\n${guidance}`,
      "Corrija os bloqueios apontados dentro do seu escopo. Se houver um cherry-pick em andamento, conclua-o depois de resolver os conflitos e preserve a branch da entrega. O orquestrador cuida do commit da entrega, do push e do PR. Registre a evidência da correção ou informe BLOQUEIO: <ação necessária>.",
      confirmed ? null : `O ${role} apontou bloqueios. Acionar o ${fixer} para corrigir?`, `${next}\n\n${error.slice(-4000)}`);
    if (!repair) return null;
    const problem = phaseProblem(repair);
    const notes = `Bloqueio apontado pelo ${role}:\n${error.slice(-3000)}\n\nCorreção do ${fixer}:\n${(repair.output ?? "").slice(-4500)}`;
    if (problem) return { notes: `${notes}\n${problem}` };
    recoveryNotes.push(notes);
    checkpoint();
    // Código alterado depois do review: a aprovação anterior não vale mais para a entrega.
    return role === "shipper" ? { rewind: true } : { ready: true, notes };
  }

  async function chooseRecovery(role, error, result) {
    const fixer = fixerFor(role, result);
    const options = [
      ["retry", role === "shipper" ? "Reexecutar os hooks de entrega" : `Executar o ${role} novamente`],
      ["guide", role === "shipper" ? "Conversar com o shipper sobre a falha" : `Enviar orientação e executar o ${role}`],
      ...(fixer ? [["fix", `Acionar o ${fixer} para corrigir`]] : []),
      ["pause", "Pausar e retomar depois"],
    ];
    let details = error;
    while (true) {
      const index = await input.select(`Retomar etapa · ${role}`, options.map(([, label]) => label), 1, details.slice(-4000));
      const action = options[index][0];
      if (action === "pause") return false;
      if (action === "retry") return { notes: details === error ? "" : details.slice(error.length).trim() };
      const guidance = await ask("Orientação para o agente", { hint: "Use este campo para acrescentar contexto à falha." });
      if (action === "guide" && role !== "shipper") return { notes: guidance };
      try {
        if (action === "fix") {
          const repair = await recover(role, details, result, { confirmed: true, guidance });
          if (repair?.rewind || repair?.ready) return repair;
          if (repair?.notes) details = `${error}\n\n${repair.notes}`;
        } else {
          const diagnosis = await callRecoveryAgent(role, `${contextFor()}\n\n${details}\n\n${guidance}`,
            "Diagnostique o bloqueio relatado e indique a ação para a próxima tentativa.");
          details = `${error}\n\n${diagnosis.output || phaseProblem(diagnosis)}`;
        }
      } catch (failure) {
        details = `${error}\n\n${failure.message}`;
      }
      blocker = { ...blocker, role, error: details };
      checkpoint();
      checkpointPlanning("blocked");
      publish();
      input.log("warn", details);
    }
  }

  let outcome = "cancelled";
  try {
    // Sempre a primeira fase pendente: uma correção no shipper devolve o fluxo ao reviewer.
    let role;
    while ((role = ROLES.find((name) => statuses[name] !== "completed"))) {
      input.setRole(role);
      statuses[role] = "waiting";
      checkpointPlanning(blocker?.role === role ? "blocked" : "running");
      publish();
      let phaseApproved = false;
      const settled = await settleStage({
        resumeContext: blocker?.role === role ? blocker.error : "",
        async run(previous) {
          if (!phaseApproved) {
            statuses[role] = "waiting";
            publish();
            const { name, position, job } = SQUAD[role];
            narrate(input.log, "call", role);
            if (!(await askYN(`Escalar ${name} · ${position}?`, "s", `${job}\n(${role}: ${ROLE_DESC[role]})`))) return null;
            phaseApproved = true;
          }
          const scope = role === "reviewer" &&
            `=== ARQUIVOS DESTA ENTREGA ===\n${delivery.files.join("\n") || "(nenhum)"}\n` +
            "Somente eles serão commitados. Outros arquivos pendentes no worktree não pertencem a esta issue: ignore-os, eles não são bloqueio.";
          const context = [contextFor(), scope, previous && `=== RETOMADA ===\n${previous}`].filter(Boolean).join("\n\n");
          if (role !== "shipper") {
            const result = await runAgent(role, context);
            if (!result) return null;
            const error = phaseProblem(result, { requireVerdict: role === "reviewer" });
            if (error) return { error, codegraphBlocked: result.codegraphBlocked, changesRequested: role === "reviewer" && changesRequested(result) };
            outputs[role] = result.output;
          }

          if (role === "shipper") {
            statuses[role] = "running";
            narrate(input.log, "kickoff", role);
            checkpointPlanning();
            metrics.start(role);
            publish();
            const published = await runDelivery({ root: SOURCE_ROOT, cwd, issue, delivery, checkpoint,
              outputs: { ...outputs, builder: [outputs.builder, ...recoveryNotes.slice(-6)].filter(Boolean).join("\n\n") },
              report: (level, line) => { input.log(level, line); metrics.scanToolOutput(role, line); } });
            delivery.verified = published.verified;
            if (published.error) return published;
            outputs.shipper = `Commit ${published.verified.commit} confirmado em origin/${published.verified.branch}\n${published.details}`;
            handoffs.shipper = outputs.shipper.split("\n", 1)[0];
          } else if (role === "planner") {
            statuses[role] = "waiting";
            checkpointPlanning();
            publish();
            const { plan, selected, lastFeedback } = await reviewPlanner({ issue, plan: outputs.planner, cwd });
            outputs.planner = plan;
            const feedback = lastFeedback?.trim().split("\n", 1)[0].slice(0, 190);
            if (feedback) {
              handoffs.planner = [handoffs.planner?.slice(0, 390), `Feedback da revisão: ${feedback}`]
                .filter(Boolean).join(" ");
            }
            approvedSkills = selected;
            installedSkills = [];
            availableSkills = [];
          }
          return { completed: true };
        },
        recover: (error, result) => role === "reviewer" && availableSkills.length === approvedSkills.length
          ? recover(role, error, result) : null,
        wait: (error, result) => chooseRecovery(role, error, result),
        onBlocked(error, result) {
          statuses[role] = "blocked";
          input.setRole(role);
          blocker = { role, error };
          if (result.changesRequested) {
            blocker.summary = ["Review solicitou mudanças.", handoffs.reviewer].filter(Boolean).join(" ");
          }
          input.log("warn", error);
          narrate(input.log, "card", role);
          checkpoint();
          checkpointPlanning("blocked");
          publish();
        },
      });
      if (!settled) return "cancelled";
      if (settled.blocked) {
        outcome = "blocked";
        return outcome;
      }
      blocker = null;
      if (settled.rewind) {
        narrate(input.log, "var", role);
        statuses.reviewer = "queued";
        statuses.shipper = "queued";
        checkpoint();
        checkpointPlanning();
        publish();
        continue;
      }
      metrics.end(role);
      statuses[role] = "completed";
      narrate(input.log, "goal", role);
      checkpoint();
      checkpointPlanning(role === "shipper" ? "completed" : "running");
      publish();
    }
    input.send({ type: "clear_checkpoint" });
    narrate(input.log, "whistle");
    outcome = "completed";
    return outcome;
  } catch (error) {
    if (input.role()) {
      statuses[input.role()] = "failed";
      metrics.end(input.role());
      blocker = { role: input.role(), error: error.message };
      narrate(input.log, "red", input.role());
    }
    outcome = "failed";
    throw error;
  } finally {
    clearInterval(timer);
    publish();
    if (outcome !== "completed") {
      checkpoint();
      checkpointPlanning(outcome);
    }
  }
}

if (process.send) {
  input.connect();
  try {
    input.send({ type: "finish", status: await main() });
  } catch (error) {
    input.log("warn", error.message);
    input.send({ type: "finish", status: "failed" });
    process.exitCode = error.exitCode ?? 1;
  } finally {
    process.disconnect();
  }
} else {
  await serveTmr(process.argv.slice(2));
}
