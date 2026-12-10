const $ = (id) => document.getElementById(id);
function element(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children.filter((child) => child != null));
  return node;
}

const names = {
  running: "Em campo", completed: "Gol!", queued: "No banco", waiting: "Aquecendo", failed: "Expulso",
  cancelled: "Suspensa", cancelling: "Suspendendo", pending: "No banco", in_progress: "Em campo", blocked: "Cartão amarelo",
};
// Ids internos seguem planner/builder/reviewer/shipper; a tela mostra a posição em campo.
const SQUAD = {
  planner: { name: "Técnico", number: "T", position: "Comissão técnica", kind: "coach", spot: [12, 50] },
  builder: { name: "Camisa 10", number: "10", position: "Meia-armador", kind: "", spot: [48, 38] },
  reviewer: { name: "VAR", number: "VAR", position: "Arbitragem de vídeo", kind: "var", spot: [50, 84] },
  shipper: { name: "Camisa 9", number: "9", position: "Centroavante", kind: "", spot: [80, 52] },
};
const PERIODS = { planner: "PRELEÇÃO", builder: "1º TEMPO", reviewer: "REVISÃO DO VAR", shipper: "ACRÉSCIMOS" };
const LEVELS = { info: "JOGO", tool: "TÁTICA", warn: "FALTA", file: "PASSE", lance: "⚽ LANCE" };
const player = (role) => SQUAD[role]?.name ?? role ?? "Comissão";
const shirt = (role) => {
  const meta = SQUAD[role];
  return element("span", { class: `shirt ${meta?.kind ?? "acp"}`, "aria-hidden": "true" }, meta?.number ?? "⚽");
};
const number = new Intl.NumberFormat("pt-BR");
const usd = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 3, maximumFractionDigits: 6 });
const clock = new Intl.DateTimeFormat("pt-BR", { timeStyle: "medium" });
const fragment = location.hash.slice(1);
if (/^[a-f0-9]{64}$/.test(fragment)) {
  sessionStorage.setItem("tmr-token", fragment);
  history.replaceState(null, "", location.pathname);
}
const token = sessionStorage.getItem("tmr-token") ?? "";
let runs = [];
let canResume = false;
let revision = -1;
let selectedId;
let view = "overview";
let filter = "all";
let live = true;
let frozenLogs = [];
const expandedLogs = new Set();
let online = false;
let stepId;
let renderedLogId = -1;
let celebratedId = -1;
let loaded = false;
let sending = false;
const prompt = $("prompt");
const form = $("prompt-form");
const selected = () => runs.find(({ id }) => id === selectedId) ?? runs[0];
const active = () => runs.find(({ status }) => ["running", "cancelling"].includes(status));
const pill = (status, title = names[status] ?? status) => element("span", { class: `pill ${status}` }, title);
const empty = (text) => element("li", { class: "empty" }, text);

async function api(route, data) {
  const headers = { "X-TMR-Token": token };
  const options = { headers };
  if (data) {
    headers["Content-Type"] = "application/json";
    Object.assign(options, { method: "POST", body: JSON.stringify(data) });
  }
  const response = await fetch(route, options);
  const content = await response.json();
  if (!response.ok) throw new Error(content.error);
  return content;
}

function notice(text) {
  $("notice").hidden = !text;
  $("notice").textContent = text ?? "";
}

function issueNumber(run) {
  if (!run.issue) return run.id.slice(0, 8);
  return typeof run.issue.number === "number" ? `#${run.issue.number}` : run.issue.number;
}

function duration(run) {
  if (!run.startedAt) return run.duration;
  const seconds = Math.floor(((run.endedAt ?? Date.now()) - run.startedAt) / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value) => String(value).padStart(2, "0")).join(":");
}

function renderRuns(run) {
  const rows = runs;
  $("process-count").textContent = rows.length;
  $("run-rows").replaceChildren(...rows.map((item) => {
    const role = item.stages?.find(({ status }) => ["running", "waiting"].includes(status))?.role ?? item.blocker?.role;
    const agent = role ? `${player(role)} · ${SQUAD[role]?.position ?? ""}` : item.agent ?? item.harness ?? "Vestiário";
    const title = element("button", { class: "row-title", type: "button", "aria-pressed": item.id === run?.id }, item.issue?.title ?? "Preparando o vestiário");
    return element("tr", { "data-run": item.id, class: item.id === run?.id ? "current" : "" },
      element("td", {}, element("span", { class: "row-label" }, issueNumber(item)), title),
      element("td", {}, element("span", { class: "agent-name" }, shirt(role), agent)),
      element("td", {}, pill(item.status)),
      element("td", { class: "mono muted" }, element("span", { "data-time": item.id }, duration(item))),
      element("td", { class: "row-arrow", "aria-hidden": "true" }, "›"));
  }));
  $("cancel").disabled = !run || run.id !== active()?.id || run.status !== "running" || !online;
  $("stop-phase").disabled = !run || run.id !== active()?.id || !run.steering || !online;
}

