import type { RequirementCardDto, RequirementChip } from '@shared/domain';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { StatusPill } from '@renderer/components/ui/StatusPill';
import { resolveRequirementChipDisplay } from '@renderer/utils/ux-helpers';

interface RequirementChipsCardProps {
  chips: RequirementChip[];
  liveRequirementsById?: ReadonlyMap<number, RequirementCardDto>;
  compact?: boolean;
  onOpenRequirement: (reqId: number, stageId?: string | null) => void;
}

/** CARD-01: Requirement chip cards embedded under Router messages. No inputs allowed (D61). */
export function RequirementChipsCard({
  chips,
  liveRequirementsById,
  compact = false,
  onOpenRequirement,
}: RequirementChipsCardProps) {
  if (chips.length === 0) return null;

  return (
    <div data-testid="card-01-chips" className="flex flex-wrap gap-2">
      {chips.map((chip) => {
        const live = liveRequirementsById?.get(chip.requirementId);
        const resolved = resolveRequirementChipDisplay(chip, live);
        return (
          <button
            key={`${resolved.requirementId}-${chip.stageId ?? resolved.roleName}`}
            type="button"
            data-testid={`req-chip-${resolved.requirementId}`}
            onClick={() =>
              onOpenRequirement(resolved.requirementId, chip.stageId ?? live?.currentStageId ?? null)
            }
            className={`inline-flex items-center gap-2 rounded-[0.45rem] bg-bg-elevated border border-border-strong hover:border-brand-primary font-medium text-text-primary cursor-pointer transition-colors ${
              compact ? 'px-2 py-1 text-[0.76rem]' : 'px-2.5 py-1.5 text-[0.82rem]'
            }`}
          >
            <span className="mono font-bold text-brand-primary">#{resolved.requirementId}</span>
            <span className="max-w-[14rem] truncate">{resolved.title}</span>
            <RoleBadge roleName={resolved.roleName} assignee={resolved.assignee} />
            <StatusPill
              status={resolved.status}
              reviewKind={resolved.reviewKind}
              pendingInteractionType={resolved.pendingInteractionType}
              labelOverride={resolved.labelOverride}
            />
          </button>
        );
      })}
    </div>
  );
}
