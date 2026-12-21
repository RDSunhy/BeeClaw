import type {
  DeliveryLevel,
  PipelineGateMode,
  PipelineNodeSpec,
  PipelineTemplateId,
  RequirementPipelineSpec,
  RoleDto,
} from './domain';

export const TEMPLATE_ROLE_ORDERS: Record<Exclude<PipelineTemplateId, 'custom'>, readonly string[]> = {
  solo_dev: ['role-dev'],
  quick_dev: ['role-dev', 'role-review'],
  standard_dev: ['role-analyst', 'role-architect', 'role-dev', 'role-review'],
  ui_dev: ['role-analyst', 'role-ui', 'role-architect', 'role-dev', 'role-review'],
  analysis_only: ['role-analyst'],
};

function isReviewRole(role: Pick<RoleDto, 'id' | 'name'>): boolean {
  return role.id === 'role-review' || role.name.includes('审核') || role.name.includes('审查');
}

function inferGateModeForRole(role: RoleDto): PipelineGateMode {
  if (isReviewRole(role)) {
    return 'verdict_gate';
  }
  if (role.accessMode === 'read-only' && role.flowMode === 'review') {
    return 'user_approve';
  }
  return role.flowMode === 'review' ? 'user_approve' : 'auto';
}

export function buildPipelineNodeFromRole(
  role: RoleDto,
  index: number,
  options?: {
    devNodeId?: string;
    archNodeId?: string;
    skippable?: boolean;
    stageGoal?: string;
    gateMode?: PipelineGateMode;
  },
): PipelineNodeSpec {
  const gateMode = options?.gateMode ?? inferGateModeForRole(role);
  const nodeId = `node-${index + 1}-${role.id}`;
  const isReview = gateMode === 'verdict_gate';
  return {
    nodeId,
    roleId: role.id,
    roleName: role.name,
    accessMode: role.accessMode,
    gateMode,
    skippable: options?.skippable ?? role.id !== 'role-dev',
    enabled: true,
    stageGoal: options?.stageGoal,
    ...(isReview && options?.devNodeId
      ? {
          onChangesRequested: {
            targetNodeId: options.devNodeId,
            maxRounds: 3,
          },
          onDesignIssue: options.archNodeId
            ? { targetNodeId: options.archNodeId }
            : 'ask_user',
        }
      : {}),
  };
}

/**
 * 基于流水线模板与项目已启用角色构建确定性持久化流水线。
 * 如果指定模板缺角色或仅传入自定义角色序列，自动做合法裁剪与打回目标绑定。
 */
