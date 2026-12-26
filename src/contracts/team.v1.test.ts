import { expect, test } from 'bun:test';
import { ombWorkersV1, parseTeamV1, teamV1 } from './team.v1';

const worker = { id: 'p_demo', displayName: 'Neon', avatarUrl: 'https://assets.example/neon-v1.png' };
const example = { discord: { state: 'unlinked' }, omb: { state: 'connected', issuer: 'https://omb.example', workers: [worker] } };

test('accepts OMB alone and keeps display-name collisions separate', () => {
  expect(parseTeamV1(example, 'https://assets.example')).toEqual(example);
  expect(ombWorkersV1.parse({ workers: [worker, { ...worker, id: 'p_other' }] }).workers).toHaveLength(2);
});
test('rejects incomplete art, route labels, duplicate IDs, and workers in an error state', () => {
  for (const rows of [[{ ...worker, avatarUrl: undefined }], [{ ...worker, avatarUrl: 'not a URL' }], [{ ...worker, displayName: 'Discord 123456789' }], [worker, worker]]) {
    expect(ombWorkersV1.safeParse({ workers: rows }).success).toBe(false);
  }
  expect(teamV1.safeParse({ ...example, omb: { state: 'unavailable', workers: [worker] } }).success).toBe(false);
  expect(() => parseTeamV1(example, 'https://other.example')).toThrow('Unapproved');
});
