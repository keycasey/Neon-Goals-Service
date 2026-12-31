import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import type { Destination } from './team-connector-issue';

const protocol = 'neon-team-grant-v1';
const failure = () => new Error('Team connector delivery unavailable');

// Only a host-owned channel with independently verified peer and pinned destination.
// No address, credential path, or peer assertion is accepted from a tool call.
export function teamConnectorDelivery(channel: Socket, assertCurrent: (route: Readonly<Destination>) => boolean) {
  let consumed = false;
  return async (route: Readonly<Destination>, token: string): Promise<Readonly<Destination>> => {
    if (consumed) throw failure();
    consumed = true;
    try {
      if (!/^ngteam_[A-Za-z0-9_-]{43}$/.test(token) || channel.connecting || channel.destroyed ||
          !channel.readable || !channel.writable || channel.readableLength || channel.bytesWritten ||
          channel.bytesRead || channel.readableEncoding || channel.readableFlowing === true) throw failure();
      const nonce = randomUUID();
      const request = Buffer.from(JSON.stringify({ protocol, nonce, route, token }) + '\n');
      const expected = Buffer.from(JSON.stringify({ protocol, nonce, route, stored: true }) + '\n');
      if (request.length > 8192) throw failure();
      try {
        if (assertCurrent(route) !== true) throw failure();
        await new Promise<void>((resolve, reject) => {
          let offset = 0;
          const finish = (ok: boolean) => {
            clearTimeout(timer);
            channel.off('data', receive);
            channel.off('end', end);
            channel.off('close', close);
            channel.off('error', close);
            if (ok) resolve(); else reject(failure());
          };
          const close = () => finish(false);
          const end = () => finish(offset === expected.length);
          const receive = (data: Buffer) => {
            if (!Buffer.isBuffer(data) || data.length > expected.length - offset ||
                !expected.subarray(offset, offset + data.length).equals(data)) return close();
            offset += data.length;
          };
          const timer = setTimeout(close, 5000);
          channel.once('error', close).once('close', close).once('end', end).on('data', receive);
          channel.write(request);
          channel.resume();
        });
        if (assertCurrent(route) !== true) throw failure();
        return route;
      } finally {
        channel.destroy();
        request.fill(0);
      }
    } catch {
      channel.destroy();
      throw failure();
    }
  };
}
