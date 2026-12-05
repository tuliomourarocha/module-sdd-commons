import test from "node:test";
import assert from "node:assert/strict";
import { applySessionModel, configurePhaseModel, groupSessionModels, mergeAvailableModels, sessionModels } from "../skills/acp-client/scripts/tmr_models.mjs";

test("catálogo combina modelos disponíveis sem IDs duplicados", () => {
  const ranked = [{ modelValue: "p/a", label: "Modelo A" }, { modelValue: "p/a", label: "A repetido" }, { modelValue: "p/b", label: "Indisponível" }];
  const available = [{ value: "p/a" }, { value: "p/a" }, { value: "p/c" }, { value: "p/c" }];
  const result = mergeAvailableModels(ranked, available);
  assert.deepEqual(result.map((entry) => entry.modelValue), ["p/a", "p/c"]);
  assert.equal(result[0].label, "Modelo A");
  assert.equal(result[1].input, null);
});

test("consolida opções agrupadas e o catálogo legado da mesma sessão ACP", () => {
  const { available, current } = sessionModels({
    configOptions: [{ category: "model", type: "select", currentValue: "p/a",
      options: [{ group: "P", options: [{ value: "p/a", name: "Modelo A" }, { value: "p/a" }] }] }],
    models: { availableModels: [{ modelId: "p/a" }, { modelId: "q/a", name: "Modelo A" }] },
  });
  assert.equal(current, "p/a");
  assert.deepEqual(available, [{ value: "p/a", name: "Modelo A" }, { value: "q/a", name: "Modelo A" }]);
});

test("aplica cada ID anunciado pelo Codex com o método correspondente", async () => {
  const base = "gpt-5.4";
  const variant = `${base}[high]`;
  const info = {
    configOptions: [{ id: "model", category: "model", type: "select", currentValue: "gpt-5.3-codex",
      options: [{ group: "Codex", options: [{ value: base }] }] }],
    models: { currentModelId: "gpt-5.3-codex[medium]", availableModels: [{ modelId: variant }] },
  };
  const calls = [];
  const rpc = {
    async request(method, params) {
      calls.push([method, params]);
      if (method === "session/set_config_option") {
        assert.equal(params.value, base, "Invalid params: a configuração aceita apenas o ID base");
        return { configOptions: [{ ...info.configOptions[0], currentValue: base }] };
      }
      return {};
    },
  };

  assert.equal(await applySessionModel(rpc, "s1", info, base), base);
  assert.equal(await applySessionModel(rpc, "s1", info, variant), variant);
  assert.equal(await applySessionModel(rpc, "s1", info, info.models.currentModelId), info.models.currentModelId);
  await assert.rejects(applySessionModel(rpc, "s1", info, "ausente"), /"ausente" não está disponível/);
  assert.deepEqual(calls, [
    ["session/set_config_option", { sessionId: "s1", configId: "model", value: base }],
    ["session/set_model", { sessionId: "s1", modelId: variant }],
  ]);
});

