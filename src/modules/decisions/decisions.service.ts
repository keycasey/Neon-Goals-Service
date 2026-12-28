import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../../config/prisma.service';
import type { DecisionRequest, DecisionWorkItem, SubmitDecisionAnswer } from './decision.contract';

const shortText = z.string().trim().min(1).max(200);
const option = z.strictObject({ id: shortText, label: shortText });
const requestContent = z.strictObject({
  requester: z.strictObject({
    workerId: shortText,
    displayName: shortText,
    portraitUrl: z.url({ protocol: /^https?$/ }).nullable(),
  }),
  prompt: z.string().trim().min(1).max(2000),
  reason: z.string().trim().min(1).max(4000),
  options: z.array(option).min(2).max(20).refine(options => new Set(options.map(o => o.id)).size === options.length),
});
const workIds = z.array(shortText).min(1).max(100).refine(ids => new Set(ids).size === ids.length);
export const answerInput = z.strictObject({
  version: z.number().int().min(1).max(2147483647),
  optionId: shortText,
  idempotencyKey: z.string().min(1).max(200).regex(/^[\x21-\x7e]+$/),
});

const include = {
  work: {
    orderBy: { itemId: 'asc' },
    include: { item: { include: { requests: {
      where: { request: { status: 'pending' } }, take: 1, select: { requestId: true },
    } } } },
  },
} satisfies Prisma.DecisionRequestInclude;
type Row = Prisma.DecisionRequestGetPayload<{ include: typeof include }>;
const toWire = (row: Row): DecisionRequest => {
  const base = {
    id: row.id, goalId: row.goalId, version: row.version,
    requester: { workerId: row.workerId, displayName: row.displayName, portraitUrl: row.portraitUrl },
    prompt: row.prompt, reason: row.reason, options: z.array(option).parse(row.options),
    affectedWork: row.work.map(({ item }): DecisionWorkItem => ({
      id: item.id, title: item.title,
      status: item.status !== 'completed' && item.requests.length ? 'blocked' : item.status,
    })),
    createdAt: row.createdAt.toISOString(),
  };
  if (row.status === 'answered' && row.answeredAt && row.answerOptionId) {
    return { ...base, status: 'answered', answer: { optionId: row.answerOptionId, answeredAt: row.answeredAt.toISOString() }, supersededById: null };
  }
  if (row.status === 'superseded' && row.supersededById) {
    return { ...base, status: 'superseded', answer: null, supersededById: row.supersededById };
  }
  if (row.status !== 'pending') throw new Error('Invalid terminal decision state');
  return { ...base, status: 'pending', answer: null, supersededById: null };
};

function contentData(content: z.input<typeof requestContent>) {
  const parsed = requestContent.safeParse(content);
  if (!parsed.success) throw new BadRequestException('Invalid decision content');
  const { requester, ...fields } = parsed.data;
  return { ...requester, ...fields };
}

@Injectable()
export class DecisionsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async list(userId: string, goalId?: string) {
    const rows = await this.prisma.decisionRequest.findMany({
      where: { userId, goalId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], include,
    });
    return rows.map(toWire);
  }

  private async owned(db: Prisma.TransactionClient, userId: string, id: string) {
    const row = await db.decisionRequest.findFirst({ where: { id, userId }, include });
    if (!row) throw new NotFoundException('Decision request not found');
    return row;
  }

  async get(userId: string, id: string) {
    return toWire(await this.owned(this.prisma, userId, id));
  }

  /** Trusted producer only. Resolve owner and worker attribution before calling. */
  async create(userId: string, goalId: string, itemIds: string[], content: z.input<typeof requestContent>) {
    const ids = workIds.safeParse(itemIds);
    if (!ids.success) throw new BadRequestException('Invalid affected work IDs');
    const data = contentData(content);
    return this.prisma.$transaction(async tx => {
      const goal = await tx.goal.findFirst({ where: { id: goalId, userId }, select: { id: true } });
      if (!goal) throw new NotFoundException('Goal not found');
      const count = await tx.decisionWorkItem.count({ where: { goalId, id: { in: ids.data } } });
      if (count !== ids.data.length) throw new NotFoundException('Affected work not found');
      const row = await tx.decisionRequest.create({
        data: { ...data, userId, goalId, work: { create: ids.data.map(itemId => ({ itemId })) } },
        include,
      });
      return toWire(row);
    });
  }

  async answer(userId: string, id: string, input: SubmitDecisionAnswer) {
    const parsed = answerInput.safeParse(input);
    if (!parsed.success) throw new BadRequestException('Invalid decision answer');
    const { version, optionId, idempotencyKey } = parsed.data;
    return this.prisma.$transaction(async tx => {
      const row = await this.owned(tx, userId, id);
      const replay = (current: Row) => {
        if (current.status === 'answered' && current.version === version + 1 &&
            current.answerKey === idempotencyKey && current.answerOptionId === optionId) return toWire(current);
        throw new ConflictException('Decision request changed or is no longer pending');
      };
      if (row.status !== 'pending' || row.version !== version) return replay(row);
      if (!z.array(option).parse(row.options).some(choice => choice.id === optionId)) {
        throw new BadRequestException('Unknown decision option');
      }
      const result = await tx.decisionRequest.updateMany({
        where: { id, userId, version, status: 'pending' },
        data: { status: 'answered', version: { increment: 1 }, answeredAt: new Date(), answerOptionId: optionId, answerKey: idempotencyKey },
      });
      if (!result.count) return replay(await this.owned(tx, userId, id));
      await tx.decisionNotification.create({ data: { requestId: id, workerId: row.workerId, optionId, version: version + 1 } });
      return toWire(await this.owned(tx, userId, id));
    });
  }

  /** Replace rather than mutating a decision the owner might already be reviewing. */
  async supersede(userId: string, id: string, version: number, content: z.input<typeof requestContent>) {
    const data = contentData(content);
    return this.prisma.$transaction(async tx => {
      const row = await this.owned(tx, userId, id);
      if (row.status !== 'pending' || row.version !== version) throw new ConflictException('Decision request changed or is no longer pending');
      const replacement = await tx.decisionRequest.create({
        data: { ...data, userId, goalId: row.goalId, work: { create: row.work.map(({ itemId }) => ({ itemId })) } },
        include,
      });
      const result = await tx.decisionRequest.updateMany({
        where: { id, userId, version, status: 'pending' },
        data: { status: 'superseded', version: { increment: 1 }, supersededById: replacement.id },
      });
      if (!result.count) throw new ConflictException('Decision request changed or is no longer pending');
      return toWire(replacement);
    });
  }
}
