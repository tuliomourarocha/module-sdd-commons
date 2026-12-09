import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { findExecutable } from "./acp_agents.mjs";

const exec = promisify(execFile);
const tools = {
  git: "Git", gh: "GitHub CLI", glab: "GitLab CLI", ls: "ls", tree: "tree", read: "Leitura de arquivos",
  rg: "ripgrep", grep: "grep", find: "find", "ast-grep": "ast-grep", npm: "npm", npx: "npx", pnpm: "pnpm",
  bun: "Bun", yarn: "Yarn", pytest: "pytest", jest: "Jest", vitest: "Vitest", test: "Testes",
  ruff: "Ruff", lint: "Lint", tsc: "TypeScript", eslint: "ESLint", prettier: "Prettier", biome: "Biome",
  diff: "diff", docker: "Docker", kubectl: "kubectl", curl: "curl", codegraph: "CodeGraph",
};
const groupedSavings = `
  SELECT CASE
    ${Object.entries(tools).map(([command, name]) =>
      `WHEN rtk_cmd = 'rtk ${command}' OR rtk_cmd LIKE 'rtk ${command} %' THEN '${name} via RTK'`).join("\n    ")}
    ELSE 'Outros comandos via RTK'
  END AS tool, sum(saved_tokens) AS tokens
  FROM commands WHERE saved_tokens > 0 GROUP BY 1`;
const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;

async function readRtkSavings(bin, sqlite, db, cwd) {
  const { stdout } = await exec(bin, ["gain", "--format", "json"], {
    cwd, env: { ...process.env, RTK_DB_PATH: db }, timeout: 2000,
  });
  // Versões que leem apenas o histórico global não criam o banco isolado.
  await access(db);
  const tokens = JSON.parse(stdout).summary?.total_saved;
  if (!isTokenCount(tokens)) throw new Error("Contagem de economia do RTK inválida.");
  if (!tokens) return { tokens, tools: [] };

  if (sqlite) {
    try {
      // SQLite pode precisar recriar auxiliares do WAL para consultar o banco do RTK.
      const emptyInit = process.platform === "win32" ? "NUL" : "/dev/null";
      const { stdout: result } = await exec(sqlite, ["-batch", "-init", emptyInit, "-json", db, `PRAGMA query_only=ON; ${groupedSavings}`], { timeout: 1500 });
      const rows = JSON.parse(result || "[]");
      // Uma gravação concorrente pode ocorrer entre a leitura do total e a das categorias.
      if (rows.every(({ tokens: count }) => isTokenCount(count)) && rows.reduce((sum, row) => sum + row.tokens, 0) === tokens) {
        return { tokens, tools: rows };
      }
    } catch {
      // SQLite é opcional. A contagem oficial do RTK continua disponível.
    }
  }
  return { tokens, tools: [{ tool: "RTK sem detalhamento", tokens }] };
}

export function createToolSavings({ enabled, cwd, scratch, saved, legacy = false }) {
  const rtk = enabled && scratch ? findExecutable("rtk") : null;
  const sqlite = rtk ? findExecutable("sqlite3") : null;
  const db = rtk ? path.join(scratch, "rtk-savings.db") : null;
  const observed = new Set(saved?.unmeasured);
  let current = null;
  let reading = null;
  let unavailable = !rtk;

  const refresh = () => {
    if (!rtk) return;
    reading ??= readRtkSavings(rtk, sqlite, db, cwd).then((snapshot) => {
      current = snapshot;
      unavailable = false;
    }, () => { unavailable = true; }).finally(() => { reading = null; });
    return reading;
  };

  return {
    env: db ? { RTK_DB_PATH: db } : {},
    observe(tool) { observed.add(tool); },
    refresh,
    async finishPhase() {
      await reading;
      await refresh();
    },
    summary() {
      const tokens = [saved?.tokens, current?.tokens].filter(isTokenCount);
      const rows = new Map();
      for (const { tool, tokens: count } of [...(saved?.tools ?? []), ...(current?.tools ?? [])]) {
        rows.set(tool, (rows.get(tool) ?? 0) + count);
      }
      const total = tokens.length ? tokens.reduce((sum, count) => sum + count, 0) : null;
      return {
        tokens: total,
        tools: Array.from(rows, ([tool, tokens]) => ({ tool, tokens })).sort((a, b) => b.tokens - a.tokens || a.tool.localeCompare(b.tool)),
        unmeasured: [...observed].sort(),
        partial: total != null && (legacy || saved?.partial === true || unavailable),
        unavailable,
      };
    },
  };
}