export function buildPipelineSpec(params: {
  templateId?: PipelineTemplateId;
  enabledRoles: readonly RoleDto[];
  explicitRoleIds?: readonly string[];
  primaryRoleId?: string;
  deliveryLevel?: DeliveryLevel;
}): RequirementPipelineSpec {
  const enabledById = new Map(params.enabledRoles.map((r) => [r.id, r]));
  const hasEnabled = (id: string) => enabledById.has(id);

  let templateId: PipelineTemplateId = params.templateId ?? 'standard_dev';
  let chosenRoles: RoleDto[] = [];

  if (params.explicitRoleIds && params.explicitRoleIds.length > 0) {
    chosenRoles = params.explicitRoleIds
      .map((id) => enabledById.get(id))
      .filter((r): r is RoleDto => Boolean(r));
    if (!params.templateId) {
      templateId = 'custom';
    }
  } else if (templateId === 'solo_dev') {
    const devRole = enabledById.get('role-dev');
    const primary = params.primaryRoleId ? enabledById.get(params.primaryRoleId) : undefined;
    const picked =
      devRole && devRole.accessMode === 'write'
        ? devRole
        : primary && primary.accessMode === 'write'
          ? primary
          : (params.enabledRoles.find((r) => r.accessMode === 'write') ?? params.enabledRoles[0]);
    if (picked) {
      chosenRoles = [picked];
    }
  } else if (templateId === 'analysis_only') {
    const analyst = enabledById.get('role-analyst');
    const readOnlyFallback = params.enabledRoles.find((r) => r.accessMode === 'read-only');
    const picked =
      analyst && analyst.accessMode === 'read-only'
        ? analyst
        : (readOnlyFallback ?? analyst);
    if (picked) {
      chosenRoles = [picked];
    }
  } else if (templateId !== 'custom') {
    const desiredOrder = TEMPLATE_ROLE_ORDERS[templateId];
    chosenRoles = desiredOrder
      .map((id) => enabledById.get(id))
      .filter((r): r is RoleDto => Boolean(r));
  }

  // Respect explicit starting/target role when quick_dev, solo_dev, or direct role dispatch is requested.
  if (params.primaryRoleId && hasEnabled(params.primaryRoleId)) {
    const primary = enabledById.get(params.primaryRoleId)!;
    if (templateId === 'solo_dev') {
      if (primary.accessMode === 'write') {
        chosenRoles = [primary];
      }
    } else if (chosenRoles.length === 0) {
      chosenRoles = [primary];
      // If starting at dev and reviewer is enabled, append reviewer automatically unless analysis_only/solo_dev.
      if (
        templateId !== 'analysis_only' &&
        primary.accessMode === 'write' &&
        hasEnabled('role-review') &&
        primary.id !== 'role-review'
      ) {
        chosenRoles.push(enabledById.get('role-review')!);
        templateId = params.templateId ?? 'quick_dev';
      } else if (primary.accessMode === 'read-only' && params.templateId === 'analysis_only') {
        templateId = 'analysis_only';
      }
    } else if (!chosenRoles.some((r) => r.id === primary.id)) {
      chosenRoles.unshift(primary);
    }
  }

  if (chosenRoles.length === 0 && params.enabledRoles.length > 0) {
    const fallbackDev =
      params.enabledRoles.find((r) => r.accessMode === 'write') ?? params.enabledRoles[0];
    chosenRoles = [fallbackDev];
    if (
      templateId !== 'solo_dev' &&
      templateId !== 'analysis_only' &&
      fallbackDev.accessMode === 'write' &&
      hasEnabled('role-review') &&
      fallbackDev.id !== 'role-review'
    ) {
      chosenRoles.push(enabledById.get('role-review')!);
      templateId = 'quick_dev';
    }
  }

  if (templateId === 'solo_dev' && chosenRoles.length > 1) {
    chosenRoles = [chosenRoles[0]];
  }

  const preBuiltNodes = chosenRoles.map((role, idx) =>
    buildPipelineNodeFromRole(
      role,
      idx,
      templateId === 'solo_dev'
        ? { skippable: false, gateMode: 'auto' }
        : undefined,
    ),
  );
  const devNode = preBuiltNodes.find((n) => n.accessMode === 'write');
  const archNode = preBuiltNodes.find(
    (n) => n.roleId === 'role-architect' || n.roleName.includes('架构'),
  );

  const nodes: PipelineNodeSpec[] = preBuiltNodes.map((node) => {
    if (node.gateMode !== 'verdict_gate') return node;
    return {
      ...node,
      onChangesRequested: devNode
        ? { targetNodeId: devNode.nodeId, maxRounds: templateId === 'quick_dev' ? 2 : 3 }
        : undefined,
      onDesignIssue: archNode ? { targetNodeId: archNode.nodeId } : 'ask_user',
    };
  });

  const hasWriteNode = nodes.some((n) => n.enabled && n.accessMode === 'write');
  return {
    templateId,
    requiresCommit: templateId === 'analysis_only' ? false : hasWriteNode,
    deliveryLevel: params.deliveryLevel ?? 'auto',
    nodes,
  };
}

export type ConfirmQuickPresetKey = 'solo_dev' | 'quick_dev' | 'full' | 'analysis_only';

export interface ConfirmQuickPresetOption {
  key: ConfirmQuickPresetKey;
  icon: string;
  label: string;
  available: boolean;
  disabledReason?: string;
  pipeline: RequirementPipelineSpec | null;
}

/**
 * 构建 CARD-02 确认卡 4 档 1 秒快切预设：
 * ⚡ 仅开发 (solo_dev) / 🔧 开发 → 审核 (quick_dev) / 🏗 完整流程 (standard_dev|ui_dev) / 🔍 仅调研 (analysis_only)
 */
