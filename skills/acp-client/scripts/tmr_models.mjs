const EFFORT_ORDER = ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const EFFORT_LABELS = { default: "Padrão", none: "Desativado", minimal: "Minimal", xhigh: "Extra High" };

function selectValues(option) {
  return option?.options?.flatMap((item) => item.options ?? [item]) ?? [];
}

function effortOptions(values) {
  const order = (value) => EFFORT_ORDER.indexOf(value) + 1 || EFFORT_ORDER.length + 1;
  return values.map((item) => ({
    ...item,
    name: EFFORT_LABELS[item.value] ?? item.name ?? item.value[0].toUpperCase() + item.value.slice(1),
  })).sort((a, b) => order(a.value) - order(b.value));
}

/** Agrupa os IDs legados por modelo, preservando versões, provedores e valores ACP. */
export function groupSessionModels(available) {
  const ids = new Set(available.map(({ value }) => value));
  const groups = new Map();
  for (const { value, name } of available) {
    const bracket = value.match(/^(.+)\[([\w-]+)\]$/);
    const slash = value.match(/^(.+)\/([\w-]+)$/);
    const suffix = bracket ?? (slash && ids.has(slash[1]) && EFFORT_ORDER.includes(slash[2]) ? slash : null);
    const modelValue = suffix?.[1] ?? value;
    const group = groups.get(modelValue) ?? { modelValue, name: modelValue, variants: [] };
    if (suffix) {
      group.variants.push({ value: suffix[2], modelValue: value });
    } else {
      group.baseValue = value;
      group.name = name ?? value;
    }
    groups.set(modelValue, group);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    variants: effortOptions([...new Map(group.variants.map((item) => [item.value, item])).values()]),
  }));
}

/** Mescla modelos disponíveis sem repetir o mesmo ID; preserva a ordem ranqueada. */
export function mergeAvailableModels(ranked, available) {
  const availSet = new Set((available ?? []).map((item) => item.value));
  const result = [];
  const seen = new Set();
  const add = (entry) => {
    if (!entry.modelValue || seen.has(entry.modelValue)) return;
    seen.add(entry.modelValue);
    result.push(entry);
  };
  for (const entry of ranked) {
    if (!availSet.size || availSet.has(entry.modelValue)) add(entry);
  }
  const extras = (available ?? [])
    .filter((item) => !seen.has(item.value))
    .map((item) => ({ modelValue: item.value, label: item.name ?? item.value, input: null, output: null, context: null }))
    .sort((a, b) => a.label.localeCompare(b.label));
  for (const entry of extras) add(entry);
  return result;
}

export function sessionModels(info) {
  const option = info.configOptions?.find(({ category, type }) => category === "model" && type === "select");
  const configValues = selectValues(option);
  const legacyValues = (info.models?.availableModels ?? []).map(({ modelId, name }) => ({ value: modelId, name }));
  const byId = new Map();
  for (const { value, name } of [...configValues, ...legacyValues]) {
    if (typeof value === "string" && value && !byId.has(value)) byId.set(value, { value, name });
  }
  return { option, configValues, legacyValues, available: [...byId.values()], current: option?.currentValue ?? info.models?.currentModelId };
}

async function setSessionModel(rpc, sessionId, info, modelValue) {
  const { option, configValues, legacyValues, current } = sessionModels(info);
  if (!modelValue || modelValue === current || modelValue === info.models?.currentModelId) {
    return { info, modelValue: modelValue ?? current };
  }

  if (configValues.some(({ value }) => value === modelValue)) {
    const result = await rpc.request("session/set_config_option", { sessionId, configId: option.id, value: modelValue }, 30_000);
    const active = sessionModels(result ?? {}).current ?? modelValue;
    const configOptions = result?.configOptions ?? [{ ...option, currentValue: active }];
    const models = info.models && { ...info.models, currentModelId: active };
    return { info: { ...info, configOptions, models }, modelValue: active };
  }
  // No Codex, IDs como gpt-5.4[high] incluem o esforço e pertencem ao catálogo legado.
  if (legacyValues.some(({ value }) => value === modelValue)) {
    await rpc.request("session/set_model", { sessionId, modelId: modelValue }, 30_000);
    return { info: { ...info, configOptions: [], models: { ...info.models, currentModelId: modelValue } }, modelValue };
  }
  throw new Error(`O modelo "${modelValue}" não está disponível nesta sessão ACP.`);
}