function logBody(log) {
  const [summary, ...lines] = log.text.split("\n");
  if (!lines.length || !["file", "tool", "warn"].includes(log.level)) return log.text;
  const body = element("pre", { class: "log-detail" });
  if (log.level === "file") {
    body.append(...lines.map((line) => {
      const kind = /^(@@ |--- |\+\+\+ )/.test(line) ? "diff-header" :
        line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-remove" : "";
      return element("span", { class: kind }, line + "\n");
    }));
  } else {
    body.textContent = lines.join("\n");
  }
  const details = element("details", {}, element("summary", {}, summary), body);
  details.open = expandedLogs.has(log.id);
  details.addEventListener("toggle", () => {
    if (details.open) expandedLogs.add(log.id);
    else expandedLogs.delete(log.id);
  });
  return details;
}

function renderLogs(run) {
  const rows = $("log-rows");
  const atEnd = rows.scrollHeight - rows.scrollTop - rows.clientHeight < 48;
  const source = live ? run?.logs ?? [] : frozenLogs;
  const items = source.filter(({ level }) => filter === "all" || filter === level);
  rows.replaceChildren(...(items.length ? items.map((log) => element("li", {
    class: [log.level, log.event && `ev-${log.event}`, log.id > renderedLogId && renderedLogId >= 0 && "fresh"].filter(Boolean).join(" "),
  },
    element("time", {}, clock.format(log.time)),
    element("span", { class: `log-level ${log.level}` }, LEVELS[log.level] ?? log.level.toUpperCase()),
    element("span", { class: "log-role", title: SQUAD[log.role]?.position ?? "" }, shirt(log.role), player(log.role)),
    element("div", { class: "log-text" }, logBody(log)))) : [empty("Nenhum lance para narrar ainda.")]));
  renderedLogId = Math.max(renderedLogId, ...source.map(({ id }) => id));
  if (live && atEnd && runs.length) rows.scrollTop = rows.scrollHeight;
  $("log-count").textContent = `${items.length} lances`;
  $("log-footer").textContent = run ? `◉ súmula ${run.id.slice(0, 8)} · estádio ${run.harness ?? "ACP"}` : "Aguardando o apito inicial";
  $("download").disabled = !source.length;
}

function sideItem(icon, title, detail, status, caption) {
  return element("li", {}, element("span", { class: "tile", "aria-hidden": "true" }, icon),
    element("div", {}, element("strong", {}, title), element("small", {}, detail ?? "")), pill(status, caption));
}

function renderSavings(run) {
  const { tokens, tools = [], unmeasured = [], partial, unavailable } = run.savings ?? {};
  const observed = unmeasured.filter((tool) => !tools.some((row) => row.tool === `${tool} via RTK`));
  const detail = tokens != null ? `Estimativa do RTK${partial ? " · total parcial" : ""}` :
    unavailable || run.status !== "running" ? "Sem dados de economia" : "Aguardando dados de economia";
  const ranking = tools.length ? element("ol", { class: "savings-ranking", "aria-label": "Ranking de economia por ferramenta" },
    ...tools.map(({ tool, tokens: count }) => element("li", {},
      element("div", {}, element("span", {}, tool), element("span", { class: "mono" }, `${number.format(count)} tokens`)),
      element("progress", { value: count, max: tokens, "aria-label": `Participação na economia total de ${tool}` })))) : null;
  return element("section", { class: "metric savings", "aria-label": "Economia de tokens" },
    element("p", {}, "🛡 Tokens defendidos (economia)"),
    element("b", {}, tokens == null ? "—" : number.format(tokens)),
    element("span", { class: "mono muted" }, detail), ranking,
    observed.length ? element("p", { class: "savings-unmeasured" }, `Uso sem estimativa · ${observed.join(", ")}`) : null);
}

