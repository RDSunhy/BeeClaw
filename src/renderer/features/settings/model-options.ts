import type { EngineModelCatalogDto, EngineModelInfo } from '@shared/domain';

export interface ModelSelectOption {
  value: string;
  label: string;
}

/**
 * Resolves the effective reasoning effort when selecting or switching models.
 * Returns empty string when the model does not support reasoning efforts.
 */
export function resolveEffortForModel(
  modelInfo: EngineModelInfo | undefined,
  currentEffort: string,
): string {
  if (!modelInfo) {
    return currentEffort;
  }
  const supported = modelInfo.supportedReasoningEfforts;
  if (supported.length === 0) {
    return '';
  }
  const normalizedCurrent = currentEffort.trim();
  if (normalizedCurrent && supported.some((opt) => opt.value === normalizedCurrent)) {
    return normalizedCurrent;
  }
  if (
    modelInfo.defaultReasoningEffort &&
    supported.some((opt) => opt.value === modelInfo.defaultReasoningEffort)
  ) {
    return modelInfo.defaultReasoningEffort;
  }
  return supported[0].value;
}

/**
 * Finds the visible or hidden model definition by ID within a catalog.
 */
export function findModelInCatalog(
  catalog: EngineModelCatalogDto | undefined,
  modelId: string,
): EngineModelInfo | undefined {
  const normalized = modelId.trim();
  if (!normalized || !catalog) {
    return undefined;
  }
  return catalog.models.find((m) => m.id === normalized);
}

/**
 * Picks the recommended default model from a catalog.
 */
export function pickDefaultModelFromCatalog(
  catalog: EngineModelCatalogDto | undefined,
): EngineModelInfo | undefined {
  if (!catalog) return undefined;
  const visible = catalog.models.filter((m) => !m.hidden);
  return visible.find((m) => m.isDefault) ?? visible[0];
}

/**
 * Builds dropdown options for engine models, preserving an existing non-catalog selection cleanly.
 */
export function buildModelSelectOptions(
  catalog: EngineModelCatalogDto | undefined,
  currentModel: string,
): ModelSelectOption[] {
  const visible = (catalog?.models ?? []).filter((m) => !m.hidden);
  const options: ModelSelectOption[] = visible.map((m) => {
    const baseLabel = m.displayName.toLowerCase().includes(m.id.toLowerCase())
      ? m.displayName
      : `${m.displayName} (${m.id})`;
    return {
      value: m.id,
      label: m.isDefault ? `${baseLabel} (默认)` : baseLabel,
    };
  });

  const trimmedCurrent = currentModel.trim();
  if (trimmedCurrent && !options.some((opt) => opt.value === trimmedCurrent)) {
    options.push({
      value: trimmedCurrent,
      label: catalog?.available ? `${trimmedCurrent} (当前配置)` : trimmedCurrent,
    });
  }

  return options;
}

export interface EffortSelectState {
  options: ModelSelectOption[];
  disabled: boolean;
  placeholder: string;
  supportsEffort: boolean;
}

/**
 * Derives reasoning effort select options and availability directly from real model metadata.
 */
export function buildEffortSelectState(
  modelInfo: EngineModelInfo | undefined,
  catalog: EngineModelCatalogDto | undefined,
  currentModel: string,
  currentEffort: string,
): EffortSelectState {
  if (modelInfo) {
    if (modelInfo.supportedReasoningEfforts.length === 0) {
      return {
        options: [],
        disabled: true,
        placeholder: '当前模型不支持推理强度（无需选择）',
        supportsEffort: false,
      };
    }

    const options: ModelSelectOption[] = modelInfo.supportedReasoningEfforts.map((opt) => ({
      value: opt.value,
      label:
        opt.value === modelInfo.defaultReasoningEffort
          ? `${opt.value} (默认)`
          : opt.value,
    }));

    const trimmedCurrent = currentEffort.trim();
    if (trimmedCurrent && !options.some((opt) => opt.value === trimmedCurrent)) {
      options.push({
        value: trimmedCurrent,
        label: `${trimmedCurrent} (当前配置)`,
      });
    }

    return {
      options,
      disabled: false,
      placeholder: '请选择推理强度',
      supportsEffort: true,
    };
  }

  const trimmedCurrent = currentEffort.trim();
  if (!catalog) {
    return {
      options: trimmedCurrent ? [{ value: trimmedCurrent, label: trimmedCurrent }] : [],
      disabled: true,
      placeholder: trimmedCurrent || '正在拉取模型信息...',
      supportsEffort: false,
    };
  }

  if (!catalog.available) {
    return {
      options: trimmedCurrent ? [{ value: trimmedCurrent, label: trimmedCurrent }] : [],
      disabled: true,
      placeholder: trimmedCurrent || '模型目录不可用',
      supportsEffort: false,
    };
  }

  if (!currentModel.trim()) {
    return {
      options: [],
      disabled: true,
      placeholder: '请先选择模型',
      supportsEffort: false,
    };
  }

  return {
    options: trimmedCurrent
      ? [{ value: trimmedCurrent, label: `${trimmedCurrent} (当前配置)` }]
      : [],
    disabled: true,
    placeholder: '请先从模型列表中选择可用模型',
    supportsEffort: false,
  };
}
