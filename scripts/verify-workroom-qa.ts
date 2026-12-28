import { strict as assert } from 'node:assert';
import { PrismaClient } from '@prisma/client';
import { websiteAnswer } from '../docs/workroom/decision-fixtures';
import type { WorkroomBoard } from '../src/modules/decisions/workroom.contract';

const base = 'http://127.0.0.1:3001/api';
const origin = 'http://127.0.0.1:5279';
async function call(path: string, status: number, token?: string, body?: unknown) {
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(response.status, status, path);
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  return response.json();
}
async function main() {
  const dbUrl = new URL(process.env.DATABASE_URL ?? '');
  assert.equal(dbUrl.hostname, '127.0.0.1');
  assert.equal(dbUrl.pathname, '/neon_board_qa');
  const login = async (id: string) => {
    const result = await call('/auth/login', 201, undefined, { email: id + '@example.test', password: process.env.NEON_QA_PASSWORD });
    assert.ok(result.access_token);
    return result.access_token;
  };
  const [owner, other] = [await login('neon-qa-owner'), await login('neon-qa-other')];
  const request = '/decision-requests/website-homepage';
  await call('/workroom/board', 401);
  const board: WorkroomBoard = await call('/workroom/board', 200, owner);
  const privateBoard: WorkroomBoard = await call('/workroom/board', 200, other);
  assert.deepEqual(privateBoard.items.map(item => item.id), ['qa-other-work']);
  assert.equal(privateBoard.workers[0].assignedUnfinishedPoints, 99);
  assert.equal(privateBoard.workers[0].capacityPoints, 20);
  assert.equal(board.items.length, 6);
  assert.deepEqual(board.workers.map(worker => [worker.workerId, worker.assignedUnfinishedPoints, worker.capacityPoints]),
    [['neon-build', 10, 20], ['neon-design', 8, 16]]);
  assert.deepEqual(board.items.filter(i => i.status === 'blocked').map(i => i.id),
    ['build-homepage', 'design-homepage', 'qa-peer-wait']);
  await call(request, 404, other);
  await call(request + '/answer', 404, other, websiteAnswer);
  await call('/decision-requests/website-homepage-obsolete/answer', 409, owner, websiteAnswer);
  await call(request + '/answer', 409, owner, { ...websiteAnswer, version: 2 });
  const replies = await Promise.all([call(request + '/answer', 200, owner, websiteAnswer), call(request + '/answer', 200, owner, websiteAnswer)]);
  assert.deepEqual(replies[0], replies[1]);
  await call(request + '/answer', 409, owner, { ...websiteAnswer, idempotencyKey: 'different' });
  const after: WorkroomBoard = await call('/workroom/board', 200, owner);
  assert.deepEqual(after.items, board.items.map(item => ['build-homepage', 'design-homepage'].includes(item.id) ? { ...item, status: 'ready' } : item));
  assert.deepEqual(after.workers, board.workers);
  const db = new PrismaClient();
  try {
    assert.equal(await db.decisionNotification.count({ where: { requestId: 'website-homepage' } }), 1);
    assert.equal((await db.goal.findUniqueOrThrow({ where: { id: 'launch-a-website' } })).status, 'active');
  } finally {
    await db.$disconnect();
  }
  console.log('PASS: real login, CORS, owner isolation, capacity, stale/superseded denial, concurrent replay, outbox and hold release');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