function renderDetails(run = {}) {
  const issue = run.issue;
  const stages = run.stages ?? [];
  $("issue-status").replaceChildren(...(run.status ? [pill(run.status)] : []));
  if (issue) {
    const url = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(issue.url) ? issue.url : null;
    const progress = run.progress ?? (stages.length ? Math.round(100 * stages.filter(({ status }) => status === "completed").length / stages.length) : 0);
    $("issue").replaceChildren(
      url ? element("a", { href: url, target: "_blank", rel: "noopener", class: "row-label" }, `⟐  ${issueNumber(run)}`) : element("span", { class: "row-label" }, `⟐  ${issueNumber(run)}`),
      element("h4", {}, issue.title), element("p", { class: "issue-body", title: issue.body }, issue.body ?? ""),
      ...(run.delivery ? [element("p", { class: "mono" }, `⚽ Bola na rede · ${run.delivery.commit.slice(0, 12)} · origin/${run.delivery.branch}`)] : []),
      ...(run.blocker ? [element("p", { class: "muted", title: run.blocker.error }, `🟨 Lance parado com ${player(run.blocker.role)}: ${run.blocker.error.split("\n")[0]}`)] : []),
      ...(run.status === "running" && run.reviewUrl
        ? [element("a", { href: run.reviewUrl, target: "_blank", rel: "noopener" }, "Abrir revisão no Lavish")] : []),
      element("div", { class: "progress-label" }, "Avanço rumo ao gol", element("b", {}, `${progress}%`)),
      element("progress", { value: progress, max: 100, "aria-label": "Progresso da execução" }));
  } else {
    $("issue").replaceChildren(element("p", { class: "empty" }, "O objetivo da partida (issue) aparece após o sorteio de campo."));
  }

  const metric = (title, value, detail, accent = "") => element("div", { class: "metric" },
    element("p", {}, title), element("b", { class: accent }, value), element("span", { class: "mono muted" }, detail));
  const context = run.contextUsed == null ? "Entrada e saída" :
    `Contexto da fase · ${number.format(run.contextUsed)}${run.contextSize ? ` de ${number.format(run.contextSize)}` : ""}`;
  const costDetail = run.cost == null ? (run.status === "running" ? "Aguardando dados de custo" : "Sem dados de custo") :
    [run.costEstimated ? "Estimativa por tokens" : "Informado pelo harness", run.costPartial ? "total parcial" : null].filter(Boolean).join(" · ");
  const mcp = run.mcpStatus;
  const mcpLabels = {
    queued: "Aguardando sessão ACP",
    connecting: "Aguardando resposta do servidor",
    connected: "Conexão verificada",
    failed: "Falha de conexão",
    unconfirmed: "Sessão encerrada sem confirmação",
  };
  $("metrics").replaceChildren(
    metric("⚡ Tokens em campo", number.format(run.tokens ?? 0), context),
    metric("◎ Folha salarial", run.cost == null ? "—" : `US$ ${usd.format(run.cost)}`, costDetail, "accent"),
    renderSavings(run),
    metric("📡 Olheiro MCP", mcp?.name ?? "—", mcp
      ? [mcpLabels[mcp.status], mcp.role].filter(Boolean).join(" · ") : "Aguardando configuração"));
  $("agent-count").textContent = stages.length;
  const agentItems = stages.map((stage) => {
    const details = [
      stage.model,
      stage.tokens > 0 ? `${number.format(stage.tokens)} tokens` : null,
      stage.cost == null ? null : `US$ ${usd.format(stage.cost)}${stage.costEstimated ? " estimados" : ""}${stage.costPartial ? " · parcial" : ""}`,
    ].filter(Boolean).join(" · ");
    return element("li", {}, shirt(stage.role),
      element("div", {}, element("strong", {}, `${player(stage.role)} · ${SQUAD[stage.role]?.position ?? stage.role}`), element("small", {}, details || stage.role)),
      pill(stage.status));
  });
  $("agents").replaceChildren(...(agentItems.length ? agentItems : [empty("Nenhum jogador escalado nesta partida.")]));
  renderFormation(stages);
  const activity = [
    ...(run.skills ?? []).map((name) => sideItem("ϟ", name, "Skill · jogada ensaiada", "completed", "Executada")),
    ...(run.availableSkills ?? []).map(({ id, file }) => sideItem("ϟ", id, file, "observed", "No repertório")),
    ...(run.hooks ?? []).map((name) => sideItem("⚑", name, "Hook · arbitragem automática", "observed", "Apitou")),
  ];
  $("activity").replaceChildren(...(activity.length ? activity : [empty("Nenhuma jogada ensaiada nesta partida.")]));
}

function renderFormation(stages) {
  const box = $("formation");
  const marks = [element("span", { class: "line-mid" }), element("span", { class: "box l" }), element("span", { class: "box r" })];
  const roles = stages.length ? stages : Object.keys(SQUAD).map((role) => ({ role, status: "queued" }));
  for (const { role, status } of roles) {
    const meta = SQUAD[role];
    if (!meta) continue;
    const spot = element("span", { class: `spot ${status}` }, shirt(role), element("small", {}, meta.name));
    spot.style.left = `${meta.spot[0]}%`;
    spot.style.top = `${meta.spot[1]}%`;
    marks.push(spot);
  }
  const holder = roles.find(({ status }) => ["running", "waiting"].includes(status)) ?? [...roles].reverse().find(({ status }) => status === "completed");
  const ball = element("span", { class: "ball" }, element("span", {}, "⚽"));
  const [x, y] = SQUAD[holder?.role]?.spot ?? [50, 50];
  ball.style.left = `${x + 6}%`;
  ball.style.top = `${y + 10}%`;
  marks.push(ball);
  box.replaceChildren(...marks);
  pitch.holder = holder?.role;
  pitch.status = holder?.status;
}

