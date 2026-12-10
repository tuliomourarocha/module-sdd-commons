import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { deliveryStart, runDelivery } from "../skills/acp-client/scripts/tmr_delivery.mjs";
import { readPlanningContext, writePlanningCheckpoint } from "../skills/acp-client/scripts/tmr_planning.mjs";
import { changesRequested, fixerFor, needsCodegraphExploration, phaseProblem, settleStage } from "../skills/acp-client/scripts/tmr_recovery.mjs";

const hook = fileURLToPath(new URL("../hooks/shipper.py", import.meta.url));

test("a memória do TMR só reaproveita um par consistente da mesma issue", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "sdd-planning-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const planning = path.join(cwd, ".planning");
  const stateFile = path.join(planning, "STATE.md");
  const handoffFile = path.join(planning, "HANDOFF.md");
  const issue = { number: 1, url: "https://github.com/example/project/issues/1", title: "Entregar" };
  const report = "<!-- CI_REPORT:START -->\nRelatório anterior do CI\n<!-- CI_REPORT:END -->";
  const base = {
    issue, statuses: { planner: "completed", builder: "queued", reviewer: "queued", shipper: "queued" },
    handoffs: { planner: "Manter a API compatível" }, files: [],
  };
  await mkdir(planning);
  await writeFile(handoffFile, `# Handoff\n\n${report}\n`);
  writePlanningCheckpoint(cwd, base);
  assert.match(readPlanningContext(cwd, issue.url), /Manter a API compatível/);
  assert.equal(readPlanningContext(cwd, "https://github.com/example/other/issues/1"), "");

  const olderState = await readFile(stateFile, "utf8");
  writePlanningCheckpoint(cwd, {
    ...base, handoffs: { ...base.handoffs, builder: "Alterou o contrato de leitura" }, files: ["src/api.js"],
    statuses: { ...base.statuses, builder: "completed" },
  });
  const context = readPlanningContext(cwd, issue.url);
  assert.match(context, /Alterou o contrato de leitura/);
  assert.match(context, /src\/api\.js/);
  assert.doesNotMatch(context, /Relatório anterior do CI/);
  const handoff = await readFile(handoffFile, "utf8");
  assert.ok(handoff.includes(report));
  assert.equal(handoff.match(/<!-- TMR_CHECKPOINT:START -->/g)?.length, 1);
  assert.deepEqual((await readdir(planning)).sort(), ["HANDOFF.md", "STATE.md"]);
  await writeFile(stateFile, olderState);
  assert.equal(readPlanningContext(cwd, issue.url), "");
});

test("o gate do ACP rejeita o hook que saiu com zero sem comprovar commit e push", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "sdd-acp-gate-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  git("init", "-b", "develop");
  git("-c", "user.name=Tester", "-c", "user.email=tester@example.com", "commit", "--allow-empty", "-m", "initial");
  git("remote", "add", "origin", "git@github.com:example/project.git");
  await mkdir(path.join(cwd, "hooks"));
  await writeFile(path.join(cwd, "hooks", "shipper.py"), 'import sys\nprint("Nada para enviar")\nprint(sys.stdin.read())\n');
  const result = await runDelivery({
    root: cwd, cwd, issue: { number: 1, title: "Teste", url: "https://github.com/example/project/issues/1" },
    delivery: deliveryStart(cwd), outputs: { builder: "Detalhes da entrega.\n- **HANDOFF:** Contexto local" },
    report: () => {}, checkpoint: () => {},
  });
  assert.equal(result.verified, undefined);
  assert.match(result.error, /código 0.*\nNada para enviar/);
  assert.match(result.error, /Detalhes da entrega/);
  assert.doesNotMatch(result.error, /Contexto local/);
});

