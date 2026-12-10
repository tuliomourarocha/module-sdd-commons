/**
 * tmr_futebol.mjs — identidade tricolor da squad no console ACP.
 *
 * Os ids internos (planner/builder/reviewer/shipper) continuam os mesmos nos
 * prompts, checkpoints e STATE/HANDOFF; aqui ficam só os nomes de exibição
 * (posições do futebol) e a narração dos eventos da partida.
 */

export const SQUAD = {
  planner: { name: "Técnico", number: "T", position: "Comissão técnica", job: "monta o esquema tático: PRD + PLAN em memória" },
  builder: { name: "Camisa 10", number: "10", position: "Meia-armador", job: "arma as jogadas: código, testes e verificação local" },
  reviewer: { name: "VAR", number: "VAR", position: "Arbitragem de vídeo", job: "revisa o lance: APPROVED ou CHANGES_REQUESTED" },
  shipper: { name: "Camisa 9", number: "9", position: "Centroavante", job: "empurra pro fundo da rede: push, PR, checks e issue encerrada" },
};

export const player = (role) => SQUAD[role]?.name ?? role;

const pick = (list) => list[Math.floor(Math.random() * list.length)];

const LINES = {
  call: (r) => `${SQUAD[r].name} (${SQUAD[r].position}) aquecendo à beira do campo`,
  kickoff: (r) => pick([
    `Apita o árbitro! ${player(r)} entra em campo`,
    `Bola rolando — ${player(r)} assume o jogo`,
    `${player(r)} pede a bola e parte pra cima`,
  ]),
  goal: (r) => r === "shipper"
    ? "GOOOOL DO TRICOLOR! Camisa 9 empurra pro fundo da rede — entrega publicada"
    : pick([
      `GOL! ${player(r)} cumpre a missão e a torcida canta nas Laranjeiras`,
      `Golaço! ${player(r)} balança a rede`,
      `É do Flu! ${player(r)} deixa a sua marca no placar`,
    ]),
  card: (r) => `Cartão amarelo — lance parado com ${player(r)}; aguardando decisão da comissão`,
  var: () => "Checagem do VAR: lance anulado, Camisa 10 volta pra corrigir a jogada",
  whistle: () => "Fim de jogo! Vitória tricolor — squad campeã da rodada",
  red: (r) => `Cartão vermelho — ${player(r) ?? "jogador"} expulso; partida interrompida`,
};

/** Linha de narração. `event` vai junto no log para a UI disparar a animação. */
export function narrate(log, event, role) {
  const text = LINES[event]?.(role);
  if (text) log("lance", text, false, event);
}