function renderScoreboard(run = {}) {
  const stages = run.stages ?? [];
  const logs = run.logs ?? [];
  const home = stages.filter(({ status }) => status === "completed").length;
  const away = logs.filter(({ event }) => ["card", "var", "red"].includes(event)).length;
  for (const [id, value] of [["score-home", home], ["score-away", away]]) {
    const node = $(id);
    if (node.textContent !== String(value)) {
      node.textContent = value;
      node.classList.remove("bump");
      void node.offsetWidth;
      node.classList.add("bump");
    }
  }
  const current = stages.find(({ status }) => ["running", "waiting", "blocked"].includes(status));
  $("period").textContent = run.status === "completed" ? "FIM DE JOGO" : run.status === "failed" ? "PARTIDA INTERROMPIDA"
    : run.status === "cancelled" ? "PARTIDA SUSPENSA" : current ? PERIODS[current.role] ?? "EM JOGO" : run.status ? "VESTIÁRIO" : "PRÉ-JOGO";
  $("match-clock").textContent = run.startedAt ? duration(run) : "00:00:00";
  const lances = logs.filter(({ level }) => level === "lance").slice(-4).map(({ text }) => text);
  const text = lances.length ? lances : ["Aguardando o apito inicial…", "Vamos, Tricolor!"];
  const ticker = $("ticker");
  const key = text.join("|");
  if (ticker.dataset.key !== key) {
    ticker.dataset.key = key;
    ticker.replaceChildren(...text.flatMap((line, index) => [index ? element("em", {}, "⚽") : null, line]).filter(Boolean));
  }
}

const calm = () => $("motion").checked;
const EVENT_TOAST = {
  call: ["📋", "Aquecimento"], kickoff: ["📣", "Apito inicial", "whistle"], card: ["", "Cartão amarelo"],
  var: ["📺", "Checagem do VAR"], red: ["", "Cartão vermelho"],
};
function toast(event, text) {
  const [icon, title, extra] = EVENT_TOAST[event] ?? ["⚽", "Lance"];
  const node = element("div", { class: `toast ${event}` }, element("span", { class: `ico ${extra ?? ""}`, "aria-hidden": "true" }, icon),
    element("div", {}, element("b", {}, title), element("small", {}, text)));
  $("toasts").append(node);
  setTimeout(() => node.remove(), 5000);
}
function celebrate(event, text) {
  if (calm()) return toast(event, text);
  const layer = $("celebration");
  layer.className = `celebration ${event}`;
  $("celebration-title").textContent = { goal: "GOOOL!", whistle: "É CAMPEÃO!", var: "VAR" }[event] ?? "GOL!";
  $("celebration-text").textContent = text;
  layer.hidden = false;
  layer.style.animation = "none";
  void layer.offsetWidth;
  layer.style.animation = "";
  const colors = ["#8a1538", "#f7f5f2", "#00703c", "#d2496f", "#3ccf86"];
  const pieces = event === "var" ? 0 : event === "whistle" ? 140 : 80;
  for (let i = 0; i < pieces; i++) {
    const bit = element("i", { class: "confetti", "aria-hidden": "true" });
    bit.style.left = `${Math.random() * 100}vw`;
    bit.style.background = colors[i % colors.length];
    bit.style.animationDuration = `${2.2 + Math.random() * 2.2}s`;
    bit.style.animationDelay = `${Math.random() * .6}s`;
    bit.style.setProperty("--dx", `${(Math.random() - .5) * 40}vw`);
    bit.style.setProperty("--rot", `${(Math.random() - .5) * 1440}deg`);
    document.body.append(bit);
    setTimeout(() => bit.remove(), 5200);
  }
  clearTimeout(celebrate.timer);
  celebrate.timer = setTimeout(() => { layer.hidden = true; }, 3300);
}
function playEvents(run) {
  const logs = run?.logs ?? [];
  const last = logs.at(-1)?.id ?? -1;
  if (!loaded) return;
  if (celebratedId < 0) { celebratedId = Math.max(0, ...runs.flatMap((item) => (item.logs ?? []).map(({ id }) => id))); return; }
  for (const log of logs) {
    if (log.id <= celebratedId || !log.event) continue;
    if (["goal", "whistle"].includes(log.event)) celebrate(log.event, log.text);
    else if (log.event === "var") celebrate("var", log.text);
    else toast(log.event, log.text);
    if (log.event === "kickoff") pitch.kick = performance.now();
  }
  celebratedId = Math.max(celebratedId, last);
}

function render() {
  const run = selected();
  renderRuns(run);
  renderLogs(run);
  renderDetails(run);
  renderScoreboard(run);
  playEvents(active() ?? run);
  const running = active();
  const pending = running?.prompts?.[0];
  $("start").disabled = !online || running?.status === "cancelling";
  $("start").textContent = pending ? "📋 Decisão da comissão" : running ? "⚽ Ver partida em andamento" : canResume ? "↻ Voltar do intervalo" : "⚽ Apito inicial";
  $("steer").hidden = !online || !running?.steering || !!pending || running.id !== run?.id;
  if (pending?.id !== stepId) {
    if (prompt.open && prompt.dataset.kind === "workflow") prompt.close();
    stepId = pending?.id;
    if (pending) showPrompt(running, pending);
  }
}

function changeSelection(id) {
  if (id === selectedId) return;
  selectedId = id;
  frozenLogs = (selected()?.logs ?? []).map((item) => ({ ...item }));
  render();
}

