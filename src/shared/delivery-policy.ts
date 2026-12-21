import type {
  DeliveryLevel,
  EffectiveDeliveryMode,
  PipelineTemplateId,
  RequirementCardDto,
  RequirementStageDto,
} from './domain';

export const DELIVERY_LEVEL_OPTIONS: ReadonlyArray<{
  value: DeliveryLevel;
  label: string;
}> = [
  { value: 'auto', label: '交付：自动分级' },
  { value: 'brief', label: '交付：仅简报' },
  { value: 'full', label: '交付：完整文档' },
];

const REWORK_INPUT_SOURCES = new Set<RequirementStageDto['inputSource']>([
  'review_rework',
  'direct_rework',
  'direct_retry_hint',
]);

/**
 * Computes the execution round (1-based) for the given stage within the requirement.
 * In-place rework on the same stageId (e.g. DirectService) counts as round >= 2.
 */
export function computeStageRound(
  allStages: readonly Pick<RequirementStageDto, 'id' | 'roleId' | 'stageIndex' | 'inputSource'>[],
  currentStage: Pick<RequirementStageDto, 'id' | 'roleId' | 'stageIndex' | 'inputSource'>,
): number {
  const earlierSameRoleCount = allStages.filter(
    (s) =>
      s.id !== currentStage.id &&
      s.roleId === currentStage.roleId &&
      s.stageIndex < currentStage.stageIndex,
  ).length;
  const computed = earlierSameRoleCount + 1;
  if (computed === 1 && REWORK_INPUT_SOURCES.has(currentStage.inputSource)) {
    return 2;
  }
  return computed;
}

/**
 * Determines whether a stage acts as a code review / verdict gate node.
 */
export function isCodeReviewStage(
  stage: Pick<RequirementStageDto, 'roleId' | 'roleSnapshot'>,
  req: Pick<RequirementCardDto, 'pipeline' | 'currentNodeId'>,
): boolean {
  if (stage.roleId === 'role-review') {
    return true;
  }
  const roleName = stage.roleSnapshot.roleName ?? '';
  if (roleName.includes('审核') || roleName.includes('审查')) {
    return true;
  }
  const matchedNode = req.pipeline?.nodes.find(
    (n) => (req.currentNodeId && n.nodeId === req.currentNodeId) || n.roleId === stage.roleId,
  );
  return matchedNode?.gateMode === 'verdict_gate';
}

export interface ResolveDeliveryModeParams {
  deliveryLevel?: DeliveryLevel | null;
  templateId?: PipelineTemplateId | null;
  requiresCommit?: boolean | null;
  roleRound: number;
  reworkRound?: number | null;
}

/**
 * Resolves the effective deliverable mode (`none` | `brief` | `full`) for a stage execution.
 * - Explicit `brief` / `full` always wins.
 * - `auto` (default):
 *   - Read-only Q&A / consultation (`analysis_only` with `requiresCommit !== true`) -> `none`
 *   - Lightweight `solo_dev` -> `brief`
 *   - Any rework round (`roleRound >= 2` or `reworkRound >= 1`) -> `brief`
 *   - Full pipeline first-round formal stages -> `full`
 */
export function resolveEffectiveDeliveryMode(
  params: ResolveDeliveryModeParams,
): EffectiveDeliveryMode {
  if (params.deliveryLevel === 'brief') {
    return 'brief';
  }
  if (params.deliveryLevel === 'full') {
    return 'full';
  }

  if (params.templateId === 'analysis_only' && params.requiresCommit !== true) {
    return 'none';
  }
  if (params.templateId === 'solo_dev') {
    return 'brief';
  }
  if (params.roleRound >= 2 || (params.reworkRound ?? 0) >= 1) {
    return 'brief';
  }
  return 'full';
}
