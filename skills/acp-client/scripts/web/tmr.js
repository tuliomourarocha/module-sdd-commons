const $ = (id) => document.getElementById(id);
function element(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children.filter((child) => child != null));
  return node;
}

const names = {
  running: "Em execução", completed: "Concluído", queued: "Na fila", waiting: "Aguardando", failed: "Falhou",
  cancelled: "Cancelado", cancelling: "Cancelando", pending: "Na fila", in_progress: "Em execução", blocked: "Bloqueado",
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
    const agent = item.stages?.find(({ status }) => ["running", "waiting"].includes(status))?.role ?? item.blocker?.role ?? item.agent ?? item.harness ?? "ACP";
    const title = element("button", { class: "row-title", type: "button", "aria-pressed": item.id === run?.id }, item.issue?.title ?? "Configurando execução");
    return element("tr", { "data-run": item.id, class: item.id === run?.id ? "current" : "" },
      element("td", {}, element("span", { class: "row-label" }, issueNumber(item)), title),
      element("td", { class: "agent-name" }, `♧  ${agent}`),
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
  rows.replaceChildren(...(items.length ? items.map((log) => element("li", {},
    element("time", {}, clock.format(log.time)),
    element("span", { class: `log-level ${log.level}` }, { info: "INFO", tool: "TOOL", warn: "AVISO", file: "ARQ" }[log.level]),
    element("span", { class: "log-role" }, log.role ?? "ACP"),
    element("div", { class: "log-text" }, logBody(log)))) : [empty("Nenhum evento para exibir.")]));
  if (live && atEnd && runs.length) rows.scrollTop = rows.scrollHeight;
  $("log-count").textContent = `${items.length} eventos`;
  $("log-footer").textContent = run ? `▣ sessão ${run.id.slice(0, 8)} · ${run.harness ?? "ACP"}` : "Aguardando execução";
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
    element("p", {}, "Tokens economizados"),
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
      ...(run.delivery ? [element("p", { class: "mono" }, `Push confirmado · ${run.delivery.commit.slice(0, 12)} · origin/${run.delivery.branch}`)] : []),
      ...(run.blocker ? [element("p", { class: "muted", title: run.blocker.error }, `Bloqueio em ${run.blocker.role}: ${run.blocker.error.split("\n")[0]}`)] : []),
      ...(run.status === "running" && run.reviewUrl
        ? [element("a", { href: run.reviewUrl, target: "_blank", rel: "noopener" }, "Abrir revisão no Lavish")] : []),
      element("div", { class: "progress-label" }, "Progresso da execução", element("b", {}, `${progress}%`)),
      element("progress", { value: progress, max: 100, "aria-label": "Progresso da execução" }));
  } else {
    $("issue").replaceChildren(element("p", { class: "empty" }, "A issue aparece após a configuração."));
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
    metric("♯ Tokens na execução", number.format(run.tokens ?? 0), context),
    metric("◎ Custo acumulado", run.cost == null ? "—" : `US$ ${usd.format(run.cost)}`, costDetail, "accent"),
    renderSavings(run),
    metric("⌘ MCP", mcp?.name ?? "—", mcp
      ? [mcpLabels[mcp.status], mcp.role].filter(Boolean).join(" · ") : "Aguardando configuração"));
  $("agent-count").textContent = stages.length;
  const agentItems = stages.map((stage) => {
    const details = [
      stage.model,
      stage.tokens > 0 ? `${number.format(stage.tokens)} tokens` : null,
      stage.cost == null ? null : `US$ ${usd.format(stage.cost)}${stage.costEstimated ? " estimados" : ""}${stage.costPartial ? " · parcial" : ""}`,
    ].filter(Boolean).join(" · ");
    return sideItem("♧", stage.role, details, stage.status);
  });
  $("agents").replaceChildren(...(agentItems.length ? agentItems : [empty("Nenhum agente nesta execução.")]));
  const activity = [
    ...(run.skills ?? []).map((name) => sideItem("ϟ", name, "Skill", "completed", "Carregada")),
    ...(run.availableSkills ?? []).map(({ id, file }) => sideItem("ϟ", id, file, "observed", "Disponível")),
    ...(run.hooks ?? []).map((name) => sideItem("▣", name, "Hook", "observed", "Acionado")),
  ];
  $("activity").replaceChildren(...(activity.length ? activity : [empty("Nenhuma skill ou hook registrado nesta execução.")]));
}

function render() {
  const run = selected();
  renderRuns(run);
  renderLogs(run);
  renderDetails(run);
  const running = active();
  const pending = running?.prompts?.[0];
  $("start").disabled = !online || running?.status === "cancelling";
  $("start").textContent = pending ? "Responder à etapa" : running ? "Ver execução ativa" : canResume ? "Retomar execução" : "＋ Nova execução";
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
  const proceed = element("button", { class: "primary", value: "yes" }, step.kind === "confirm" ? "Confirmar" : "Continuar");
  const actions = [proceed];
  let read = () => true;
  if (step.kind === "confirm") {
    const no = element("button", { class: "secondary", value: "no" }, "Não");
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
  const stop = element("button", { class: "primary" }, "Encerrar execução");
  openDialog("Cancelar execução?", [element("p", {}, "A sessão ACP será encerrada. Alterações e operações já realizadas ficam no projeto.")],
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
  $("view-title").textContent = { overview: "Visão geral", processes: "Processos", logs: "Logs" }[view];
  $("subtitle").textContent = {
    overview: "Execuções, logs e telemetria em um só lugar.",
    processes: "Acompanhe as execuções da squad.",
    logs: "Consulte os eventos da execução selecionada.",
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
    .map((entry) => `[${clock.format(entry.time)}] [${entry.level}] [${entry.role ?? "ACP"}] ${entry.text}`).join("\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  element("a", { href: url, download: `tmr-${run.id}.log` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

const canvas = $("wave");
const context = canvas.getContext("2d");
const motion = matchMedia("(prefers-reduced-motion: reduce)");
$("motion").checked = (localStorage.getItem("tmr-reduced-motion") ?? String(motion.matches)) === "true";
$("motion").onchange = () => localStorage.setItem("tmr-reduced-motion", $("motion").checked);
$("settings").onclick = () => $("preferences").showModal();

function draw(time) {
  const { clientWidth: width, clientHeight: height } = canvas;
  const dpr = devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  if (context && width && height) {
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);
    const t = $("motion").checked ? 0 : time / 9500;
    for (let line = 0; line < 26; line++) {
      const gradient = context.createLinearGradient(0, 0, width, 0);
      const weight = line % 6 === 0 ? .62 : .19 + line / 240;
      const rgb = line % 6 === 0 ? "247,232,231" : line % 2 ? "201,93,123" : "78,157,115";
      gradient.addColorStop(0, `rgba(${rgb},0)`);
      gradient.addColorStop(.32, `rgba(${rgb},${weight * .58})`);
      gradient.addColorStop(.66, `rgba(${rgb},${weight})`);
      gradient.addColorStop(1, `rgba(${rgb},${weight * .38})`);
      context.strokeStyle = gradient;
      context.beginPath();
      for (let x = 0; x <= width + 4; x += 4) {
        const u = x / width;
        const envelope = .24 + .76 * Math.exp(-((u - .6) ** 2) / .095);
        const phase = line * .19;
        const y = height * .57 + envelope * (Math.sin(u * 18 + phase + t) * 44 + Math.sin(u * 32 - phase * .3 - t) * 18) + (line - 13) * 1.35;
        if (x === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      }
      context.stroke();
    }
  }
  setTimeout(() => requestAnimationFrame(draw), $("motion").checked ? 300 : 36);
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