function openDialog(title, body, actions, onSubmit, kind, variant = "") {
  if (prompt.open) prompt.close();
  prompt.dataset.kind = kind;
  prompt.dataset.variant = variant;
  const header = element("div", { class: "dialog-header" }, element("h2", { id: "prompt-title" }, title),
    element("button", { type: "button", class: "icon-btn", "aria-label": "Fechar" }, "×"));
  header.querySelector("button").onclick = () => prompt.close();
  const error = element("p", { role: "alert", class: "muted" });
  form.replaceChildren(header, element("div", { class: "dialog-body" }, ...body, error), element("div", { class: "dialog-actions" }, ...actions));
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (sending) return;
    sending = true;
    actions.forEach((button) => { button.disabled = true; });
    try {
      await onSubmit(event.submitter);
      if (prompt.open && form.contains(header)) prompt.close();
    } catch (failure) {
      error.textContent = failure.message;
    } finally {
      sending = false;
      actions.forEach((button) => { button.disabled = false; });
    }
  };
  prompt.setAttribute("aria-labelledby", "prompt-title");
  if ($("preferences").open) $("preferences").close();
  prompt.showModal();
}

const tokenPrice = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const contextSize = new Intl.NumberFormat("pt-BR", { notation: "compact", maximumFractionDigits: 1 });
const price = (value) => Number.isFinite(value) ? tokenPrice.format(value) : "—";

function modelIdentity({ id, label, context }) {
  return element("span", { class: "model-identity" },
    element("strong", { class: "model-name" }, label),
    id !== label ? element("span", { class: "model-id" }, id) : null,
    context ? element("span", { class: "model-context" }, `Contexto ${contextSize.format(context)}`) : null);
}

function modelPicker(step, proceed) {
  proceed.textContent = "Selecionar modelo";
  const search = element("input", { type: "search", placeholder: "Nome, versão ou provedor", "aria-label": "Buscar modelos", autofocus: "" });
  const status = element("span", { class: "model-count", role: "status" });
  const list = element("div", { class: "model-list", role: "group", "aria-label": "Modelos disponíveis" });
  const scores = step.options.map(({ input, output }) => Number.isFinite(input) && Number.isFinite(output) ? input + output : null);
  const ceiling = Math.log1p(Math.max(0, ...scores));
  const meters = ["Baixo", "Moderado", "Médio", "Alto", "Muito alto"];
  const rows = step.options.map((model, index) => {
    const radio = element("input", { class: "sr-only", type: "radio", name: "model", value: index });
    radio.checked = index === step.defaultIndex;
    const score = scores[index];
    const level = score > 0 ? Math.ceil(5 * Math.log1p(score) / ceiling) : 0;
    const cost = score == null ? "Tarifa incompleta" : score === 0 ? "Tarifa zero" : meters[level - 1];
    const meter = element("span", { class: "model-meter", role: "img", "aria-label": `Custo relativo: ${cost}`, title: cost },
      ...meters.map((_, segment) => element("i", { class: segment < level ? "filled" : "" })));
    const row = element("label", { class: "model-row" },
      radio, element("span", { class: "picker-indicator", "aria-hidden": "true" }), modelIdentity(model),
      model.recommended ? element("span", { class: "model-recommended", title: "Recomendado para este agente" }, "★", element("span", { class: "sr-only" }, " Recomendado")) : null,
      element("span", { class: "model-prices" },
        element("span", {}, element("span", { class: "sr-only" }, "Entrada "), price(model.input)),
        element("span", {}, element("span", { class: "sr-only" }, "Saída "), price(model.output)),
        meter));
    list.append(row);
    return { row, radio, text: `${model.label} ${model.id}`.toLowerCase() };
  });
  const emptyList = element("p", { class: "empty model-empty" }, "Nenhum modelo encontrado.");
  list.append(emptyList);
  const update = () => {
    const terms = search.value.toLowerCase().trim().split(/\s+/);
    const visible = rows.filter(({ row, radio, text }) => {
      row.hidden = radio.disabled = !terms.every((term) => text.includes(term));
      return !row.hidden;
    });
    if (visible.length && !visible.some(({ radio }) => radio.checked)) visible[0].radio.checked = true;
    proceed.disabled = visible.length === 0;
    emptyList.hidden = visible.length !== 0;
    status.textContent = `${visible.length} de ${rows.length} modelos`;
    list.scrollTop = 0;
  };
  search.addEventListener("input", update);
  search.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    rows.find(({ radio }) => radio.checked && !radio.disabled)?.radio.focus();
  });
  list.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      form.requestSubmit(proceed);
    }
  });
  update();
  const caption = element("div", { class: "model-columns" }, element("span", {}, "USD por 1 mi de tokens"),
    element("span", {}, "Entrada"), element("span", {}, "Saída"), element("span", {}, "Custo"));
  const hint = element("p", { class: "model-hint muted" }, "O termômetro compara a soma das tarifas de entrada e saída entre os modelos do catálogo.");
  return {
    body: [element("div", { class: "model-search" }, search, status), caption, list, hint],
    read: () => Number(rows.find(({ radio }) => radio.checked && !radio.disabled)?.radio.value),
  };
}

