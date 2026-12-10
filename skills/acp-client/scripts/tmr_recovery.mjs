const lastVerdict = (output) => [...output.matchAll(/\b(APPROVED|CHANGES_REQUESTED)\b/g)].at(-1)?.[1];
const finishedTurn = (result) => ["end_turn", "max_tokens"].includes(result.stopReason);
const declaredBlocker = (output) => /^[ \t]*(?:[-*][ \t]+)?\**BLOQUEIO\**[ \t]*:\**[ \t]*(.+)$/im.exec(output)?.[1];

/** O parecer pediu mudanças: único caso em que um bloqueio do review volta ao builder. */
export function changesRequested(result) {
  return !result.error && finishedTurn(result) && lastVerdict(result.output) === "CHANGES_REQUESTED";
}

export function phaseProblem(result, { requireVerdict = false } = {}) {
  if (result.error) return result.error;
  if (!finishedTurn(result)) return `Turno ACP terminou com ${result.stopReason}.`;
  const output = result.output.trim();
  if (!output) return "O agente encerrou o turno sem entregar a saída da fase.";
  // O veredito vale mais que uma linha "Bloqueio:" usada para descrever um achado.
  if (requireVerdict && lastVerdict(output) === "CHANGES_REQUESTED") return output;
  const blocker = declaredBlocker(output);
  if (blocker) return blocker;
  if (requireVerdict && lastVerdict(output) !== "APPROVED") return `Parecer sem veredito conclusivo.\n${output}`;
  return null;
}

export function needsCodegraphExploration(result, { requireVerdict = false } = {}) {
  if (result.error || !finishedTurn(result)) return false;
  const blocker = declaredBlocker(result.output);
  return /\bcodegraph(?:_\w+)?\b/i.test(blocker ?? "") ||
    !phaseProblem(result, { requireVerdict }) || (requireVerdict && changesRequested(result));
}

/** Quem corrige o bloqueio de uma fase. `null` = não há handoff: o humano resolve e a mesma fase repete. */
export function fixerFor(role, result) {
  if (result?.codegraphBlocked || result?.waitingForCi) return null;
  if (role === "shipper" || (role === "reviewer" && result?.changesRequested)) return "builder";
  return null;
}

export async function settleStage({ run, recover, wait, onBlocked, resumeContext = "" }) {
  let previous = resumeContext;
  let attempts = 0;
  while (true) {
    let result;
    try { result = await run(previous); } catch (error) { result = { error: error?.message || String(error) }; }
    if (!result?.error) return result;
    previous = result.error;
    onBlocked(previous, result);
    let ready = false;
    while (attempts < 2) {
      attempts++;
      let repair;
      try { repair = await recover(previous, result); } catch (error) { repair = { notes: error?.message || String(error) }; }
      if (repair?.rewind) return { rewind: true };
      // Sem handoff (ou recusado pelo usuário): não há o que tentar de novo sozinho.
      if (!repair) break;
      if (repair?.notes) previous += `\n\n${repair.notes}`;
      ready = !!repair?.ready;
      if (ready) break;
      onBlocked(previous, result);
      break;
    }
    if (ready) continue;
    const decision = await wait(previous, result);
    if (!decision) return { blocked: previous };
    if (decision.rewind) return { rewind: true };
    if (decision.notes) previous += `\n\n${decision.notes}`;
    attempts = 0;
  }
}
