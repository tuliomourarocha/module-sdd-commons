import assert from "node:assert/strict";
import { fork, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { observeDiffs } from "../skills/acp-client/scripts/acp_diffs.mjs";
import { codexRtkEnv, observeRtk, reviewCodexRtk } from "../skills/acp-client/scripts/tmr_rtk.mjs";
import { mcpAgentEnv, observeMcp } from "../skills/acp-client/scripts/tmr_mcp.mjs";
import { fileURLToPath } from "node:url";
import { SessionUsage, summarizeUsage } from "../skills/acp-client/scripts/tmr_usage.mjs";
import { createToolSavings } from "../skills/acp-client/scripts/tmr_savings.mjs";
import { applyReviewPrompts, buildReviewHtml, prepareApprovedSkills, unappliedSkills } from "../skills/acp-client/scripts/tmr_review.mjs";

test("o console oferece Claude junto de OpenCode e Codex", { timeout: 5000 }, async (t) => {
  const orchestrator = fileURLToPath(new URL("../skills/acp-client/scripts/acp_orchestrate.mjs", import.meta.url));
  const worker = fork(orchestrator, ["--no-ensure"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  t.after(() => worker.kill());
  const prompt = new Promise((resolve) => worker.on("message", (message) => {
    if (message.type === "prompt") resolve(message.prompt);
  }));
  worker.send({ type: "resume", data: null });
  assert.deepEqual((await prompt).options, ["OpenCode · ACP nativo", "Codex · adaptador oficial", "Claude Code · adaptador ACP"]);
});

test("mantém o gate do shipper interativo quando os hooks e o diagnóstico falham", {
  skip: process.platform === "win32", timeout: 10000,
}, async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "sdd-tmr-recovery-"));
  const adapters = path.join(cwd, "bin");
  await mkdir(adapters);
  const attempts = path.join(cwd, "attempts");
  await writeFile(path.join(adapters, "opencode"), '#!/bin/sh\nprintf "ACP\\n" >> "$TMR_FIXTURE_ATTEMPTS"\nexit 4\n', { mode: 0o700 });
  const orchestrator = fileURLToPath(new URL("../skills/acp-client/scripts/acp_orchestrate.mjs", import.meta.url));
  const worker = fork(orchestrator, ["--no-ensure"], {
    cwd, stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { ...process.env, PATH: `${adapters}:/usr/bin:/bin`, RTK_DISABLED: "1", TMR_FIXTURE_ATTEMPTS: attempts },
  });
  t.after(async () => {
    worker.kill();
    await rm(cwd, { recursive: true, force: true });
  });
  const next = (type) => new Promise((resolve) => {
    const listener = (message) => {
      if (message.type !== type) return;
      worker.off("message", listener);
      resolve(message);
    };
    worker.on("message", listener);
  });
  const answer = async (prompt, value, type = "prompt") => {
    const following = next(type);
    worker.send({ type: "answer", id: prompt.id, value });
    return following;
  };
  const resume = next("prompt");
  worker.send({ type: "resume", data: {
    issue: { number: 1, url: "https://github.com/example/project/issues/1", title: "Entregar", body: "" },
    harness: "opencode", semanticContext: "", statuses: { planner: "completed", builder: "completed", reviewer: "completed" },
    outputs: { planner: "=== PLAN ===\nDetalhe do plano em memória\n\nHANDOFF: Usar contrato existente" },
  } });
  const { prompt: gate } = await answer((await resume).prompt, true);
  assert.match(gate.title, /Escalar Camisa 9 · Centroavante/);
  assert.match(gate.hint, /shipper:/);
  const { prompt: blocked } = await answer(gate, true);
  assert.match(blocked.title, /Retomar etapa.*shipper/);
  assert.match(blocked.hint, /destino de push/);
  const planning = path.join(cwd, ".planning");
  const readPlanning = (name) => readFile(path.join(planning, name), "utf8");
  assert.match(await readPlanning("STATE.md"), /shipper/i);
  const handoff = await readPlanning("HANDOFF.md");
  assert.match(handoff, /destino de push/);
  assert.match(handoff, /Usar contrato existente/);
  assert.doesNotMatch(handoff, /Detalhe do plano em memória/);
  await assert.rejects(readFile(attempts), { code: "ENOENT" });
  const { prompt: guide } = await answer(blocked, blocked.options.indexOf("Conversar com o shipper sobre a falha"));
  const { prompt: retry } = await answer(guide, "Confira a configuração da origin");
  assert.match(retry.hint, /agente saiu/);
  assert.equal(await readFile(attempts, "utf8"), "ACP\n");
  const { prompt: blockedAgain } = await answer(retry, retry.options.indexOf("Reexecutar os hooks de entrega"));
  assert.match(blockedAgain.hint, /destino de push/);
  const end = await answer(blockedAgain, blockedAgain.options.indexOf("Pausar e retomar depois"), "finish");
  assert.equal(end.status, "blocked");
  assert.match(await readPlanning("STATE.md"), /shipper: blocked/);
});