function effortPicker(step, proceed) {
  proceed.textContent = "Usar modelo";
  const defaultValue = step.options.find(({ value }) => value === step.defaultValue)?.value ?? step.options[0].value;
  const description = element("p", { class: "effort-description muted", role: "status" });
  const choices = step.options.map(({ value, name }) => {
    const radio = element("input", { class: "sr-only", type: "radio", name: "effort", value });
    radio.checked = value === defaultValue;
    return radio;
  });
  const group = element("div", { class: "effort-options", role: "group", "aria-label": "Níveis de raciocínio" },
    ...step.options.map(({ name }, index) => element("label", { class: "effort-option" }, choices[index],
      element("span", { class: "picker-indicator", "aria-hidden": "true" }), name)));
  const selected = () => choices.findIndex(({ checked }) => checked);
  const update = () => {
    const detail = step.options[selected()].description;
    description.textContent = detail ?? "";
    description.hidden = !detail;
  };
  group.addEventListener("change", update);
  group.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      form.requestSubmit(proceed);
    }
  });
  choices[selected()].setAttribute("autofocus", "");
  update();
  return {
    body: [element("div", { class: "effort-model" }, modelIdentity(step.model)), group, description],
    read: (button) => button?.value === "back" ? null : choices[selected()].value,
  };
}

function showPrompt(run, step) {
  const body = step.hint ? [element("p", { class: "muted" }, step.hint)] : [];
  const called = Object.keys(SQUAD).find((role) => step.title?.startsWith(`Escalar ${SQUAD[role].name} ·`));
  if (called) {
    body.unshift(element("div", { class: "dialog-lineup" }, shirt(called),
      element("div", {}, element("strong", {}, SQUAD[called].name), element("span", { class: "muted" }, SQUAD[called].position))));
  }
  const proceed = element("button", { class: "primary", value: "yes" }, called ? "⚽ Pra cima!" : step.kind === "confirm" ? "Confirmar" : "Continuar");
  const actions = [proceed];
  let read = () => true;
  if (step.kind === "confirm") {
    const no = element("button", { class: "secondary", value: "no" }, called ? "Segura no banco" : "Não");
    (step.defaultValue ? proceed : no).setAttribute("autofocus", "");
    actions.unshift(no);
    read = (button) => button?.value === "yes";
  }
  if (step.kind === "text") {
    const field = element("input", { "aria-label": step.title, maxlength: 12000, autofocus: "" });
    field.required = !!step.required;
    body.push(field);
    read = () => field.value.trim();
  }
  if (step.kind === "select") {
    const options = element("select", { "aria-label": step.title, autofocus: "" }, ...step.options.map((label, index) => element("option", { value: index }, label)));
    options.selectedIndex = step.defaultIndex;
    body.push(options);
    read = () => options.selectedIndex;
  }
  if (step.kind === "model" || step.kind === "effort") {
    const picker = step.kind === "model" ? modelPicker(step, proceed) : effortPicker(step, proceed);
    if (step.kind === "effort") actions.push(element("button", { class: "secondary", value: "back" }, "Trocar modelo"));
    body.push(...picker.body);
    read = picker.read;
  }
  if (step.kind === "review") {
    body.push(element("pre", { tabindex: "0" }, step.output || "Nenhum texto retornado pelo agente."));
    const local = step.suggestions?.local ?? [];
    if (local.length) body.push(element("p", { class: "muted" }, `Skills locais · ${local.map(({ name }) => name).join(", ")}`));
    const remote = step.suggestions?.remote ?? [];
    const checks = remote.map(() => element("input", { type: "checkbox" }));
    for (const index of step.suggestions?.approved ?? []) checks[index].checked = true;
    if (step.suggestions?.warning) body.push(element("p", { class: "muted" }, `Consulta ao skills.sh com falhas. ${step.suggestions.warning}`));
    if (remote.length) {
      body.push(element("p", {}, "Selecione skills para auditar e instalar."));
      remote.forEach((skill, index) => body.push(element("label", { class: "setting" }, checks[index], ` ${skill.name} · ${skill.source}`)));
    }
    const feedback = element("textarea", { "aria-label": "Feedback", placeholder: "Deixe observações ou continue sem feedback", maxlength: 12000 });
    body.push(feedback);
    read = () => ({ text: feedback.value.trim(), skills: checks.flatMap((check, index) => check.checked ? [index] : []) });
  }
  openDialog(step.title, body, actions, (button) => api("/api/answer", { runId: run.id, id: step.id, value: read(button) }), "workflow", step.kind);
}

