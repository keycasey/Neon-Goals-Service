import { describe, expect, mock, test } from 'bun:test';
import { GoalsController } from './goals.controller';
import type { GoalBriefService } from './goal-brief.service';
import { goalBriefSchema, parseGeneratedBrief, sanitizeBriefSource } from './goal-brief.service';

describe('generated goal briefs', () => {
  test('validates concise display fields and excludes additional instructions', () => {
    expect(parseGeneratedBrief('{"title":"Set up a private board","summary":"Verify GitHub sign-in."}')).toEqual({
      title: 'Set up a private board', summary: 'Verify GitHub sign-in.',
    });
    expect(parseGeneratedBrief('{"title":"Test","summary":"Test","status":"complete"}')).toBeNull();
    expect(parseGeneratedBrief('{"title":"Test","summary":"Email me at fake@example.test"}')).toBeNull();
    expect(parseGeneratedBrief('{"title":"Test","summary":"Visit https://example.test/"}')).toBeNull();
    expect(parseGeneratedBrief('not json')).toBeNull();
    expect(goalBriefSchema.safeParse({ title: 'a'.repeat(91), summary: 'x' }).success).toBe(false);
  });

  test('an agent cannot edit or reset a human override', async () => {
    const setOverride = mock(async () => ({ briefOverride: null }));
    const controller = new GoalsController(null as never, null as never, { setOverride } as unknown as GoalBriefService);
    await expect(controller.editBrief('goal', 'owner', true, { brief: null })).rejects.toThrow('Only the account owner');
    await expect(controller.editBrief('goal', 'owner', false, { brief: { title: '', summary: 'x' } })).rejects.toThrow('Provide a short title');
    expect(setOverride).not.toHaveBeenCalled();
    await expect(controller.editBrief('goal', 'owner', undefined, { brief: null })).resolves.toEqual({ briefOverride: null });
    expect(setOverride).toHaveBeenCalledWith('goal', 'owner', null);
  });

  test('decouples sensitive-looking values from the limited generation input', () => {
    const source = 'https://example.test/?key=synthetic\nfixture@example.test\nAPI key: synthetic\nBearer fake\n' + 'x'.repeat(7000);
    const clean = sanitizeBriefSource(source);
    expect(clean).not.toMatch(/synthetic|@example|Bearer fake|https:/);
    expect(clean).toHaveLength(6000);
  });
});