export async function applySessionModel(rpc, sessionId, info, modelValue) {
  return (await setSessionModel(rpc, sessionId, info, modelValue)).modelValue;
}

export async function configureCodexMode(rpc, sessionId, info, requested = process.env.INITIAL_AGENT_MODE) {
  const option = info.configOptions?.find(({ category, type }) => category === "mode" && type === "select");
  const current = option?.currentValue ?? info.modes?.currentModeId;
  // Só troca o padrão de auto-review. Perfis da sessão e escolhas explícitas são preservados.
  const mode = requested || (current === "agent" ? "workspace-write" : current);
  if (!mode || mode === current) return;
  if (selectValues(option).some(({ value }) => value === mode)) {
    await rpc.request("session/set_config_option", { sessionId, configId: option.id, value: mode }, 30_000);
  } else if (info.modes?.availableModes?.some(({ id }) => id === mode)) {
    await rpc.request("session/set_mode", { sessionId, modeId: mode }, 30_000);
  } else if (requested) {
    throw new Error(`Modo Codex indisponível nesta sessão ACP · ${mode}`);
  }
}

function sessionEffort(info) {
  const option = info.configOptions?.find(({ category, type }) => category === "thought_level" && type === "select");
  const values = selectValues(option).filter(({ value }) => typeof value === "string" && value);
  return { option, options: effortOptions(values) };
}

async function applySessionEffort(rpc, sessionId, { option, options }, value) {
  if (!options.some((item) => item.value === value)) {
    throw new Error(`O nível de raciocínio "${value}" não está disponível para este modelo.`);
  }
  if (value !== option.currentValue) {
    await rpc.request("session/set_config_option", { sessionId, configId: option.id, value }, 30_000);
  }
}

export async function configurePhaseModel({ rpc, sessionId, info, platform, saved, forced, pickModel, pickEffort }) {
  const { available, current } = sessionModels(info);
  const legacyOpenCode = platform === "opencode" && !available.length;
  const savedValue = saved?.modelValue;
  const canReuse = savedValue && (legacyOpenCode || savedValue === current || savedValue === info.models?.currentModelId ||
    available.some(({ value }) => value === savedValue));
  if (forced || canReuse) {
    const active = legacyOpenCode
      ? { info, modelValue: current ?? savedValue }
      : await setSessionModel(rpc, sessionId, info, savedValue);
    const effort = sessionEffort(active.info);
    if (!saved.effort || forced || effort.options.some(({ value }) => value === saved.effort)) {
      if (saved.effort && !forced) await applySessionEffort(rpc, sessionId, effort, saved.effort);
      return { selected: saved, activeModel: active.modelValue };
    }
    info = active.info;
  }

  if (platform === "codex" && !available.length) return { activeModel: current };

  let previous;
  while (true) {
    const { entry, choice } = await pickModel(available, previous);
    previous = entry.modelValue;
    if (legacyOpenCode) return { selected: entry, activeModel: current ?? entry.modelValue };

    let activeModel;
    if (choice.baseValue) {
      const active = await setSessionModel(rpc, sessionId, info, choice.baseValue);
      info = active.info;
      activeModel = active.modelValue;
    }

    const effort = sessionEffort(choice.baseValue ? info : {});
    const variants = new Map(choice.variants.map((variant) => [variant.value, variant]));
    for (const option of effort.options) variants.set(option.value, option);
    if (!variants.size) return { selected: entry, activeModel };
    if (choice.baseValue && !effort.options.length && !variants.has("default")) {
      variants.set("default", { value: "default", modelValue: choice.baseValue });
    }
    const options = effortOptions([...variants.values()]);
    const legacyCurrent = options.find(({ modelValue }) => modelValue === current)?.value;
    const level = await pickEffort(entry, options, effort.option?.currentValue ?? legacyCurrent);
    if (level == null) continue;
    const { modelValue } = variants.get(level);
    if (modelValue) {
      const active = await setSessionModel(rpc, sessionId, info, modelValue);
      return { selected: { ...entry, modelValue }, activeModel: active.modelValue, level };
    }
    await applySessionEffort(rpc, sessionId, effort, level);
    return { selected: { ...entry, effort: level }, activeModel, level };
  }
}