$("start").onclick = async () => {
  try {
    const running = active();
    if (running) {
      changeSelection(running.id);
      if (running.prompts[0]) showPrompt(running, running.prompts[0]);
      return;
    }
    $("start").disabled = true;
    selectedId = (await api("/api/runs", {})).id;
    await poll();
  } catch (error) {
    notice(error.message);
    render();
  }
};
$("cancel").onclick = () => {
  const run = selected();
  const stop = element("button", { class: "primary" }, "■ Encerrar partida");
  openDialog("Encerrar a partida?", [element("p", {}, "O árbitro encerra a sessão ACP. Alterações e operações já realizadas ficam no projeto.")],
    [stop], () => api("/api/cancel", { runId: run.id }), "cancel");
};
$("stop-phase").onclick = async () => {
  try {
    $("stop-phase").disabled = true;
    await api("/api/stop-phase", { runId: selected().id });
    await poll();
  } catch (error) { notice(error.message); render(); }
};
$("steer").onsubmit = async (event) => {
  event.preventDefault();
  const message = $("message");
  const button = event.submitter;
  if (button) button.disabled = true;
  try {
    await api("/api/steer", { runId: selected().id, value: message.value.trim() });
    message.value = "";
  } catch (error) {
    notice(error.message);
  } finally {
    if (button) button.disabled = false;
  }
};

