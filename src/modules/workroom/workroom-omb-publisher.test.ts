import { expect, mock, test } from 'bun:test';
import { createProtectedWorkroomOmbPublisher } from './workroom-omb-publisher';

const ref = '66c3dd91-a7d8-4a00-a5a4-b26c66f347c0';
const command = {
  board_id: 'board-approved',
  title: 'Synthetic maintenance verification',
  body: 'Reference: ' + ref,
  task: true,
  for: 'worker-approved',
  idempotency_key: 'workroom-' + ref,
} as const;

test('publisher rejects a different board or assignee before loading credentials', async () => {
  const loadBearer = mock(async () => { throw new Error('credential loader should not run'); });
  const publisher = createProtectedWorkroomOmbPublisher({
    origin: 'https://omb.invalid',
    boardId: 'board-approved',
    publisherId: 'publisher-approved',
    assigneeId: 'worker-approved',
    loadBearer,
  });
  for (const override of [{ for: 'worker-unrelated' }, { for: '' }, { board_id: 'board-unrelated' }]) {
    await expect(publisher.startThread({ ...command, ...override }, AbortSignal.timeout(500)))
      .rejects.toThrow('Invalid synthetic OMB task');
  }
  expect(loadBearer).not.toHaveBeenCalled();
  await expect(publisher.startThread(command, AbortSignal.timeout(500)))
    .rejects.toThrow('credential loader should not run');
  expect(loadBearer).toHaveBeenCalledTimes(1);
});

test('publisher rejects noncanonical references and freeform discovery text before loading credentials', async () => {
  const loadBearer = mock(async () => { throw new Error('credential loader should not run'); });
  const publisher = createProtectedWorkroomOmbPublisher({
    origin: 'https://omb.invalid',
    boardId: 'board-approved',
    publisherId: 'publisher-approved',
    assigneeId: 'worker-approved',
    loadBearer,
  });
  const malformed = 'a'.repeat(36);
  for (const override of [
    { idempotency_key: 'workroom-' + malformed, body: 'Reference: ' + malformed },
    { body: command.body + '\nprivate fixture text' },
    { title: 'Private fixture title' },
    { task: 'true' as unknown as true },
  ]) {
    await expect(publisher.startThread({ ...command, ...override }, AbortSignal.timeout(500)))
      .rejects.toThrow('Invalid synthetic OMB task');
  }
  expect(loadBearer).not.toHaveBeenCalled();
});
