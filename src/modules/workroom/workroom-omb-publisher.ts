import { z } from 'zod';
import type { Publisher } from './workroom-github-dispatch';

type PublisherConfig = Readonly<{
  origin: string;
  boardId: string;
  publisherId: string;
  assigneeId: string;
  // Must be provided by a protected host-only credential consumer at runtime.
  loadBearer: (signal: AbortSignal) => Promise<string>;
}>;

const identity = z.object({
  principal: z.object({ id: z.string(), kind: z.literal('agent'), scope: z.object({
    boards: z.array(z.string()).length(1), can: z.array(z.string()),
    profile: z.null(), expires_at: z.string(),
  }) }),
});
const privateBoard = z.object({
  id: z.string(), visibility: z.literal('private'), is_personal: z.literal(false),
  my_access: z.literal('member'), my_role: z.literal('contributor'),
});

const taskKey = /^workroom-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function createPublisher(config: PublisherConfig, localFixture: boolean): Publisher {
  const endpoint = new URL(config.origin);
  const origin = endpoint.origin;
  const protocolAllowed = localFixture ? endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1'
    : endpoint.protocol === 'https:';
  if (!protocolAllowed || endpoint.pathname !== '/' || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash || !/^[a-zA-Z0-9_-]{1,160}$/.test(config.boardId)
    || !config.publisherId || !config.assigneeId) throw new Error('Invalid Workroom OMB publisher configuration');

  const { boardId, publisherId, assigneeId, loadBearer } = config;
  const path = '/api/boards/' + boardId;
  return {
    async startThread(command, signal) {
      if (command.board_id !== boardId || command.task !== true
        || !taskKey.test(command.idempotency_key)
        || command.body !== 'Reference: ' + command.idempotency_key.slice(9)
        || command.title !== 'Synthetic maintenance verification' || command.for !== assigneeId) {
        throw new Error('Invalid synthetic OMB task');
      }
      const bearer = await loadBearer(signal);
      if (!bearer || !/^[A-Za-z0-9_-]{16,512}$/.test(bearer)) throw new Error('Missing protected OMB credential');
      const request = async (urlPath: string, body?: unknown): Promise<unknown> => {
        const response = await fetch(origin + urlPath, {
          method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
          headers: { Authorization: 'Bearer ' + bearer, Accept: 'application/json',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('OMB request not accepted');
        }
        return response.json();
      };

      const who = identity.safeParse(await request('/api/me'));
      if (!who.success || who.data.principal.id !== publisherId) throw new Error('Unexpected OMB publisher');
      const scope = who.data.principal.scope;
      if (scope.boards[0] !== boardId || !scope.can.includes('read') || !scope.can.includes('post')
        || !(Date.parse(scope.expires_at) > Date.now())) throw new Error('OMB token is not scoped to the pinned board');
      const board = privateBoard.safeParse(await request(path));
      if (!board.success || board.data.id !== boardId) throw new Error('Pinned OMB board is not a private shared board');

      return { instance: origin, result: await request(path + '/threads', {
        title: command.title, body: command.body, task: true, for: command.for, idempotency_key: command.idempotency_key,
      }) };
    },
  };
}

export function createProtectedWorkroomOmbPublisher(config: PublisherConfig): Publisher {
  return createPublisher(config, false);
}

// Explicit fixture constructor; never select it from live runtime config.
export function createLoopbackWorkroomOmbPublisherFixture(config: PublisherConfig): Publisher {
  return createPublisher(config, true);
}
