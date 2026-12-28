import { expect, test } from 'bun:test';
import { chmod, link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWorkroomPrivateClaimServingConfig } from './workroom-private-claim-serving-config';

test('protected claim config is absent-by-default and accepts only a private exact policy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'neon-claim-config-'));
  const path = join(root, 'serving.json');
  const expected = {
    version: 1, socketPath: join(root, 'claim.sock'), ombSocketPath: join(root, 'omb.sock'),
    lookupSocketPath: join(root, 'lookup.sock'), comparisonKey: 'ab'.repeat(32),
    policy: {
      guildId: '100000000000000001', parentId: '100000000000000002', conversationId: '100000000000000003',
      senderId: '100000000000000004', accountId: 'fixture', issuer: 'fixture', subject: 'worker',
      projectId: 'project', syntheticTaskId: 'task',
      route: { instance: 'instance', boardId: 'board', publisherId: 'publisher', assigneeId: 'worker' },
    },
  };
  const write = (value: unknown) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
  const rejects = () => expect(readWorkroomPrivateClaimServingConfig(path)).rejects.toThrow(
    'Protected Workroom claim configuration unavailable',
  );
  try {
    expect(await readWorkroomPrivateClaimServingConfig(path)).toBeUndefined();
    await write(expected);
    const loaded = await readWorkroomPrivateClaimServingConfig(path);
    expect(loaded?.policy).toEqual(expected.policy);
    expect(loaded?.comparisonKey).toEqual(Buffer.from(expected.comparisonKey, 'hex'));
    expect(Object.isFrozen(loaded?.policy.route)).toBe(true);
    await write({ ...expected, ombSocketPath: expected.lookupSocketPath });
    await rejects();
    await write({ ...expected, policy: { ...expected.policy, conversationId: expected.policy.guildId } });
    await rejects();
    await write({ ...expected, comparisonKey: 'invalid-key' });
    await rejects();
    await write({ ...expected, policy: { ...expected.policy, ownerId: 'raw-fixture-owner' } });
    await rejects();
    await write({ ...expected, canUpdateTasks: true });
    await rejects();
    await write('x'.repeat(4097));
    await rejects();
    await write(expected);
    await chmod(path, 0o640);
    await rejects();
    await chmod(path, 0o600);
    await chmod(root, 0o750);
    await rejects();
    await chmod(root, 0o700);
    const alias = join(root, 'alias.json');
    await link(path, alias);
    await rejects();
    await rm(alias);
    await symlink(path, alias);
    await expect(readWorkroomPrivateClaimServingConfig(alias)).rejects.toThrow('configuration unavailable');
  } finally { await rm(root, { recursive: true, force: true }); }
});