test("a entrega preserva o commit após rejeição do push e confirma a branch em origin", { skip: process.platform === "win32", timeout: 15000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "sdd-delivery-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "project");
  const origin = path.join(dir, "origin.git");
  const bin = path.join(dir, "bin");
  const planning = path.join(cwd, ".planning");
  await mkdir(bin);
  await mkdir(planning, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "develop");
  git("init", "--bare", origin);
  git("config", "user.email", "tester@example.com");
  git("config", "user.name", "Tester");
  git("remote", "add", "origin", origin);
  await writeFile(path.join(cwd, "app.txt"), "original\n");
  git("add", "app.txt");
  git("commit", "-m", "initial");
  git("push", "-u", "origin", "develop");
  const baseline = git("rev-parse", "HEAD");
  await writeFile(path.join(bin, "gh"), `#!/bin/sh
case "$1 $2" in
  "auth status") test ! -f .planning/fail-auth ;;
  "pr view")
    printf '{"number":1,"url":"https://github.com/example/project/pull/1","baseRefName":"develop","state":"OPEN","headRefOid":"%s"}\n' "$(git rev-parse HEAD)" ;;
  "pr checks")
    if test -f .planning/fail-ci; then
      echo '[{"name":"tests","bucket":"fail"}]'
      exit 1
    fi
    if test -f .planning/wait-ci; then
      echo 'no checks reported' >&2
      exit 1
    fi
    echo '[{"name":"tests","bucket":"pass"}]' ;;
  "run list") printf '[{"name":"tests","status":"completed","conclusion":"success","headSha":"%s"}]\\n' '${baseline}' ;;
  "issue view") echo '{"number":1,"title":"Entregar","state":"CLOSED","url":"https://github.com/example/project/issues/1"}' ;;
  "project list") echo '{"projects":[{"id":"project-id","number":7,"title":"Quadro da squad"}],"totalCount":1}' ;;
  "project item-list") echo '{"items":[{"id":"issue-item","content":{"url":"https://github.com/example/project/issues/1"}}]}' ;;
  "project field-list") echo '{"fields":[{"id":"status-field","name":"Status","options":[{"id":"done-option","name":"Done"}]}]}' ;;
  "project item-edit")
    if test -f .git/fail-project; then
      echo 'fixture-project-update-failed' >&2
      exit 1
    fi
    test "$*" = 'project item-edit --id issue-item --project-id project-id --field-id status-field --single-select-option-id done-option' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const rejectPush = path.join(origin, "hooks", "pre-receive");
  await writeFile(rejectPush, "#!/bin/sh\necho fixture-push-rejected >&2\nexit 1\n", { mode: 0o700 });
  const ship = (start, ...extra) => spawnSync("python3", [hook, "--run", "--repo", cwd, "--issue", "1",
    "--delivery-from", start, "--context-file", "-", "--fail-on-ci", ...extra], {
    cwd, encoding: "utf8", input: '{"summary":"Entrega em teste"}', timeout: 7000,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, SDD_GITHUB_PROJECT: "", PYTHONDONTWRITEBYTECODE: "1", CI_WATCH_TIMEOUT: "0" },
  });
  const clean = ship(baseline);
  assert.equal(clean.status, 2, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /nenhum arquivo ou commit/);
  assert.equal(git("branch", "--show-current"), "develop");

  await writeFile(path.join(cwd, "app.txt"), "implementação\n");
  const failAuth = path.join(planning, "fail-auth");
  await writeFile(failAuth, "");
  const noAuth = ship(baseline);
  assert.equal(noAuth.status, 2, noAuth.stdout + noAuth.stderr);
  assert.match(noAuth.stdout, /GitHub CLI sem autenticação/);
  assert.equal(git("branch", "--show-current"), "develop");
  assert.equal(git("rev-parse", "HEAD"), baseline);
  await rm(failAuth);
  const first = ship(baseline);
  assert.equal(first.status, 2, first.stdout + first.stderr);
  assert.match(first.stdout, /fixture-push-rejected/);
  assert.doesNotMatch(first.stdout, /SDD_DELIVERY_VERIFIED|Issue GitHub/);
  const branch = git("branch", "--show-current");
  const firstCommit = git("rev-parse", "HEAD");
  assert.notEqual(branch, "develop");
  assert.notEqual(firstCommit, baseline);
  assert.equal(git("ls-remote", "origin", `refs/heads/${branch}`), "");

  await rm(rejectPush);
  await writeFile(path.join(cwd, "fix.txt"), "correção\n");
  await writeFile(path.join(planning, "STATE.md"), "estado local\n");
  git("add", ".planning/STATE.md");
  const failCI = path.join(planning, "fail-ci");
  await writeFile(failCI, "");
  const rejectedCI = ship(baseline, "--resume-branch", branch);
  assert.equal(rejectedCI.status, 2, rejectedCI.stdout + rejectedCI.stderr);
  assert.match(rejectedCI.stdout, /SDD_DELIVERY_VERIFIED/);
  assert.match(rejectedCI.stdout, /CI check \[fail\]/);
  assert.doesNotMatch(rejectedCI.stdout, /GITHUB_SYNC_OK/);
  assert.match(await readFile(path.join(planning, "STATE.md"), "utf8"), /Gate:\*\* `blocked`/);
  const published = git("rev-parse", "HEAD");

  await rm(failCI);
  const waitCI = path.join(planning, "wait-ci");
  await writeFile(waitCI, "");
  const pending = ship(baseline, "--resume-branch", branch);
  assert.equal(pending.status, 2, pending.stdout + pending.stderr);
  assert.match(pending.stdout, /CI check \[pending\].*nenhum check publicado/);
  assert.doesNotMatch(pending.stdout, /GITHUB_SYNC_OK/);
  assert.match(await readFile(path.join(planning, "HANDOFF.md"), "utf8"), /CI_REPORT:START/);
  await rm(waitCI);
  git("switch", "develop");
  const retry = ship(baseline, "--resume-branch", branch, "--project", "Quadro da squad");
  assert.equal(retry.status, 0, retry.stdout + retry.stderr);
  const head = git("rev-parse", "HEAD");
  assert.equal(head, published);
  assert.equal(git("rev-parse", "HEAD^"), firstCommit);
  assert.equal(git("ls-remote", "origin", `refs/heads/${branch}`), `${head}\trefs/heads/${branch}`);
  assert.match(retry.stdout, /SDD_DELIVERY_VERIFIED/);
  assert.match(retry.stdout, /Project `Quadro da squad` → Status `Done`/);
  assert.match(retry.stdout, /hook ✓ shipper — success/);
  assert.match(await readFile(path.join(planning, "STATE.md"), "utf8"), /Gate:\*\* `done`/);
  assert.equal(git("ls-tree", "--name-only", "HEAD", "fix.txt", ".planning"), "fix.txt");
  assert.equal(git("rev-parse", "develop"), baseline);

  const failProject = path.join(cwd, ".git", "fail-project");
  await writeFile(failProject, "");
  const rejectedProject = ship(baseline, "--resume-branch", branch, "--project", "Quadro da squad");
  assert.equal(rejectedProject.status, 2, rejectedProject.stdout + rejectedProject.stderr);
  assert.match(rejectedProject.stdout, /fixture-project-update-failed/);
  assert.match(rejectedProject.stdout, /hook ✓ shipper — critical/);
  assert.match(await readFile(path.join(planning, "STATE.md"), "utf8"), /Gate:\*\* `blocked`/);
  await rm(failProject);

  await writeFile(path.join(cwd, "fix.txt"), "mudança com checkpoint staged\n");
  git("add", "fix.txt", ".planning/STATE.md");
  git("commit", "-m", "commit local misto");
  const mixedCommit = ship(head, "--resume-branch", branch);
  assert.equal(mixedCommit.status, 2, mixedCommit.stdout + mixedCommit.stderr);
  assert.match(mixedCommit.stdout, /inclui STATE\.md ou HANDOFF\.md/);
  assert.equal(git("ls-remote", "origin", `refs/heads/${branch}`), `${head}\trefs/heads/${branch}`);
});

test("cria uma branch da develop atual, reaplica o commit da issue e preserva o arquivo local conflitante", { skip: process.platform === "win32", timeout: 15000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "sdd-delivery-branch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "project");
  const bin = path.join(dir, "bin");
  await mkdir(cwd);
  await mkdir(bin);
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "develop");
  git("init", "--bare", path.join(dir, "origin.git"));
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.com");
  git("remote", "add", "origin", path.join(dir, "origin.git"));
  await writeFile(path.join(cwd, "local.txt"), "original\n");
  git("add", "local.txt");
  git("commit", "-m", "base");
  const oldBase = git("rev-parse", "HEAD");
  await writeFile(path.join(cwd, "local.txt"), "atualizado em develop\n");
  git("commit", "-am", "atualiza develop");
  const upstream = git("rev-parse", "HEAD");
  git("push", "origin", "develop");
  git("switch", "-c", "feat/legado", oldBase);
  git("branch", "-f", "develop", oldBase);
  await writeFile(path.join(cwd, "legado.txt"), "commit anterior à issue\n");
  git("add", "legado.txt");
  git("commit", "-m", "outra issue");
  const baseline = git("rev-parse", "HEAD");
  await writeFile(path.join(cwd, "app.txt"), "commit desta issue\n");
  git("add", "app.txt");
  git("commit", "-m", "esta issue");
  const original = git("rev-parse", "HEAD");
  await writeFile(path.join(cwd, "local.txt"), "alteração local de outro trabalho\n");
  await writeFile(path.join(cwd, "pendente.txt"), "mudança adicional da issue\n");
  await mkdir(path.join(cwd, ".planning"));
  const checkpoint = "<!-- TMR_CHECKPOINT:START -->\nContexto local da issue\n<!-- TMR_CHECKPOINT:END -->";
  for (const name of ["STATE.md", "HANDOFF.md"]) await writeFile(path.join(cwd, ".planning", name), `${checkpoint}\n`);
  const prBody = path.join(dir, "pr-body.md");
  await writeFile(path.join(bin, "gh"), `#!/bin/sh
case "$1 $2" in
  "auth status") exit 0 ;;
  "pr view")
    if test "$3" = 1; then
      printf '{"number":1,"url":"https://github.com/example/project/pull/1","headRefOid":"%s"}\\n' "$(git rev-parse HEAD)"
    else
      echo '{"number":42,"url":"https://github.com/example/project/pull/42","baseRefName":"develop","state":"MERGED","headRefOid":"${original}"}'
    fi ;;
  "pr create")
    test "$9" = "--body-file" && test "\${10}" = "-" || exit 2
    cat > "$PR_BODY_FIXTURE"
    echo "https://github.com/example/project/pull/1" ;;
  "pr checks")
    test "$3" = 1 || exit 2
    if test ! -f "$CI_FIXTURE"; then
      touch "$CI_FIXTURE"
      echo '[]'
    else
      echo '[{"name":"tests","bucket":"pass"}]'
    fi ;;
  "issue view") echo '{"number":1,"title":"Entregar","state":"CLOSED"}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const result = spawnSync("python3", [hook, "--run", "--repo", cwd, "--issue", "1",
    "--delivery-from", baseline, "--files", "app.txt", "pendente.txt"], {
    cwd, encoding: "utf8", timeout: 10000,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, SDD_GITHUB_PROJECT: "",
      PYTHONDONTWRITEBYTECODE: "1", CI_WATCH_INTERVAL: "1", CI_WATCH_TIMEOUT: "5", CI_FIXTURE: path.join(dir, "checks"), PR_BODY_FIXTURE: prBody },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Arquivos fora da entrega ficaram no stash/);
  assert.match(result.stdout, /status=unknown.*nenhum check publicado/);
  assert.match(result.stdout, /CI check \[pass\]/);
  assert.notEqual(git("branch", "--show-current"), "feat/legado");
  assert.equal(git("rev-parse", "HEAD~2"), upstream);
  assert.equal(git("rev-parse", "develop"), upstream);
  assert.equal(git("rev-parse", "feat/legado"), original);
  assert.equal(git("diff", "--name-only", upstream, "HEAD"), "app.txt\npendente.txt");
  assert.equal(git("show", "stash@{0}:local.txt"), "alteração local de outro trabalho");
  assert.equal(git("ls-tree", "--name-only", "stash@{0}^3", ".planning"), "");
  assert.equal(await readFile(path.join(cwd, "local.txt"), "utf8"), "atualizado em develop\n");
  for (const name of ["STATE.md", "HANDOFF.md"]) assert.ok((await readFile(path.join(cwd, ".planning", name), "utf8")).includes(checkpoint));
  const body = await readFile(prBody, "utf8");
  assert.match(body, /## O que foi feito/);
  assert.doesNotMatch(body, /TMR_CHECKPOINT|Contexto local da issue/);
});