test("devolve a decisão de shell no formato ACP e prioriza a aprovação única", () => {
  const client = fileURLToPath(new URL("../bin/sdd-acp.js", import.meta.url));
  const agent = `
    const readline = require('node:readline');
    const send = (message) => console.log(JSON.stringify({jsonrpc:'2.0', ...message}));
    let prompt;
    readline.createInterface({input:process.stdin}).on('line', (line) => {
      const {id, method, result} = JSON.parse(line);
      if (method === 'initialize') send({id, result:{protocolVersion:1}});
      if (method === 'session/new') send({id, result:{sessionId:'fixture'}});
      if (method === 'session/prompt') {
        prompt = id;
        send({id:10, method:'session/request_permission',params:{toolCall:{kind:'execute',title:'git fetch'},options:[
          {optionId:'always',kind:'allow_always'},{optionId:'once',kind:'allow_once'},{optionId:'deny',kind:'reject_once'}]}});
      }
      if (id === 10 && !method) {
        if (result?.outcome?.outcome === 'selected' && result.outcome.optionId === 'once') send({id:prompt,result:{stopReason:'end_turn'}});
        else send({id:prompt,error:{code:-32603,message:'resposta de permissão inválida'}});
      }
    });`;
  const result = spawnSync(process.execPath, [client, "client", "--command", process.execPath, "--arg", "-e", "--arg", agent,
    "--no-ensure", "--permission", "allow-all", "--json", "Valide a conexão"], { encoding: "utf8", timeout: 6000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /"stopReason":"end_turn"/);
});

test("o client correlaciona logs ACP e exibe diffs do protocolo e do worktree", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "sdd-acp-logs-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  await writeFile(path.join(cwd, "native.txt"), "original\n");
  await writeFile(path.join(cwd, "local.txt"), "commit\n");
  await writeFile(path.join(cwd, "deleted.txt"), "remover\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "base");
  await writeFile(path.join(cwd, "local.txt"), "edição prévia\n");
  await writeFile(path.join(cwd, "untouched.txt"), "local\n");

  const agent = String.raw`
    const fs = require('node:fs');
    const { resolve } = require('node:path');
    const send = (message) => console.log(JSON.stringify({jsonrpc:'2.0', ...message}));
    const update = (sessionUpdate, toolCallId, fields) =>
      send({method:'session/update',params:{sessionId:'fixture',update:{sessionUpdate,toolCallId,...fields}}});
    require('node:readline').createInterface({input:process.stdin}).on('line', (line) => {
      const {id, method} = JSON.parse(line);
      if (method === 'initialize') send({id, result:{protocolVersion:1}});
      if (method === 'session/new') send({id, result:{sessionId:'fixture'}});
      if (method !== 'session/prompt') return;
      update('tool_call','edit',{title:'Editar configuração',name:'edit',kind:'edit',status:'pending'});
      update('tool_call_update','edit',{status:'in_progress',locations:[{path:'native.txt',line:1}]});
      fs.writeFileSync('native.txt','atualizado\n');
      update('tool_call_update','edit',{status:'completed',content:[{
        type:'diff',path:resolve('native.txt'),oldText:'original\n',newText:'atualizado\n'
      }]});
      update('tool_call','shell',{title:'Executar comando',kind:'execute',status:'in_progress',
        rawInput:{command:'atualizar arquivos',cwd:process.cwd(),apiToken:'ocultar-me'}});
      fs.writeFileSync('local.txt','commit\n');
      fs.writeFileSync('new file.txt','novo\n');
      fs.unlinkSync('deleted.txt');
      update('tool_call_update','shell',{status:'failed',rawOutput:{exitCode:1,stderr:'falha de exemplo'}});
      send({id,result:{stopReason:'end_turn'}});
    });`;
  const client = fileURLToPath(new URL("../bin/sdd-acp.js", import.meta.url));
  const result = spawnSync(process.execPath, [client, "client", "--command", process.execPath, "--arg", "-e", "--arg", agent,
    "--cwd", cwd, "--no-ensure", "--json", "Relate as alterações"], { encoding: "utf8", timeout: 6000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const shell = events.find((event) => event.toolCallId === "shell" && event.type === "tool_call");
  assert.equal(shell.subject, "atualizar arquivos");
  assert.match(shell.input, /atualizar arquivos/);
  assert.match(shell.input, /\[oculto\]/);
  assert.doesNotMatch(shell.input, /ocultar-me/);
  const failure = events.find((event) => event.status === "failed");
  assert.equal(failure.title, shell.title);
  assert.equal(failure.toolCallId, "shell");
  assert.ok(failure.durationMs >= 0);
  assert.match(failure.output, /falha de exemplo/);
  assert.deepEqual(events.find((event) => event.toolCallId === "edit" && event.status === "in_progress").locations, ["native.txt:1"]);
  const diffs = events.filter((event) => event.type === "file_diff");
  assert.equal(diffs.length, 4);
  const patches = Object.fromEntries(diffs.map(({ path, patch }) => [path, patch]));
  assert.match(patches["native.txt"], /-original\n\+atualizado/);
  assert.match(patches["local.txt"], /-edição prévia\n\+commit/);
  assert.match(patches["new file.txt"], /--- \/dev\/null\n\+\+\+ b\/new file.txt/);
  assert.match(patches["deleted.txt"], /\+\+\+ \/dev\/null[\s\S]*-remover/);
  assert.equal(events.at(-1).type, "result");
});

test("o monitor mantém a ordem e o conteúdo dos diffs quando vários arquivos entram em um commit", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "sdd-acp-diff-batches-"));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const commit = (name) => {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", name);
  };
  const paths = Array.from({ length: 36 }, (_, index) => `arquivo-${String(index).padStart(2, "0")}.txt`);
  const write = (content) => Promise.all(paths.map((file) => writeFile(path.join(cwd, file), content)));
  const events = [];
  let observer;
  try {
    git("init", "-q");
    await write("original\n");
    commit("base");
    observer = await observeDiffs(cwd, (event) => events.push(event));

    await write("alterado\n");
    await observer.scan();
    commit("mudanças");
    await observer.scan();
    assert.deepEqual(events.map(({ path }) => path), paths);
    assert.ok(events.every(({ patch }) => patch.includes("-original\n+alterado")));

    await write("no commit\n");
    commit("novo conteúdo");
    await observer.scan();
    assert.deepEqual(events.slice(paths.length).map(({ path }) => path), paths);
    assert.ok(events.slice(paths.length).every(({ patch }) => patch.includes("-alterado\n+no commit")));
  } finally {
    await observer?.stop();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("carrega o hook Codex ao lado da configuração do usuário e só aprova o hash exibido", async () => {
  const env = codexRtkEnv({ CODEX_CONFIG: '{"hooks":{"Stop":[]},"features":{"example":true}}' });
  const config = JSON.parse(env.CODEX_CONFIG);
  assert.deepEqual(config.features, { example: true });
  assert.deepEqual(config.hooks.Stop, []);
  assert.equal(codexRtkEnv(env), env);
  assert.deepEqual(config.hooks.PreToolUse[0].hooks[0], { type: "command", command: "rtk hook codex" });
  const hook = { enabled: true, eventName: "preToolUse", matcher: "Bash", command: "rtk hook codex", key: "session:rtk", currentHash: "sha256:123" };
  const calls = [];
  const rpc = { async request(method, params) {
    calls.push([method, params]);
    return method.endsWith("list") ? { hooks: [hook] } : { trusted: true };
  } };
  await reviewCodexRtk(rpc, "/work", () => false, () => {});
  assert.equal(calls.length, 1);
  await reviewCodexRtk(rpc, "/work", (_title, _default, detail) => detail.includes(hook.currentHash), assert.fail);
  assert.deepEqual(calls.at(-1), ["_codex/hooks/trust", { cwd: "/work", hooks: [{ key: hook.key, currentHash: hook.currentHash }] }]);
});

test("habilita a substituição do MCP duplicado somente em sessões Codex que recebem servidor", () => {
  const env = { PATH: "/bin" };
  assert.equal(mcpAgentEnv(env, "claude", [{}]), env);
  assert.equal(mcpAgentEnv(env, "codex", []), env);
  assert.deepEqual(mcpAgentEnv(env, "codex", [{}]), { ...env, DISABLE_MCP_CONFIG_FILTERING: "true" });
});

test("confirma a exploração do CodeGraph pela resposta MCP da chamada", { timeout: 5000 }, async (t) => {
  const statuses = [];
  const server = observeMcp({ name: "codegraph", command: process.execPath, args: ["-e", `
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const {id, method, params} = JSON.parse(line);
      if (id == null) return;
      const query = params?.arguments?.query;
      const response = {jsonrpc: '2.0', id, result: {}};
      if (method === 'tools/list') response.result.tools = [{name: 'codegraph_explore'}];
      if (method === 'tools/call') {
        const text = {
          no_index: 'No CodeGraph project is loaded for this session.',
          wrong_path: "The project at /test isn't indexed with codegraph (no .codegraph/ directory found).",
          blank: '  ',
        }[query] ?? 'No relevant code found for this query.';
        response.result = {content: [{type: 'text', text}]};
        if (query === 'mcp_error') response.result.isError = true;
      }
      if (query === 'rpc_error') {
        delete response.result;
        response.error = {code: -32602, message: 'argumento inválido'};
      }
      console.log(JSON.stringify(response));
    });
  `], env: [] }, (status) => statuses.push(status));
  t.after(() => server.close());
  const child = spawn(server.server.command, server.server.args, { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.kill());
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const request = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const response = JSON.parse((await responses.next()).value);
    server.update();
    assert.equal(response.id, id);
    return response;
  };
  await request(1, "initialize");
  assert.deepEqual(statuses, ["connecting"]);
  const reply = await request("tools", "tools/list");
  assert.equal(reply.result.tools[0].name, "codegraph_explore");
  assert.deepEqual(statuses, ["connecting", "connected"]);
  assert.equal(server.hasExploration(), false);
  const explore = (query, name = "codegraph_explore") => request(query, "tools/call", { name, arguments: { query } });
  await explore("different_tool", "codegraph_status");
  assert.equal(server.hasExploration(), false);
  for (const query of ["rpc_error", "mcp_error", "no_index", "wrong_path", "blank"]) {
    await explore(query);
    assert.equal(server.hasExploration(), false, query);
  }
  await explore("no_matches");
  assert.equal(server.hasExploration(), true);
  await explore("rpc_error");
  assert.equal(server.hasExploration(), true);
  assert.deepEqual(statuses, ["connecting", "connected"]);
  child.stdin.end();
});

test("mantém explícito que a sessão terminou sem confirmar o MCP", () => {
  const statuses = [];
  const server = observeMcp({ command: "codegraph", args: [] }, (status) => statuses.push(status));
  server.close();
  assert.deepEqual(statuses, ["connecting", "unconfirmed"]);
});

test("registra falha quando o processo do MCP não inicia", { timeout: 5000 }, async () => {
  const statuses = [];
  const server = observeMcp({ command: path.join(tmpdir(), "sdd-mcp-bin-inexistente"), args: [] }, (status) => statuses.push(status));
  try {
    const child = spawn(server.server.command, server.server.args, { stdio: ["pipe", "ignore", "inherit"] });
    const [code] = await once(child, "exit");
    assert.notEqual(code, 0);
  } finally {
    server.close();
  }
  assert.deepEqual(statuses, ["connecting", "failed"]);
});

test("carrega as skills aprovadas e só permite o fallback local com a seleção vazia", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "sdd-test-skills-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const first = ".agents/skills/example/SKILL.md";
  const second = ".opencode/skills/legacy/SKILL.md";
  const local = ".opencode/skills/example/SKILL.md";
  for (const [file, content] of [[first, "Instruções da primeira aprovada"], [second, "Instruções da segunda aprovada"], [local, "Instruções locais"]]) {
    await mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
    await writeFile(path.join(cwd, file), content);
  }
  const approved = ["example", "legacy"].map((slug) => ({ id: `owner/repo/${slug}`, slug }));
  const installed = approved.map(({ id }, index) => ({ id, file: [first, second][index] }));
  const ready = await prepareApprovedSkills(approved, installed, cwd);
  assert.deepEqual(ready.available, installed);
  assert.deepEqual(ready.missing, []);
  assert.match(ready.prompt, /USO OBRIGATÓRIO/);
  assert.match(ready.prompt, /Instruções da primeira aprovada/);
  assert.match(ready.prompt, /Instruções da segunda aprovada/);
  assert.doesNotMatch(ready.prompt, /Instruções locais/);

  const partial = await prepareApprovedSkills(approved, installed.slice(1), cwd);
  assert.deepEqual(partial.missing, [approved[0]]);
  assert.equal(partial.prompt, null);
  await rm(path.join(cwd, first));
  const removed = await prepareApprovedSkills(approved, installed, cwd);
  assert.deepEqual(removed, partial);
  const empty = await prepareApprovedSkills([], installed, cwd);
  assert.match(empty.prompt, /pode recorrer às skills locais/);
  assert.doesNotMatch(empty.prompt, /Instruções da segunda aprovada/);
});

test("audita a seleção e instala no projeto as skills aprovadas com ressalvas", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "sdd-test-install-skills-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "audit.py"), `import json, sys
skill_id = sys.argv[2]
status = "fail" if skill_id.endswith("/blocked") else "warn"
print(json.dumps({"audit": {"id": skill_id, "audits": [{"provider": "Scanner", "status": status}]}}))
`);
  await writeFile(path.join(cwd, "npx"), `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
assert.deepEqual(process.argv.slice(2), ["-y", "skills", "add", "owner/repo", "--skill", "Example Skill",
  "--rename", "example", "--agent", "claude-code", "--copy", "--yes"]);
fs.mkdirSync(".claude/skills/example", { recursive: true });
fs.writeFileSync(".claude/skills/example/SKILL.md", "Instruções instaladas");
fs.writeFileSync("skills-lock.json", JSON.stringify({ skills: { example: { source: "owner/repo" } } }));
`, { mode: 0o700 });
  const module = new URL("../skills/acp-client/scripts/tmr_review.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { installApprovedSkills, prepareApprovedSkills } from ${JSON.stringify(module)};
    const skills = [
      { id: "owner/repo/example", source: "owner/repo", slug: "example", name: "Example Skill" },
      { id: "owner/repo/blocked", source: "owner/repo", slug: "blocked" },
    ];
    const logs = [];
    const { installed, failures } = await installApprovedSkills(skills, "audit.py", process.cwd(), "claude",
      (level, message) => logs.push({ level, message }));
    const ready = await prepareApprovedSkills(skills.slice(0, 1), installed, process.cwd());
    console.log(JSON.stringify({ ready, failures: [...failures], logs }));
  `], { cwd, env: { ...process.env, PATH: `${cwd}${path.delimiter}${process.env.PATH}` }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const { ready, failures, logs } = JSON.parse(result.stdout);
  assert.deepEqual(ready.available, [{ id: "owner/repo/example", file: ".claude/skills/example/SKILL.md" }]);
  assert.deepEqual(ready.missing, []);
  assert.match(ready.prompt, /Instruções instaladas/);
  assert.deepEqual(failures, [["owner/repo/blocked", "Auditoria do skills.sh de owner/repo/blocked · Scanner (fail)"]]);
  assert.ok(logs.some(({ level, message }) => level === "warn" && message.includes("Scanner (warn)")));
  assert.ok(!logs.some(({ message }) => message.startsWith("Instalando owner/repo/blocked")));
});

test("parar o agente encerra pergunta pendente e aciona cancelamento da fase", async (t) => {
  const moduleUrl = new URL("../skills/acp-client/scripts/tmr_web_input.mjs", import.meta.url).href;
  const script = `import * as input from ${JSON.stringify(moduleUrl)};
    input.connect();
    input.setStopPhase(() => input.send({ type: "stopped" }));
    input.confirm("Permitir?", "n").then((value) => input.send({ type: "resolved", value }));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => child.kill());
  const messages = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout aguardando cancelamento")), 5000);
    child.on("error", reject);
    child.on("message", (message) => {
      messages.push(message);
      if (message.type === "prompt") child.send({ type: "stop-phase" });
      if (message.type === "resolved") { clearTimeout(timer); resolve(); }
    });
  });
  assert.ok(messages.some(({ type }) => type === "answered"));
  assert.ok(messages.some(({ type }) => type === "stopped"));
  assert.equal(messages.find(({ type }) => type === "resolved").value, false);
});

test("acumula custo por sessão com cache e substitui a estimativa pelo snapshot ACP", () => {
  const model = { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 };
  const turn = { totalTokens: 1_500, inputTokens: 400, outputTokens: 100, cachedReadTokens: 900, cachedWriteTokens: 100, thoughtTokens: 50 };
  const codex = new SessionUsage();
  codex.update({ used: 16_000, size: 200_000 });
  codex.addTurn(turn, model);
  codex.addTurn(turn, model);
  const opencode = new SessionUsage();
  opencode.addTurn(turn, model);
  opencode.update({ cost: { amount: 0.005, currency: "USD" } });
  opencode.update({ cost: { amount: 0.01, currency: "USD" } });
  const missing = new SessionUsage();
  missing.addTurn(turn, {});

  assert.equal(summarizeUsage([codex]).cost, 0.00892);
  assert.equal(summarizeUsage([opencode]).cost, 0.01);
  assert.deepEqual(summarizeUsage([codex, opencode, missing]), {
    tokens: 6_000, cost: 0.01892, costEstimated: true, costPartial: true,
  });
  assert.equal(codex.contextUsed, 16_000);
});

test("soma turnos posteriores sem repetir o custo incluído em snapshots", () => {
  const planner = new SessionUsage();
  planner.update({ cost: { amount: 0.04, currency: "USD" } });
  const builder = new SessionUsage();
  const model = { input: 2, output: 8 };
  const turn = { inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 };
  builder.update({ cost: { amount: 0.006, currency: "USD" } });
  builder.addTurn(turn, model, { reportVersion: 0 });
  builder.addTurn(turn, model, { reportVersion: 1 });
  builder.addTurn(null, model, { reportVersion: 1 });

  const restored = JSON.parse(JSON.stringify([planner, builder]));
  const total = summarizeUsage(restored);
  assert.equal(total.tokens, 3_000);
  assert.ok(Math.abs(total.cost - 0.052) < 1e-12);
  assert.equal(total.costEstimated, true);
  assert.equal(total.costPartial, true);

  builder.update({ cost: { amount: 0.013, currency: "USD" } });
  assert.deepEqual(summarizeUsage([builder]), { tokens: 3_000, cost: 0.013, costEstimated: false, costPartial: false });
});

test("preserva o texto final do Lavish e considera a última decisão enviada para cada skill", () => {
  const suggestions = { local: [], remote: [{ name: "<script>React</script>", url: "https://skills.sh/org/repo/react" }] };
  const state = { notes: [], decisions: new Map() };
  applyReviewPrompts(state, [
    { tag: "tmr-plan-review", prompt: '{"decisions":[["skill-0","aprovar"],["skill-1","aprovar"]],"feedback":"Usar React"}' },
    { tag: "tmr-plan-review", prompt: '{"decisions":[["skill-0","rejeitar"]]}' },
    { tag: "annotation", text: "Trecho selecionado", prompt: "Cobrir também a navegação por teclado." },
  ], suggestions);
  assert.deepEqual([...state.decisions], [[0, "rejeitar"]]);
  assert.deepEqual(state.notes, ["Usar React", "Cobrir também a navegação por teclado."]);
  applyReviewPrompts(state, [
    { tag: "tmr-plan-review", prompt: '{"decisions":[["skill-0","aprovar"]]}' },
    { tag: "tmr-plan-review", prompt: '{"decisions":[["skill-0",""]]}' },
  ], suggestions);
  assert.equal(state.decisions.size, 0);
  const html = buildReviewHtml("Plano", "<img src=x>", suggestions);
  assert.ok(html.includes("&lt;img src=x&gt;"));
  assert.ok(html.includes("&lt;script&gt;React&lt;/script&gt;"));
  assert.match(html, /Aprovar para uso obrigatório/);
});

test("registra cada consulta do RTK e preserva a resposta do hook nativo", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "sdd-test-rtk-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = path.join(dir, "rtk");
  await writeFile(binary, [
    "#!/bin/sh",
    'case "$2:$3" in',
    '  opencode:--help) echo ajuda ;;',
    '  opencode:"git status") echo \'{"command":"rtk git status"}\' ;;',
    '  opencode:pwd) echo \'{}\' ;;',
    '  opencode:false) echo "erro" >&2; exit 3 ;;',
    '  codex:) cat >/dev/null ;;',
    'esac',
    "",
  ].join("\n"), { mode: 0o700 });
  const previousPath = process.env.PATH;
  const events = [];
  let audit;
  try {
    process.env.PATH = [dir, previousPath].join(path.delimiter);
    audit = observeRtk((event) => events.push(event), assert.fail);
  } finally {
    process.env.PATH = previousPath;
  }
  const hook = (harness, command, input) => spawnSync("rtk", ["hook", harness, ...command], { env: audit.env, encoding: "utf8", input });
  try {
    assert.equal(hook("opencode", ["--help"]).stdout.trim(), "ajuda");
    assert.deepEqual(JSON.parse(hook("opencode", ["git status"]).stdout), { command: "rtk git status" });
    assert.equal(hook("opencode", ["pwd"]).stdout.trim(), "{}");
    assert.equal(hook("opencode", ["false"]).status, 3);
    assert.equal(hook("codex", [], '{"tool_input":{"command":"printf ok"}}').stdout, "");
  } finally {
    audit.close();
  }
  assert.deepEqual(events, [
    { status: "reescrito", command: "git status" },
    { status: "sem reescrita", command: "pwd" },
    { status: "falhou", command: "false" },
    { status: "sem reescrita", command: "printf ok" },
  ]);
});

test("isola a economia do RTK e soma o ranking após retomar sem contar novamente o histórico", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "sdd-test-savings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "rtk"), '#!/bin/sh\ncat "$RTK_DB_PATH.json"\n', { mode: 0o700 });
  const sqlite = spawnSync("sqlite3", ["-json", ":memory:", "SELECT 1"], { encoding: "utf8" }).status === 0;

  async function session(name, saved, total, entries) {
    const scratch = path.join(dir, name);
    await mkdir(scratch);
    const previousPath = process.env.PATH;
    let savings;
    try {
      process.env.PATH = [dir, previousPath].join(path.delimiter);
      savings = createToolSavings({ enabled: true, cwd: dir, scratch, saved });
    } finally {
      process.env.PATH = previousPath;
    }
    const db = savings.env.RTK_DB_PATH;
    if (sqlite) {
      const schema = "PRAGMA journal_mode=WAL; CREATE TABLE commands (rtk_cmd TEXT, saved_tokens INTEGER);";
      const fixture = spawnSync("sqlite3", [db, schema + entries], { encoding: "utf8" });
      assert.equal(fixture.status, 0, fixture.stderr);
    } else {
      await writeFile(db, "");
    }
    await writeFile(`${db}.json`, JSON.stringify({ summary: { total_saved: total } }));
    return savings;
  }

  const first = await session("first", undefined, 80, "INSERT INTO commands VALUES ('rtk git diff private-path', 60), ('rtk ast-grep', 20);");
  const other = await session("other", undefined, 0, "");
  first.observe("CodeGraph");
  await Promise.all([first.refresh(), other.refresh()]);
  assert.equal(first.summary().tokens, 80);
  assert.equal(other.summary().tokens, 0);
  assert.notEqual(first.env.RTK_DB_PATH, other.env.RTK_DB_PATH);

  const restored = await session("restored", first.summary(), 100,
    "INSERT INTO commands VALUES ('rtk ast-grep', 95), ('rtk git log private-path', 5);");
  await restored.finishPhase();
  assert.deepEqual(restored.summary(), {
    tokens: 180,
    tools: sqlite ? [{ tool: "ast-grep via RTK", tokens: 115 }, { tool: "Git via RTK", tokens: 65 }] : [{ tool: "RTK sem detalhamento", tokens: 180 }],
    unmeasured: ["CodeGraph"], partial: false, unavailable: false,
  });
  await writeFile(`${restored.env.RTK_DB_PATH}.json`, "{}\n");
  await restored.refresh();
  assert.equal(restored.summary().tokens, 180);
  assert.equal(restored.summary().partial, true);
});

test("só aceita a skill aprovada como aplicada quando há declaração com evidência", () => {
  const skills = [{ id: "owner/repo/first" }, { id: "owner/repo/second" }];
  assert.deepEqual(unappliedSkills("Usei owner/repo/first.", skills), ["owner/repo/first", "owner/repo/second"]);
  assert.deepEqual(unappliedSkills("SKILL_APLICADA: owner/repo/first — src/a.ts\nSKILL_APLICADA: owner/repo/second", skills),
    ["owner/repo/second"]);
  assert.deepEqual(unappliedSkills("- **SKILL_APLICADA**: `owner/repo/first` — src/a.ts\nSKILL_APLICADA: owner/repo/second - rota", skills), []);
});
