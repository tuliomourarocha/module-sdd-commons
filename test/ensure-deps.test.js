import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptUrl = new URL("../skills/acp-client/scripts/ensure_deps.mjs", import.meta.url);
const script = fileURLToPath(scriptUrl);

test("não reinstala executável presente que falha ao iniciar", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sdd-deps-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "opencode"), "#!/bin/sh\necho check >> calls\necho 'Permission denied: log' >&2\nexit 1\n", { mode: 0o700 });
  const result = spawnSync(process.execPath, [script, "--only", "opencode", "--json"], {
    cwd: dir, env: { ...process.env, PATH: dir }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.status, 4);
  assert.match(result.stderr, /existe no PATH, mas não iniciou: Permission denied: log/);
  assert.doesNotMatch(result.stderr, /instalando/);
  assert.equal(JSON.parse(result.stdout)[0].action, "falhou");
  assert.equal(await readFile(path.join(dir, "calls"), "utf8"), "check\n");
});

test("o doctor consulta dependências em paralelo e mantém a ordem do relatório", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sdd-deps-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [bin, peer] of [["lavish-axi", "codegraph"], ["codegraph", "lavish-axi"]]) {
    await writeFile(path.join(dir, bin), `#!/bin/sh
: > ${bin}.started
attempts=0
while [ ! -f ${peer}.started ]; do
  [ "$attempts" -lt 200 ] || exit 1
  /bin/sleep 0.01
  attempts=$((attempts + 1))
done
echo 1.0.0
`, { mode: 0o700 });
  }
  await writeFile(path.join(dir, "opencode"), "#!/bin/sh\necho 1.0.0\n", { mode: 0o700 });
  const result = spawnSync(process.execPath, [script, "--doctor", "--json"], {
    cwd: dir, env: { ...process.env, PATH: dir }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).slice(0, 2), [
    { id: "lavish-axi", version: "1.0.0", action: "ok", required: false },
    { id: "codegraph", version: "1.0.0", action: "ok", required: false },
  ]);
});

test("valida um executável disponibilizado por uma instalação anterior", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sdd-deps-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "npm"), `#!/bin/sh
if [ "$1" = '--version' ]; then
  echo 1.0.0
  exit 0
fi
[ "$3" = 'lavish-axi' ] || exit 1
printf '#!/bin/sh\\necho 2.0.0\\n' > lavish-axi
printf '#!/bin/sh\\necho 3.0.0\\n' > codegraph
/bin/chmod +x lavish-axi codegraph
`, { mode: 0o700 });
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { ensureDeps } from ${JSON.stringify(scriptUrl.href)};
    console.log(JSON.stringify(await ensureDeps({
      exclude: ["opencode", "rtk", "codex-acp", "claude-agent-acp"], inherit: false,
    })));
  `], { cwd: dir, env: { ...process.env, PATH: dir }, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map(({ version, action }) => [version, action]), [
    ["2.0.0", "instalado"], ["3.0.0", "ok"],
  ]);
});
