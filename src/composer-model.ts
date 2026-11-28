import { useState } from "react";
import type { Json } from "./relay-types";
import type { CollaborationMode } from "./slash-commands";

interface ModelChoice { model: string; effort: string }
export interface ModelOption { value: string; label: string }

const hostDefaultLabel = "主机默认模型";
const effortLabels: Record<string, string> = { minimal: "最小", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大", ultra: "最高" };
const labelEffort = (value: string) => effortLabels[value] || value || "默认";
const modelId = (row: Json): string => row.model || row.id;

export function useComposerModel({ scope, models, settings, planModel, serviceTier }: {
  scope: string;
  models: Json[];
  settings: { model?: string | null; reasoningEffort?: string | null } | null;
  planModel?: string;
  serviceTier?: string;
}) {
  const [choice, setChoice] = useState<(ModelChoice & { scope: string }) | null>(null);
  const override = choice?.scope === scope ? choice : null;
  if (choice && !override) setChoice(null);

  const hostModel = settings?.model;
  const sessionModel = hostModel ? models.find(row => modelId(row) === hostModel) : undefined;
  const defaultModel = models.find(row => row.isDefault) ?? models[0];
  const suggested = sessionModel ?? defaultModel;
  const model = override?.model ?? (suggested ? modelId(suggested) : "");
  const suggestedEffort = sessionModel ? settings?.reasoningEffort : suggested?.defaultReasoningEffort;
  const effort = override?.effort ?? (suggestedEffort || "");
  const selectedModel = override?.model
    ? models.find(row => modelId(row) === model)
    : override && hostModel ? sessionModel : suggested;
  const modelLabel = model ? selectedModel?.displayName || model : hostDefaultLabel;
  const effortOptions: ModelOption[] = (selectedModel?.supportedReasoningEfforts ?? []).map(({ reasoningEffort }: Json) => ({
    value: reasoningEffort, label: labelEffort(reasoningEffort),
  }));
  const modelOptions: ModelOption[] = [{ value: "", label: hostDefaultLabel }, ...models.map(row => {
    const value = modelId(row);
    return { value, label: row.displayName || value };
  })];
  // 移回编辑的待发消息可能使用目录已下架的模型，仍需显示它原有的选择。
  if (model && !selectedModel) modelOptions.push({ value: model, label: modelLabel });

  const tiers: Json[] = selectedModel?.serviceTiers ?? [];
  const fastTierId: string | undefined = tiers.find(tier => tier.name?.toLowerCase() === "fast" || tier.id === "fast" || tier.id === "priority")?.id;
  const compatibleTier = selectedModel && serviceTier && serviceTier !== "default" && !tiers.some(tier => tier.id === serviceTier)
    ? "default" : serviceTier;

  const restoreModel = ({ model, effort }: ModelChoice) => setChoice({ scope, model, effort });
  const selectModel = (value: string) => {
    if (!value) {
      restoreModel({ model: "", effort: "" });
      return true;
    }
    const selected = models.find(row => modelId(row) === value);
    if (!selected) return false;
    restoreModel({ model: value, effort: selected.defaultReasoningEffort || "" });
    return true;
  };
  const selectEffort = (value: string) => {
    if (value && !effortOptions.some(option => option.value === value)) return false;
    restoreModel({ model, effort: value });
    return true;
  };
  const modelForTurn = (mode?: CollaborationMode) => {
    if (model) return model;
    if (override && !mode) return "";
    // 协作模式的协议字段需要一个明确的模型，界面仍可保留主机默认选项。
    return hostModel || (defaultModel && modelId(defaultModel)) || planModel || "";
  };

  return {
    model, effort, modelLabel, effortLabel: labelEffort(effort), modelOptions, effortOptions,
    fastTierId, serviceTier: compatibleTier, selectModel, selectEffort, restoreModel, modelForTurn,
  };
}
