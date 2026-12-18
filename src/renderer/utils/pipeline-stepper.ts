import type { RequirementCardDto, RequirementStageDto } from '@shared/domain';

export type StepperDisplayBadge =
  | 'done'
  | 'running'
  | 'returned'
  | 'queued'
  | 'decision'
  | 'failed'
  | 'stopped'
  | 'future';

export interface PipelineStepperItem {
  kind: 'executed' | 'future';
  key: string;
  stageId: string | null;
  roleId: string;
  roleName: string;
  assignee: string;
  roundNumber: number | null;
  displayBadge: StepperDisplayBadge;
}

/** Builds interactive pipeline stepper items: executed stage rounds (with #1/#2 numbering on repeats) followed by future unexecuted nodes. */
export function buildPipelineStepperItems(
  stages: RequirementStageDto[],
  req: RequirementCardDto,
): PipelineStepperItem[] {
  const sortedStages = [...stages].sort((a, b) => a.stageIndex - b.stageIndex);

  const roleTotals = new Map<string, number>();
  for (const stg of sortedStages) {
    roleTotals.set(stg.roleId, (roleTotals.get(stg.roleId) ?? 0) + 1);
  }

  const roleSeenCount = new Map<string, number>();
  const items: PipelineStepperItem[] = sortedStages.map((stg, idx) => {
    const nextRoundCount = (roleSeenCount.get(stg.roleId) ?? 0) + 1;
    roleSeenCount.set(stg.roleId, nextRoundCount);
    const totalForRole = roleTotals.get(stg.roleId) ?? 1;
    const roundNumber = totalForRole > 1 ? nextRoundCount : null;

    const nextStage = sortedStages[idx + 1];
    let displayBadge: StepperDisplayBadge;
    if (stg.id === req.currentStageId && req.status === 'decision') {
      displayBadge = 'decision';
    } else if (stg.status === 'running') {
      displayBadge = 'running';
    } else if (stg.status === 'queued') {
      displayBadge = 'queued';
    } else if (stg.status === 'returned') {
      displayBadge = 'returned';
    } else if (stg.status === 'failed') {
      displayBadge = 'failed';
    } else if (stg.status === 'stopped') {
      displayBadge = 'stopped';
    } else if (
      nextStage &&
      (nextStage.inputSource === 'review_rework' || nextStage.inputSource === 'direct_rework')
    ) {
      displayBadge = 'returned';
    } else {
      displayBadge = 'done';
    }

    return {
      kind: 'executed',
      key: stg.id,
      stageId: stg.id,
      roleId: stg.roleId,
      roleName: stg.roleSnapshot.roleName,
      assignee: stg.roleSnapshot.assignee,
      roundNumber,
      displayBadge,
    };
  });

  if (req.status !== 'completed' && req.status !== 'stopped' && req.pipeline?.nodes?.length) {
    const enabledNodes = req.pipeline.nodes.filter((n) => n.enabled !== false);
    let currentIdx = req.currentNodeId
      ? enabledNodes.findIndex((n) => n.nodeId === req.currentNodeId)
      : -1;
    if (currentIdx < 0 && sortedStages.length > 0) {
      const lastStage = sortedStages[sortedStages.length - 1];
      currentIdx = enabledNodes.findIndex((n) => n.roleId === lastStage.roleId);
    }

    const futureNodes = currentIdx >= 0 ? enabledNodes.slice(currentIdx + 1) : [];
    for (const node of futureNodes) {
      items.push({
        kind: 'future',
        key: `future-${node.nodeId}`,
        stageId: null,
        roleId: node.roleId,
        roleName: node.roleName,
        assignee: '',
        roundNumber: null,
        displayBadge: 'future',
      });
    }
  }

  return items;
}
