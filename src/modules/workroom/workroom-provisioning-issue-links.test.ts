import { expect, mock, test } from 'bun:test';
import { WorkroomProvisioningController } from './workroom-provisioning.controller';

test('owner may provision canonical issue references, but cannot submit raw issue data', async () => {
  const create = mock(async (_: unknown) => ({ id: 'fixture-project' }));
  const controller = new WorkroomProvisioningController({ get: () => 'true' } as never, {
    workroomProject: { findFirst: async () => null, create },
  } as never);
  const linkedTask = { title: 'Synthetic task', acceptance: 'Verify fixture', issueNumber: 42 };
  const request = {
    title: 'Fixture', outcome: 'Test', sourceUrl: 'https://discord.com/channels/123456789012345678/123456789012345679/123456789012345680',
    tasks: [linkedTask],
  };
  for (const invalid of [request, { ...request, repositoryId: 'owner/repo' },
    { ...request, repositoryId: '1234', tasks: [{ ...linkedTask, issueBody: 'not canonical' }] }]) {
    await expect(controller.provision('fixture-owner', invalid)).rejects.toThrow('Invalid Workroom project');
  }
  expect(create).not.toHaveBeenCalled();
  await expect(controller.provision('fixture-owner', { ...request, repositoryId: '1234' })).resolves.toEqual({ id: 'fixture-project' });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: {
    title: request.title, outcome: request.outcome, sourceUrl: request.sourceUrl, repositoryId: '1234',
    owner: { connect: { id: 'fixture-owner', isDemo: false } }, tasks: { create: [linkedTask] },
  } }));
});