test("repete a fase após o agente responsável devolver a correção", async () => {
  const requests = [];
  const blocks = [];
  const result = await settleStage({
    run(context) {
      requests.push(context);
      return requests.length === 1 ? { error: "pre-receive hook recusou o push" } : { completed: true };
    },
    recover(error) {
      assert.match(error, /pre-receive/);
      return { ready: fixerFor("shipper") === "builder", notes: "builder corrigiu a validação" };
    },
    wait: () => assert.fail("correção disponível"),
    onBlocked: (error) => blocks.push(error),
  });
  assert.deepEqual(result, { completed: true });
  assert.equal(blocks.length, 1);
  assert.match(requests[1], /builder corrigiu/);
});

test("mantém o bloqueio após tentativas e pausa somente por decisão humana", async () => {
  let retries = 0;
  const result = await settleStage({
    run: () => { throw new Error("origin inacessível"); },
    recover: () => { retries++; return { ready: true }; },
    wait: (error) => { assert.equal(error, "origin inacessível"); return false; },
    onBlocked: () => {},
  });
  assert.equal(retries, 2);
  assert.deepEqual(result, { blocked: "origin inacessível" });
  assert.equal(phaseProblem({ stopReason: "end_turn", output: "**BLOQUEIO:** chave SSH indisponível" }), "chave SSH indisponível");
  assert.match(phaseProblem({ stopReason: "end_turn", output: "veredito CHANGES_REQUESTED" }, { requireVerdict: true }), /CHANGES_REQUESTED/);
});

