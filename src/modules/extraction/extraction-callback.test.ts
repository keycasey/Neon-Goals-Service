import { describe, expect, it } from 'bun:test';
import { ValidationPipe } from '@nestjs/common';
import { CallbackDto } from './extraction-callback.dto';

const pipe = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
});
const metadata = { type: 'body', metatype: CallbackDto } as const;
const body = { jobId: 'fixture', result: { success: true, price: 51.77 } };

describe('extraction callback request validation', () => {
  it('accepts terminal worker markers and markerless callbacks', async () => {
    expect(await pipe.transform({ ...body, status: 'complete' }, metadata))
      .toMatchObject(body);
    expect(await pipe.transform({ jobId: 'fixture', status: 'error', result: { success: false } }, metadata))
      .toMatchObject({ status: 'error', result: { success: false } });
    expect(await pipe.transform(body, metadata)).toMatchObject(body);
  });

  it('still rejects invalid states and unknown fields', async () => {
    await expect(pipe.transform({ ...body, status: 'running' }, metadata)).rejects.toThrow();
    await expect(pipe.transform({ ...body, extra: true }, metadata)).rejects.toThrow();
  });
});
