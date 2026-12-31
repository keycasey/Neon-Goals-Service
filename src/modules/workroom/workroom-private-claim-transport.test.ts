import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkroomPrivateClaimClient } from './workroom-private-claim-transport';

test('uses a private socket across processes and denies loss of the originating run', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wc-'));
  const socketPath = join(directory, 'claim.sock');
  const worker = Bun.spawn([process.execPath, '-e', `
    import { startWorkroomPrivateClaimListener } from "./src/modules/workroom/workroom-private-claim-transport";
    const server = await startWorkroomPrivateClaimListener({
      socketPath: process.env.FIXTURE_SOCKET,
      canClaim: async scope => scope.grantId === "expected-grant",
      claim: async (scope, input, checkAtDispatch) => {
        if (scope.grantId !== "expected-grant" || input.taskId !== "fixture-task") return null;
        const fence = await checkAtDispatch();
        fence();
        return { projectId:scope.projectId,id:input.taskId,title:"Fixture",state:"pending",
          assigneeId:null,revision:input.expectedRevision,leaseToken:"never-export-this" };
      },
    });
    console.log("ready");
    process.on("SIGTERM", async () => { await server.close(); process.exit(0); });
  `], { cwd: process.cwd(), env: { ...process.env, FIXTURE_SOCKET: socketPath }, stdout: 'pipe', stderr: 'inherit' });
  try {
    const reader = worker.stdout.getReader();
    const ready = await Promise.race([
      reader.read().then(result => new TextDecoder().decode(result.value).trim()),
      Bun.sleep(1500).then(() => 'timeout'),
    ]);
    expect(ready).toBe('ready');
    reader.releaseLock();
    expect((await lstat(socketPath)).mode & 0o777).toBe(0o600);
    const client = createWorkroomPrivateClaimClient(socketPath, 1500);
    const scope = {
      guildId: '100000000000000001', parentId: '100000000000000002',
      conversationId: '100000000000000003', senderId: '100000000000000004',
      accountId: 'default', runId: randomUUID(), capability: 'neon-workroom' as const,
      issuer: 'test', subject: 'test', projectId: 'fixture-project', grantId: 'expected-grant',
    };
    const input = { taskId: 'fixture-task', expectedRevision: randomUUID() };
    expect(await client.canClaim(scope, () => {})).toBe(true);
    expect(await client.canClaim({ ...scope, grantId: 'wrong' }, () => {})).toBe(false);
    expect(await client.claim(scope, { ...input, taskId: 'wrong' }, () => {})).toBeNull();
    const outcome = await client.claim(scope, input, () => {});
    expect(outcome).toMatchObject({ id: input.taskId, revision: input.expectedRevision });
    expect(outcome).not.toHaveProperty('leaseToken');
    let checks = 0;
    expect(await client.claim(scope, input, () => {
      if (++checks >= 3) throw new Error('Origin departed');
    })).toBeNull();
    expect(checks).toBe(3);
    await chmod(socketPath, 0o666);
    expect(await client.canClaim(scope, () => {})).toBe(false);
  } finally {
    worker.kill('SIGTERM');
    await worker.exited;
    await rm(directory, { recursive: true, force: true });
  }
});