test("bloqueio do review volta ao builder; os demais não saltam de agente", () => {
  const rejected = { stopReason: "end_turn", output: "Bloqueio: ORM vazando no domínio\nVEREDITO: CHANGES_REQUESTED" };
  assert.equal(changesRequested(rejected), true);
  assert.equal(phaseProblem(rejected, { requireVerdict: true }), rejected.output);
  assert.equal(fixerFor("reviewer", { changesRequested: true }), "builder");
  assert.equal(fixerFor("reviewer", { error: "Parecer sem veredito conclusivo." }), null);
  assert.equal(fixerFor("shipper", { error: "CodeGraph indisponível.", codegraphBlocked: true }), null);
  assert.equal(fixerFor("planner", { error: "sem acesso" }), null);
  assert.equal(fixerFor("builder", { error: "sem acesso" }), null);
});

test("repete a consulta ausente quando a fase tem saída ou declara bloqueio no CodeGraph", () => {
  const blocked = { stopReason: "end_turn", output: "**BLOQUEIO:** CodeGraph indisponível." };
  assert.equal(needsCodegraphExploration(blocked), true);
  assert.equal(needsCodegraphExploration(blocked, { requireVerdict: true }), true);
  assert.equal(needsCodegraphExploration({ ...blocked, output: "BLOQUEIO: codegraph_codegraph_explore indisponível." }), true);
  assert.equal(needsCodegraphExploration({ ...blocked, stopReason: "cancelled" }), false);
  assert.equal(needsCodegraphExploration({ ...blocked, output: "CodeGraph conectado.\nBLOQUEIO: chave SSH indisponível." }), false);
  assert.equal(needsCodegraphExploration({ ...blocked, output: "=== PARECER ===\nVEREDITO: APPROVED" }, { requireVerdict: true }), true);
});

