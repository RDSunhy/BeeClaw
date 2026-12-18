import { describe, expect, it } from 'vitest';
import type { EngineModelCatalogDto } from '@shared/domain';
import {
  buildEffortSelectState,
  buildModelSelectOptions,
  findModelInCatalog,
  pickDefaultModelFromCatalog,
  resolveEffortForModel,
} from '../../../src/renderer/features/settings/model-options';

const SAMPLE_CATALOG: EngineModelCatalogDto = {
  engine: 'mock',
  available: true,
  fetchedAt: '2026-11-30T00:00:00.000Z',
  errorMessage: null,
  models: [
    {
      id: 'mock-router',
      displayName: 'mock-router (Mock 调度模型)',
      description: 'Router',
      isDefault: true,
      hidden: false,
      supportedReasoningEfforts: [
        { value: 'low', description: 'Low' },
        { value: 'medium', description: 'Medium' },
        { value: 'high', description: 'High' },
      ],
      defaultReasoningEffort: 'medium',
    },
    {
      id: 'mock-fast',
      displayName: 'mock-fast (无推理强度选项)',
      description: 'Fast',
      isDefault: false,
      hidden: false,
      supportedReasoningEfforts: [],
      defaultReasoningEffort: null,
    },
    {
      id: 'mock-hidden',
      displayName: 'Hidden Model',
      description: 'Hidden',
      isDefault: false,
      hidden: true,
      supportedReasoningEfforts: [{ value: 'ultra', description: 'Ultra' }],
      defaultReasoningEffort: 'ultra',
    },
  ],
};

describe('renderer/settings model-options helpers', () => {
  it('filters hidden models, avoids duplicate id suffix, and preserves legacy model selection', () => {
    const options = buildModelSelectOptions(SAMPLE_CATALOG, 'legacy-codex-model');
    expect(options).toEqual([
      { value: 'mock-router', label: 'mock-router (Mock 调度模型) (默认)' },
      { value: 'mock-fast', label: 'mock-fast (无推理强度选项)' },
      { value: 'legacy-codex-model', label: 'legacy-codex-model (当前配置)' },
    ]);
    expect(pickDefaultModelFromCatalog(SAMPLE_CATALOG)?.id).toBe('mock-router');
  });

  it('clears reasoning effort when a model has no supportedReasoningEfforts and restores default when switching back', () => {
    const routerModel = findModelInCatalog(SAMPLE_CATALOG, 'mock-router');
    const fastModel = findModelInCatalog(SAMPLE_CATALOG, 'mock-fast');

    expect(resolveEffortForModel(routerModel, 'high')).toBe('high');
    expect(resolveEffortForModel(routerModel, 'ultra')).toBe('medium');
    expect(resolveEffortForModel(fastModel, 'high')).toBe('');
    expect(resolveEffortForModel(routerModel, '')).toBe('medium');
  });

  it('disables reasoning effort select when model does not support reasoning effort', () => {
    const fastModel = findModelInCatalog(SAMPLE_CATALOG, 'mock-fast');
    const routerModel = findModelInCatalog(SAMPLE_CATALOG, 'mock-router');

    const disabledState = buildEffortSelectState(fastModel, SAMPLE_CATALOG, 'mock-fast', '');
    expect(disabledState.disabled).toBe(true);
    expect(disabledState.options).toEqual([]);
    expect(disabledState.supportsEffort).toBe(false);

    const enabledState = buildEffortSelectState(routerModel, SAMPLE_CATALOG, 'mock-router', 'medium');
    expect(enabledState.disabled).toBe(false);
    expect(enabledState.supportsEffort).toBe(true);
    expect(enabledState.options).toEqual([
      { value: 'low', label: 'low' },
      { value: 'medium', label: 'medium (默认)' },
      { value: 'high', label: 'high' },
    ]);
  });
});