test("agrupa variações ACP sem juntar versões ou provedores", () => {
  const groups = groupSessionModels([
    { value: "gpt-6.2-sol[ultra]" }, { value: "gpt-6.2-sol[low]" },
    { value: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
    { value: "opencode/go-sol" }, { value: "opencode/go-sol/max" },
    { value: "other/go-sol" },
  ]);
  assert.deepEqual(groups.map(({ modelValue }) => modelValue), ["gpt-6.2-sol", "gpt-6.1-sol", "opencode/go-sol", "other/go-sol"]);
  assert.deepEqual(groups[0].variants.map(({ value }) => value), ["low", "ultra"]);
  assert.equal(groups[2].baseValue, "opencode/go-sol");
  assert.equal(groups[2].variants[0].modelValue, "opencode/go-sol/max");
});

test("consulta os níveis do modelo selecionado após trocar e retomar", async () => {
  const base = { modelValue: "model-a", label: "Modelo A" };
  const alternate = { modelValue: "model-b", label: "Modelo B" };
  const modelOption = { id: "model", category: "model", type: "select",
    options: [base, alternate].map(({ modelValue, label }) => ({ value: modelValue, name: label })) };
  const effortOption = { id: "reasoning_effort", category: "thought_level", type: "select" };
  const newConfig = (model, values) => ({ configOptions: [
    { ...modelOption, currentValue: model },
    { ...effortOption, currentValue: values[0], options: values.map((value) => ({ value })) },
  ] });
  const info = newConfig(base.modelValue, ["low", "high"]);
  const calls = [];
  const rpc = { async request(method, { configId, value }) {
    calls.push([method, configId, value]);
    if (configId === "model") return newConfig(value, value === alternate.modelValue ? ["medium", "ultra"] : ["low", "high"]);
  } };
  const entries = [alternate, base];
  const first = await configurePhaseModel({
    rpc, sessionId: "s1", info, platform: "codex",
    pickModel(available) {
      const entry = entries.shift();
      return { entry, choice: groupSessionModels(available).find(({ modelValue }) => modelValue === entry.modelValue) };
    },
    pickEffort(entry, options, current) {
      assert.deepEqual(options.map(({ value }) => value), entry === alternate ? ["medium", "ultra"] : ["low", "high"]);
      assert.equal(current, entry === alternate ? "medium" : "low");
      return entry === alternate ? null : "high";
    },
  });
  assert.deepEqual(first.selected, { ...base, effort: "high" });
  assert.equal(first.activeModel, base.modelValue);
  await configurePhaseModel({ rpc, sessionId: "s2", info, platform: "codex", saved: first.selected });
  assert.deepEqual(calls, [
    ["session/set_config_option", "model", alternate.modelValue],
    ["session/set_config_option", "model", base.modelValue],
    ["session/set_config_option", "reasoning_effort", "high"],
    ["session/set_config_option", "reasoning_effort", "high"],
  ]);
});

test("seleciona o modelo legado com o nível no próprio ID", async () => {
  const modelValue = "gpt-6.2-sol";
  const info = { models: { currentModelId: "other[medium]", availableModels: [
    { modelId: `${modelValue}[high]` }, { modelId: `${modelValue}[ultra]` },
  ] } };
  const calls = [];
  const result = await configurePhaseModel({
    rpc: { async request(method, params) { calls.push([method, params]); } },
    sessionId: "s1", info, platform: "codex",
    pickModel: (available) => ({ entry: { modelValue }, choice: groupSessionModels(available)[0] }),
    pickEffort: (_entry, options) => options.at(-1).value,
  });
  assert.equal(result.selected.modelValue, `${modelValue}[ultra]`);
  assert.deepEqual(calls, [["session/set_model", { sessionId: "s1", modelId: `${modelValue}[ultra]` }]]);
});

test("mantém níveis exclusivos dos IDs legados quando há também uma opção de raciocínio", async () => {
  const base = "gpt-6.2-sol";
  const legacyModel = `${base}[ultra]`;
  const info = {
    configOptions: [
      { id: "model", category: "model", type: "select", currentValue: base, options: [{ value: base }] },
      { id: "reasoning_effort", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "high" }] },
    ],
    models: { availableModels: [{ modelId: legacyModel }] },
  };
  const result = await configurePhaseModel({
    rpc: { async request(method, { modelId }) {
      assert.equal(method, "session/set_model");
      assert.equal(modelId, legacyModel);
    } },
    sessionId: "s1", info, platform: "codex",
    pickModel: (available) => ({ entry: { modelValue: base }, choice: groupSessionModels(available)[0] }),
    pickEffort: (_entry, options, current) => {
      assert.deepEqual(options.map(({ value }) => value), ["high", "ultra"]);
      assert.equal(current, "high");
      return "ultra";
    },
  });
  assert.equal(result.activeModel, legacyModel);
});
