import { describe, expect, it } from 'vitest';
import {
  assertTransitionAllowed,
  isTransitionAllowed,
  occupiesConcurrencySlot,
} from '../../../src/main/orchestrator/state-machine';

describe('orchestrator/state-machine', () => {
  it('counts only running and H1 decision(guardrail) as occupying concurrency slots', () => {
    expect(occupiesConcurrencySlot('running', null)).toBe(true);
    expect(occupiesConcurrencySlot('decision', 'guardrail')).toBe(true);
    expect(occupiesConcurrencySlot('decision', 'decision')).toBe(false);
    expect(occupiesConcurrencySlot('queued', null)).toBe(false);
    expect(occupiesConcurrencySlot('review', null)).toBe(false);
    expect(occupiesConcurrencySlot('blocked', null)).toBe(false);
    expect(occupiesConcurrencySlot('paused', null)).toBe(false);
    expect(occupiesConcurrencySlot('interrupted', null)).toBe(false);
  });

  it('distinguishes ask_decision vs guardrail H1 transitions accurately', () => {
    // ask_decision -> queued / stopped only
    expect(
      isTransitionAllowed('decision', 'queued', { fromInteractionType: 'decision' }),
    ).toBe(true);
    expect(
      isTransitionAllowed('decision', 'running', { fromInteractionType: 'decision' }),
    ).toBe(false);

    // Guardrail permission replies may queue a stage for a clean process restart.
    expect(
      isTransitionAllowed('decision', 'running', { fromInteractionType: 'guardrail' }),
    ).toBe(true);
    expect(
      isTransitionAllowed('decision', 'blocked', { fromInteractionType: 'guardrail' }),
    ).toBe(true);
    expect(
      isTransitionAllowed('decision', 'paused', { fromInteractionType: 'guardrail' }),
    ).toBe(true);
    expect(
      isTransitionAllowed('decision', 'interrupted', { fromInteractionType: 'guardrail' }),
    ).toBe(true);
    expect(
      isTransitionAllowed('decision', 'queued', { fromInteractionType: 'guardrail' }),
    ).toBe(true);
  });

  it('allows valid lifecycle transitions and throws on terminal or illegal transitions', () => {
    expect(() => assertTransitionAllowed('queued', 'running')).not.toThrow();
    expect(() => assertTransitionAllowed('review', 'completed')).not.toThrow();
    expect(() => assertTransitionAllowed('paused', 'queued')).not.toThrow();
    expect(() => assertTransitionAllowed('interrupted', 'queued')).not.toThrow();

    expect(() => assertTransitionAllowed('completed', 'queued')).toThrow();
    expect(() => assertTransitionAllowed('stopped', 'running')).toThrow();
    expect(() => assertTransitionAllowed('queued', 'completed')).toThrow();
  });
});