$("run-rows").onclick = (event) => {
  const row = event.target.closest("[data-run]");
  if (row) changeSelection(row.dataset.run);
};
function navigate(next) {
  view = next;
  document.querySelectorAll("[data-view]").forEach((tab) => {
    tab.classList.toggle("selected", tab.dataset.view === view);
    if (tab.dataset.view === view) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  });
  $("view-title").textContent = { overview: "Campo", processes: "Partidas", logs: "Narração" }[view];
  $("subtitle").textContent = {
    overview: "Partidas, narração e estatísticas em um só lugar.",
    processes: "Acompanhe as partidas da squad tricolor.",
    logs: "Lance a lance da partida selecionada.",
  }[view];
  $("processes").hidden = view === "logs";
  $("logs").hidden = view === "processes";
}
document.querySelectorAll("[data-view]").forEach((tab) => { tab.onclick = () => navigate(tab.dataset.view); });
document.querySelector(".brand").onclick = (event) => { event.preventDefault(); navigate("overview"); window.scrollTo(0, 0); };
document.querySelector(".filters").onclick = (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  filter = button.dataset.filter;
  document.querySelectorAll("[data-filter]").forEach((item) => {
    item.classList.toggle("selected", item === button);
    item.setAttribute("aria-pressed", item === button);
  });
  renderLogs(selected());
};
$("live").onclick = () => {
  live = !live;
  if (!live) frozenLogs = (selected()?.logs ?? []).map((item) => ({ ...item }));
  $("live").setAttribute("aria-pressed", live);
  renderLogs(selected());
};
$("download").onclick = () => {
  const run = selected();
  if (!run) return;
  const text = (live ? run?.logs ?? [] : frozenLogs)
    .map((entry) => `[${clock.format(entry.time)}] [${LEVELS[entry.level] ?? entry.level}] [${player(entry.role)}] ${entry.text}`).join("\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  element("a", { href: url, download: `sumula-tmr-${run.id}.log` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

const canvas = $("wave");
const context = canvas.getContext("2d");
const motion = matchMedia("(prefers-reduced-motion: reduce)");
$("motion").checked = (localStorage.getItem("tmr-reduced-motion") ?? String(motion.matches)) === "true";
document.body.classList.toggle("calm", $("motion").checked);
$("motion").onchange = () => {
  localStorage.setItem("tmr-reduced-motion", $("motion").checked);
  document.body.classList.toggle("calm", $("motion").checked);
};
$("settings").onclick = () => $("preferences").showModal();

// Gramado noturno: linhas do campo, torcida tricolor ao fundo e a bola trocando passes
// entre os jogadores da squad. Quem está com a bola é a fase em execução.
const pitch = { holder: null, status: null, kick: 0, ball: null };
const TEAM = [[0.30, 0.36], [0.30, 0.66], [0.46, 0.22], [0.46, 0.80], [0.58, 0.50], [0.70, 0.30], [0.70, 0.72], [0.84, 0.50]];
const ROLE_AT = { planner: 4, builder: 5, reviewer: 6, shipper: 7 };
function draw(time) {
  const { clientWidth: width, clientHeight: height } = canvas;
  const dpr = devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  if (context && width && height) {
    const still = calm();
    const t = still ? 0 : time / 1000;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);
    // refletores
    for (const [fx, color] of [[.35, "247,245,242"], [.95, "247,245,242"]]) {
      const glow = context.createRadialGradient(width * fx, -20, 0, width * fx, -20, height * 1.3);
      glow.addColorStop(0, `rgba(${color},.16)`);
      glow.addColorStop(1, `rgba(${color},0)`);
      context.fillStyle = glow;
      context.fillRect(0, 0, width, height);
    }
    // linhas do campo
    const left = width * .28, right = width - 18, top = 16, bottom = height - 16;
    const midX = (left + right) / 2, midY = height / 2;
    context.strokeStyle = "rgba(247,245,242,.22)";
    context.lineWidth = 1.5;
    context.strokeRect(left, top, right - left, bottom - top);
    context.beginPath(); context.moveTo(midX, top); context.lineTo(midX, bottom); context.stroke();
    context.beginPath(); context.arc(midX, midY, Math.min(52, height * .2), 0, Math.PI * 2); context.stroke();
    const boxH = (bottom - top) * .55, boxW = (right - left) * .12;
    context.strokeRect(right - boxW, midY - boxH / 2, boxW, boxH);
    context.strokeRect(left, midY - boxH / 2, boxW, boxH);
    context.strokeRect(right - boxW * .45, midY - boxH * .25, boxW * .45, boxH * .5);
    // rede do gol
    context.strokeStyle = "rgba(247,245,242,.5)";
    context.strokeRect(right, midY - boxH * .14, 10, boxH * .28);
    // jogadores (camisas tricolores)
    const at = ([u, v], i) => [left + (right - left) * u + (still ? 0 : Math.sin(t * .9 + i) * 4), top + (bottom - top) * v + (still ? 0 : Math.cos(t * .7 + i * 2) * 3)];
    const holderIndex = ROLE_AT[pitch.holder] ?? 4;
    TEAM.forEach((spot, i) => {
      const [x, y] = at(spot, i);
      const active = i === holderIndex && pitch.status === "running";
      if (active) {
        const ring = 13 + (still ? 0 : (Math.sin(t * 5) + 1) * 4);
        context.strokeStyle = "rgba(60,207,134,.7)";
        context.beginPath(); context.arc(x, y, ring, 0, Math.PI * 2); context.stroke();
      }
      const stripes = ["#8a1538", "#f7f5f2", "#00703c"];
      for (let k = 0; k < 3; k++) {
        context.fillStyle = stripes[k];
        context.beginPath();
        context.arc(x, y, 7, Math.PI / 2 + k * (Math.PI * 2 / 3), Math.PI / 2 + (k + 1) * (Math.PI * 2 / 3));
        context.lineTo(x, y);
        context.fill();
      }
      context.strokeStyle = "rgba(0,0,0,.55)";
      context.beginPath(); context.arc(x, y, 7, 0, Math.PI * 2); context.stroke();
    });
    // bola: passa de jogador em jogador; com fase ativa, gruda em quem está com ela
    const cycle = still ? 0 : t * .55;
    const from = Math.floor(cycle) % TEAM.length, to = (from + 3) % TEAM.length;
    const k = cycle % 1, ease = k * k * (3 - 2 * k);
    let [bx, by] = at(TEAM[from], from);
    const [tx, ty] = at(TEAM[to], to);
    let lift = 0;
    if (pitch.status === "running") {
      const [hx, hy] = at(TEAM[holderIndex], holderIndex);
      bx = hx + 10; by = hy + 6 + (still ? 0 : Math.abs(Math.sin(t * 6)) * -3);
    } else {
      bx += (tx - bx) * ease; by += (ty - by) * ease; lift = Math.sin(k * Math.PI) * 14;
    }
    if (pitch.kick && time - pitch.kick < 1400) {
      const p = (time - pitch.kick) / 1400;
      bx += (right + 4 - bx) * p; by += (midY - by) * p; lift = Math.sin(p * Math.PI) * 30;
    }
    context.fillStyle = "rgba(0,0,0,.35)";
    context.beginPath(); context.ellipse(bx, by + 6, 5, 2, 0, 0, Math.PI * 2); context.fill();
    context.fillStyle = "#f7f5f2";
    context.beginPath(); context.arc(bx, by - lift, 4.5, 0, Math.PI * 2); context.fill();
    context.fillStyle = "#111";
    context.beginPath(); context.arc(bx + Math.cos(t * 8) * 1.6, by - lift + Math.sin(t * 8) * 1.6, 1.6, 0, Math.PI * 2); context.fill();
  }
  setTimeout(() => requestAnimationFrame(draw), calm() ? 400 : 33);
}

let polling;
async function poll() {
  if (polling) return polling;
  polling = (async () => {
    try {
      const state = await api(`/api/state?since=${revision}`);
      const reconnect = !online;
      online = true;
      if (reconnect) notice("");
      if (state.runs) {
        revision = state.revision;
        runs = state.runs;
        loaded = true;
        canResume = state.canResume;
        if (runs.length) {
          $("workspace").textContent = "Ambiente local";
          if (!runs.some(({ id }) => id === selectedId)) selectedId = runs[0].id;
        }
        $("project").textContent = state.cwd;
      }
      if (state.runs || reconnect) render();
      for (const item of runs) {
        const cell = document.querySelector(`[data-time="${item.id}"]`);
        if (cell) cell.textContent = duration(item);
      }
      const shown = selected();
      if (shown?.startedAt) $("match-clock").textContent = duration(shown);
    } catch (error) {
      online = false;
      notice(error.message);
      render();
    }
  })();
  try { await polling; } finally { polling = null; }
}

navigate("overview");
render();
requestAnimationFrame(draw);
await poll();
if (online && runs.length === 0) await $("start").onclick();
setInterval(poll, 700);
