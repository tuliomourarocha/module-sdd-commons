import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters, promisify } from "node:util";

const exec = promisify(execFile);
const maxFile = 128 * 1024;
const maxPatch = 11_000;
const decoder = new TextDecoder("utf-8", { fatal: true });
const unavailable = (signature) => ({ signature });

export function logText(text) {
  return stripVTControlCharacters(String(text)).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function clip(text, limit) {
  if (text.length <= limit) return text;
  const boundary = text.lastIndexOf("\n", limit);
  return text.slice(0, boundary > limit / 2 ? boundary : limit) + "\n… (prévia truncada)";
}

function patchFor(file, before, after) {
  const header = `--- ${before === null ? "/dev/null" : `a/${file}`}\n+++ ${after === null ? "/dev/null" : `b/${file}`}`;
  if ([before, after].some((value) => typeof value === "string" && value.length > maxFile)) {
    return "Prévia indisponível para arquivo acima de 128 KiB.";
  }
  if ([before, after].some((value) => value?.signature || value?.includes("\0"))) {
    return "Prévia indisponível para arquivo binário, grande ou ilegível.";
  }
  const scratch = mkdtempSync(path.join(os.tmpdir(), "sdd-acp-diff-"));
  try {
    writeFileSync(path.join(scratch, "before"), before ?? "");
    writeFileSync(path.join(scratch, "after"), after ?? "");
    const result = spawnSync("diff", ["-u", "-L", "before", "-L", "after", "before", "after"], {
      cwd: scratch, encoding: "utf8", timeout: 3000, maxBuffer: 512 * 1024,
    });
    if (result.status === 0) return header;
    if (result.status !== 1) return "Prévia indisponível ao gerar o diff.";
    const hunks = result.stdout.split("\n").slice(2).join("\n").replace(/\n$/, "");
    return clip(logText(`${header}\n${hunks}`), maxPatch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function git(cwd, args, maxBuffer = 4 * 1024 * 1024) {
  try {
    const { stdout } = await exec("git", ["--no-optional-locks", ...args], {
      cwd, encoding: "buffer", timeout: 5000, maxBuffer,
    });
    return stdout;
  } catch {
    return null;
  }
}

function asText(buffer) {
  try { return decoder.decode(buffer); }
  catch { return unavailable(createHash("sha256").update(buffer).digest("hex")); }
}

async function workingText(root, file) {
  const target = path.join(root, file);
  try {
    const parent = await fs.realpath(path.dirname(target));
    if (parent !== root && !parent.startsWith(root + path.sep)) {
      return unavailable("fora do worktree");
    }
    const stat = await fs.lstat(target, { bigint: true });
    if (stat.isSymbolicLink()) return await fs.readlink(target);
    if (!stat.isFile() || stat.size > maxFile) {
      return unavailable(`${stat.mtimeNs}:${stat.size}`);
    }
    return asText(await fs.readFile(target));
  } catch (error) {
    return error.code === "ENOENT" || error.code === "ENOTDIR" ? null : unavailable("ilegível");
  }
}

async function readInBatches(files, size, read, visit) {
  const paths = [...files];
  for (let offset = 0; offset < paths.length; offset += size) {
    const batch = paths.slice(offset, offset + size);
    const values = await Promise.all(batch.map(read));
    batch.forEach((file, index) => visit(file, values[index]));
  }
}

async function worktree(root) {
  const [status, head] = await Promise.all([
    git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]),
    git(root, ["rev-parse", "--verify", "HEAD"]),
  ]);
  if (!status) return null;
  const files = new Map();
  const paths = status.toString().split("\0").filter(Boolean).map((entry) => entry.slice(3));
  await readInBatches(paths, 32, (file) => workingText(root, file), (file, value) => files.set(file, value));
  return { head: head?.toString().trim(), files };
}

async function committedText(root, head, file) {
  if (!head) return null;
  const blob = `${head}:${file}`;
  const size = await git(root, ["cat-file", "-s", blob]);
  if (!size) return null;
  if (Number(size.toString()) > maxFile) return unavailable(blob);
  const data = await git(root, ["cat-file", "blob", blob], maxFile);
  return data ? asText(data) : unavailable(blob);
}

export async function observeDiffs(cwd, emit, onChange) {
  const resolvedCwd = await fs.realpath(cwd).catch(() => cwd);
  const gitRoot = await git(cwd, ["rev-parse", "--show-toplevel"]);
  const root = gitRoot ? await fs.realpath(gitRoot.toString().replace(/\n$/, "")).catch(() => null) : null;
  let previous = root ? await worktree(root) : null;
  const reported = new Map();

  function report(file, before, after, source, toolCallId) {
    if (before === after || typeof before === "undefined" || typeof after === "undefined") return;
    if (before?.signature && before.signature === after?.signature) return;
    let absolute = path.resolve(cwd, file);
    if (absolute.startsWith(cwd + path.sep)) absolute = path.join(resolvedCwd, path.relative(cwd, absolute));
    const last = reported.get(absolute);
    if (last?.before === before && last.after === after && !last.sources.has(source)) {
      last.sources.add(source);
      return;
    }
    reported.set(absolute, { before, after, sources: new Set([source]) });
    const name = logText(path.relative(resolvedCwd, absolute));
    const action = before === null ? "Criado" : after === null ? "Removido" : "Alterado";
    let patch;
    try { patch = patchFor(name, before, after); } catch { patch = "Prévia indisponível ao gerar o diff."; }
    emit({ type: "file_diff", path: name, action, patch, source, toolCallId });
  }

  let pending = Promise.resolve();
  const scan = () => {
    if (!root) return pending;
    pending = pending.then(async () => {
      const current = await worktree(root);
      if (!current) return;
      if (previous) {
        const files = new Set([...previous.files.keys(), ...current.files.keys()]);
        if (current.head && previous.head !== current.head) {
          const changed = previous.head
            ? await git(root, ["diff", "--name-only", "--no-renames", "-z", previous.head, current.head, "--"])
            : await git(root, ["ls-tree", "-r", "--name-only", "-z", current.head]);
          for (const file of changed?.toString().split("\0").filter(Boolean) ?? []) files.add(file);
        }
        // Um lote menor limita os subprocessos de Git necessários ao consultar o HEAD anterior.
        await readInBatches(files, 8, (file) => Promise.all([
          previous.files.has(file) ? previous.files.get(file) : committedText(root, previous.head, file),
          current.files.has(file) ? current.files.get(file) : workingText(root, file),
        ]), (file, [before, after]) => {
          // Só o worktree prova a mudança; diffs anunciados por tools podem ter sido recusados.
          if (before !== after && !(before?.signature && before.signature === after?.signature)) onChange?.(file);
          report(path.join(root, file), before, after, "worktree");
        });
      }
      previous = current;
    });
    return pending;
  };
  let scanning = false;
  const timer = root ? setInterval(() => {
    if (scanning) return;
    scanning = true;
    void scan().finally(() => { scanning = false; });
  }, 2000) : null;
  timer?.unref();
  return {
    scan,
    report,
    async write(file, action) {
      const relative = path.relative(cwd, file);
      const before = root ? undefined : await workingText(resolvedCwd, relative);
      await action();
      if (!root) report(file, before, await workingText(resolvedCwd, relative), "filesystem");
    },
    async stop() {
      clearInterval(timer);
      await scan();
    },
  };
}