export function buildConfirmQuickPresets(
  enabledRoles: readonly RoleDto[],
): ConfirmQuickPresetOption[] {
  const activeRoles = enabledRoles.filter((r) => r.enabled);
  const writeRoles = activeRoles.filter((r) => r.accessMode === 'write');
  const devRole = writeRoles.find((r) => r.id === 'role-dev') ?? writeRoles[0];
  const reviewRole =
    activeRoles.find((r) => r.id !== devRole?.id && isReviewRole(r)) ??
    activeRoles.find((r) => isReviewRole(r));
  const readOnlyRoles = activeRoles.filter((r) => r.accessMode === 'read-only');
  const analysisRole = readOnlyRoles.find((r) => r.id === 'role-analyst') ?? readOnlyRoles[0];
  const hasUiRole = activeRoles.some((r) => r.id === 'role-ui');

  const soloPipeline = devRole
    ? buildPipelineSpec({
        templateId: 'solo_dev',
        enabledRoles: activeRoles,
        primaryRoleId: devRole.id,
      })
    : null;

  const quickPipeline =
    devRole && reviewRole
      ? buildPipelineSpec({
          templateId: 'quick_dev',
          enabledRoles: activeRoles,
          explicitRoleIds: [devRole.id, reviewRole.id],
          primaryRoleId: devRole.id,
        })
      : null;

  const fullTemplate: PipelineTemplateId = hasUiRole ? 'ui_dev' : 'standard_dev';
  const fullPipeline =
    activeRoles.length > 0
      ? buildPipelineSpec({
          templateId: fullTemplate,
          enabledRoles: activeRoles,
        })
      : null;

  const analysisPipeline = analysisRole
    ? buildPipelineSpec({
        templateId: 'analysis_only',
        enabledRoles: activeRoles,
        explicitRoleIds: [analysisRole.id],
        primaryRoleId: analysisRole.id,
      })
    : null;

  return [
    {
      key: 'solo_dev',
      icon: '⚡',
      label: '仅开发',
      available: Boolean(soloPipeline),
      ...(soloPipeline ? {} : { disabledReason: '当前项目未启用可写开发角色' }),
      pipeline: soloPipeline,
    },
    {
      key: 'quick_dev',
      icon: '🔧',
      label: '开发 → 审核',
      available: Boolean(quickPipeline),
      ...(quickPipeline
        ? {}
        : {
            disabledReason: !devRole
              ? '当前项目未启用可写开发角色'
              : '当前项目未启用代码审核角色',
          }),
      pipeline: quickPipeline,
    },
    {
      key: 'full',
      icon: '🏗',
      label: '完整流程',
      available: Boolean(fullPipeline),
      ...(fullPipeline ? {} : { disabledReason: '当前项目暂无可用角色' }),
      pipeline: fullPipeline,
    },
    {
      key: 'analysis_only',
      icon: '🔍',
      label: '仅调研',
      available: Boolean(analysisPipeline),
      ...(analysisPipeline ? {} : { disabledReason: '当前项目未启用只读分析或审查角色' }),
      pipeline: analysisPipeline,
    },
  ];
}

/** 判断当前生效模板与启用节点列表是否精确对应 4 档快切预设之一；若手工偏离则返回 null。 */
export function resolveActiveConfirmPresetKey(
  templateId: PipelineTemplateId,
  steps: readonly PipelineNodeSpec[],
  enabledRoles: readonly RoleDto[],
): ConfirmQuickPresetKey | null {
  const activeRoleIds = steps.filter((s) => s.enabled).map((s) => s.roleId);
  if (activeRoleIds.length === 0) return null;

  const presets = buildConfirmQuickPresets(enabledRoles);
  for (const preset of presets) {
    if (!preset.available || !preset.pipeline) continue;
    if (preset.pipeline.templateId !== templateId) continue;
    const presetRoleIds = preset.pipeline.nodes
      .filter((n) => n.enabled)
      .map((n) => n.roleId);
    if (
      presetRoleIds.length === activeRoleIds.length &&
      presetRoleIds.every((id, idx) => id === activeRoleIds[idx])
    ) {
      return preset.key;
    }
  }
  return null;
}
