import type { IncomingMessage, ServerResponse } from 'node:http';
import { dispatchSyntheticGithubRequest } from './workroom-github-dispatch';

export const SYNTHETIC_GITHUB_WEBHOOK_PATH = '/api/workroom/hooks/github/synthetic';
const BODY_DEADLINE_MS = 2000;

function finish(req: IncomingMessage, res: ServerResponse, status: number) {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Cache-Control', 'no-store');
  if (!req.complete || !req.readableEnded) res.setHeader('Connection', 'close');
  res.end();
}

// A listener belongs to an explicit, trusted host configuration; this
// module must not be mounted by the normal Workroom AppModule.
export function createSyntheticGithubWebhookHandler(
  deps: Parameters<typeof dispatchSyntheticGithubRequest>[1],
) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.url !== SYNTHETIC_GITHUB_WEBHOOK_PATH) return finish(req, res, 404);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return finish(req, res, 405);
    }

    const timer = setTimeout(() => req.destroy(), BODY_DEADLINE_MS);
    async function* body(): AsyncGenerator<Uint8Array> {
      try {
        // Let the handler return 413 and close the connection on an early
        // stop, rather than the iterator tearing down the socket first.
        for await (const chunk of req.iterator({ destroyOnReturn: false })) yield chunk;
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      const result = await dispatchSyntheticGithubRequest({ rawHeaders: req.rawHeaders, body: body() }, deps);
      switch (result.disposition) {
        case 'accepted': return finish(req, res, 202);
        case 'ignored': return finish(req, res, 204);
        case 'unauthorized': return finish(req, res, 401);
        case 'too-large': return finish(req, res, 413);
        case 'invalid-json':
        case 'invalid-transport': return finish(req, res, 400);
        case 'review': return finish(req, res, 409);
        default: return finish(req, res, 503);
      }
    } catch {
      return finish(req, res, 503);
    } finally {
      clearTimeout(timer);
    }
  };
}
