import { lstat, realpath } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { dirname, isAbsolute, normalize } from 'node:path';
import type { z } from 'zod/v4';

const maxFrame = 8192;

export function boundedChannel(socket: Socket, deadlineMs: number) {
  const timer = setTimeout(() => socket.destroy(), deadlineMs);
  timer.unref();
  const iterator = socket[Symbol.asyncIterator]();
  let trailing = Buffer.alloc(0);
  socket.once('close', () => clearTimeout(timer));
  function assertOpen() {
    if (socket.destroyed || socket.readableEnded || !socket.writable) {
      throw new Error('Private Workroom channel ended');
    }
  }
  async function receive(schema: z.ZodType): Promise<unknown> {
    for (;;) {
      const newline = trailing.indexOf(10);
      if (newline >= 0) {
        if (newline > maxFrame) throw new Error('Oversized Workroom frame');
        const first = trailing.subarray(0, newline);
        trailing = trailing.subarray(newline + 1);
        return schema.parse(JSON.parse(first.toString('utf8')));
      }
      if (trailing.length > maxFrame) throw new Error('Oversized Workroom frame');
      const next = await iterator.next();
      if (next.done) throw new Error('Incomplete Workroom frame');
      const chunk = Buffer.from(next.value);
      if (trailing.length + chunk.length > maxFrame * 2) throw new Error('Oversized Workroom exchange');
      trailing = Buffer.concat([trailing, chunk]);
    }
  }
  return {
    assertOpen,
    assertNoPendingFrame() {
      if (trailing.length !== 0 || socket.readableLength !== 0) {
        throw new Error('Unexpected Workroom frame');
      }
    },
    async read<T>(schema: z.ZodType<T>): Promise<T> {
      return await receive(schema) as T;
    },
    async write(frame: unknown) {
      assertOpen();
      const message = JSON.stringify(frame);
      if (Buffer.byteLength(message) > maxFrame) throw new Error('Oversized Workroom frame');
      await new Promise<void>((resolve, reject) => socket.write(message + '\n', error => error ? reject(error) : resolve()));
    },
  };
}

export async function assertPrivateDirectory(socketPath: string) {
  if (!isAbsolute(socketPath) || normalize(socketPath) !== socketPath || Buffer.byteLength(socketPath) > 103) {
    throw new Error('Invalid private Workroom socket path');
  }
  const directory = dirname(socketPath);
  const info = await lstat(directory);
  if (await realpath(directory) !== directory || !info.isDirectory() || info.uid !== process.getuid?.()
    || (info.mode & 0o777) !== 0o700) throw new Error('Invalid private Workroom socket directory');
}

export function checkDeadline(deadlineMs: number) {
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 12_000) {
    throw new Error('Invalid private Workroom deadline');
  }
}
