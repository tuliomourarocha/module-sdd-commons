import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { logText } from "./acp_diffs.mjs";

const START = "<!-- TMR_CHECKPOINT:START -->";
const END = "<!-- TMR_CHECKPOINT:END -->";
const blockPattern = /^<!-- TMR_CHECKPOINT:START -->\r?\n<!-- TMR_CHECKPOINT_ID: (\S+) (\S+) -->\r?\n((?:(?!^<!-- TMR_CHECKPOINT:START -->)[\s\S])*?)\r?\n<!-- TMR_CHECKPOINT:END -->\r?$/m;
const handoffLine = /^[ \t]*(?:[-*][ \t]+)?\**HANDOFF\**[ \t]*:\**[ \t]*(.+)$/gim;
const roles = ["planner", "builder", "reviewer", "shipper"];

function planningDir(cwd) {
  const dir = path.join(cwd, ".planning");
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`Diretório de memória inválido: ${dir}`);
  return dir;
}

function readText(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return "";
  if (!stat.isFile()) throw new Error(`Arquivo de memória inválido: ${file}`);
  return fs.readFileSync(file, "utf8");
}

function matchingCheckpoint(state, handoff, issueUrl) {
  if (!state || !handoff || state[1] !== handoff[1]) return false;
  return state[2] === issueUrl && handoff[2] === issueUrl;
}

function inlineText(text, limit) {
  const line = logText(text ?? "").trim().split("\n", 1)[0]
    .replace(/((?:https?|ssh):\/\/)[^\s/]+@/gi, "$1[credenciais]@")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return line.length <= limit ? line : line.slice(0, limit - 1) + "…";
}

export function agentHandoff(output = "") {
  const match = [...output.matchAll(handoffLine)].at(-1);
  return match?.[1]?.trim() ?? "";
}

export function withoutAgentHandoffs(output = "") {
  return output.replace(handoffLine, "").trim();
}

export function readPlanningContext(cwd, issueUrl) {
  const dir = planningDir(cwd);
  const state = blockPattern.exec(readText(path.join(dir, "STATE.md")));
  const handoff = blockPattern.exec(readText(path.join(dir, "HANDOFF.md")));
  return matchingCheckpoint(state, handoff, issueUrl) ? `${state[3]}\n\n${handoff[3]}`.slice(0, 6500) : "";
}

function replaceBlock(text, body, metadata) {
  const block = `${START}\n${metadata}\n${body}\n${END}`;
  if (blockPattern.test(text)) return text.replace(blockPattern, () => block);
  return text ? `${text}${text.endsWith("\n") ? "\n" : "\n\n"}${block}\n` : `${block}\n`;
}

export function writePlanningCheckpoint(cwd, { issue, statuses, handoffs = {}, files = [], blocker, outcome = "running" }) {
  const dir = planningDir(cwd);
  const statePath = path.join(dir, "STATE.md");
  const handoffPath = path.join(dir, "HANDOFF.md");
  const stateText = readText(statePath);
  const handoffText = readText(handoffPath);
  const state = blockPattern.exec(stateText);
  const handoff = blockPattern.exec(handoffText);
  const previous = matchingCheckpoint(state, handoff, issue.url) ? handoff[3].split("\n") : [];
  const next = roles.find((role) => statuses[role] !== "completed");
  const metadata = `<!-- TMR_CHECKPOINT_ID: ${randomUUID()} ${issue.url} -->`;
  const stateBody = [
    "## Estado da execução no TMR",
    "",
    `- Issue: ${issue.url} — ${inlineText(issue.title, 180)}`,
    `- Situação: ${outcome}`,
    `- Próxima fase: ${next ?? "nenhuma"}`,
    "- Contexto: [HANDOFF.md](HANDOFF.md)",
    ...roles.map((role) => `- ${role}: ${statuses[role] ?? "queued"}`),
  ].join("\n");
  const summaries = roles.flatMap((role) => {
    const current = inlineText(handoffs[role], 625);
    if (current) return [`- ${role}: ${current}`];
    const earlier = previous.find((line) => line.startsWith(`- ${role}: `));
    return earlier ? [earlier.slice(0, role.length + 629)] : [];
  });
  const handoffBody = [
    "## Handoff da execução no TMR",
    "",
    ...summaries,
    `- Arquivos da entrega: ${files.slice(0, 20).map((file) => inlineText(file, 120)).join(", ") || "nenhum registrado"}${files.length > 20 ? ` (+${files.length - 20})` : ""}`,
    ...(blocker ? [`- Bloqueio em ${blocker.role}: ${inlineText(blocker.summary ?? blocker.error, 450)}`] : []),
  ].join("\n");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(handoffPath, replaceBlock(handoffText, handoffBody, metadata), { mode: 0o600 });
  fs.writeFileSync(statePath, replaceBlock(stateText, stateBody, metadata), { mode: 0o600 });
}