test("correção recusada não aciona outro agente e devolve a decisão ao usuário", async () => {
  let offers = 0;
  const result = await settleStage({
    run: () => ({ error: "CHANGES_REQUESTED", changesRequested: true }),
    recover: (_, stage) => { offers++; assert.equal(stage.changesRequested, true); return null; },
    wait: () => false,
    onBlocked: () => {},
  });
  assert.equal(offers, 1);
  assert.deepEqual(result, { blocked: "CHANGES_REQUESTED" });
});

test("correção na entrega devolve o fluxo ao review sem repetir o shipper", async () => {
  let runs = 0;
  const result = await settleStage({
    run: () => { runs++; return { error: "CI falhou" }; },
    recover: () => ({ rewind: true }),
    wait: () => assert.fail("o fluxo deve voltar ao reviewer"),
    onBlocked: () => {},
  });
  assert.equal(runs, 1);
  assert.deepEqual(result, { rewind: true });
});

test("a entrega commita só os arquivos do processo e ignora os demais pendentes", { skip: process.platform === "win32", timeout: 15000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "sdd-scope-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "project");
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  await mkdir(cwd);
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  git("init", "-b", "develop");
  git("init", "--bare", path.join(dir, "origin.git"));
  git("config", "user.email", "tester@example.com");
  git("config", "user.name", "Tester");
  git("remote", "add", "origin", path.join(dir, "origin.git"));
  for (const name of ["app.txt", "removido.txt", "outro.txt"]) await writeFile(path.join(cwd, name), "original\n");
  git("add", ".");
  git("commit", "-m", "initial");
  git("push", "-u", "origin", "develop");
  const baseline = git("rev-parse", "HEAD");
  await writeFile(path.join(bin, "gh"), `#!/bin/sh
case "$1 $2" in
  "auth status") exit 0 ;;
  "pr view")
    printf '{"number":1,"url":"https://github.com/example/project/pull/1","baseRefName":"develop","state":"OPEN","headRefOid":"%s"}\n' "$(git rev-parse HEAD)" ;;
  "pr checks") echo '[{"name":"tests","bucket":"pass"}]' ;;
  "issue view") echo '{"number":1,"title":"Entregar","state":"CLOSED"}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });

  // pendências alheias: modificada, já staged e não rastreada
  await writeFile(path.join(cwd, "outro.txt"), "alheio\n");
  await writeFile(path.join(cwd, "staged.txt"), "alheio\n");
  git("add", "staged.txt");
  await writeFile(path.join(cwd, "rascunho.txt"), "alheio\n");
  // alterações do processo: modificação, arquivo novo com colchetes e remoção staged
  await writeFile(path.join(cwd, "app.txt"), "implementação\n");
  await writeFile(path.join(cwd, "[id].txt"), "novo\n");
  git("rm", "-q", "removido.txt");

  const result = spawnSync("python3", [hook, "--run", "--repo", cwd, "--issue", "1",
    "--delivery-from", baseline, "--context-file", "-", "--fail-on-ci"], {
    cwd, encoding: "utf8", timeout: 10000,
    input: JSON.stringify({ files: ["app.txt", "[id].txt", "removido.txt", "inexistente.txt"] }),
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, SDD_GITHUB_PROJECT: "", PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /SDD_DELIVERY_VERIFIED/);
  assert.deepEqual(git("diff", "--name-status", baseline, "HEAD").split("\n").sort(),
    ["A\t[id].txt", "D\tremovido.txt", "M\tapp.txt"]);
  assert.deepEqual(git("status", "--porcelain", "--", ".", ":(exclude).planning").split("\n").sort(),
    [" M outro.txt", "?? rascunho.txt", "A  staged.txt"]);
});
