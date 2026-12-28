import { expect, it, mock } from 'bun:test';
import { WorkroomProjectsController } from './workroom-projects.controller';

function fixture(enabled: boolean) {
  const findMany = mock(async (_input: unknown) => []);
  return {
    findMany,
    controller: new WorkroomProjectsController(
      { get: () => String(enabled) } as never,
      { workroomProject: { findMany } } as never,
    ),
  };
}

it('refuses to query when disabled or missing a verified identity', async () => {
  for (const [enabled, user] of [[false, 'user-1'], [true, '']] as const) {
    const { controller, findMany } = fixture(enabled);
    await expect(controller.list(user)).rejects.toThrow('Not Found');
    expect(findMany).not.toHaveBeenCalled();
  }
});

it('scopes reads by verified user and excludes demo projects and owner fields', async () => {
  const { controller, findMany } = fixture(true);
  await expect(controller.list('user-1')).resolves.toEqual([]);
  expect(findMany).toHaveBeenCalledWith({
    where: { ownerId: 'user-1', owner: { isDemo: false } },
    select: {
      id: true, title: true, outcome: true, repositoryId: true, sourceUrl: true,
      tasks: { select: { id: true, title: true, acceptance: true, issueNumber: true, state: true } },
    },
    orderBy: { id: 'asc' },
  });
});
