import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { GoalStatus, GoalType, Prisma } from '@prisma/client';
import { PrismaService } from '../../../config/prisma.service';
import { GoalActor, TeamGoalAccess, goalScope } from './team-goal-access';
import { mapCanonicalGoal, mapGoalSummary } from './goal-contract.mapper';
import {
  CreateGoalInput,
  GoalResult,
  MutationResult,
  McpWritableGoalStatus,
  UpdateGoalInput,
} from './goal-contract.types';

const goalInclude = {
  itemData: true,
  financeData: true,
  actionData: { include: { tasks: { orderBy: { createdAt: 'asc' as const } } } },
  groupData: true,
  parentGoal: true,
  subgoals: { orderBy: { updatedAt: 'desc' as const } },
} satisfies Prisma.GoalInclude;

function includeFor(actor: GoalActor) : Prisma.GoalInclude {
  return typeof actor === 'string' ? goalInclude : {
    ...goalInclude,
    subgoals: { ...goalInclude.subgoals, where: goalScope(actor) },
  };
}

type Tx = Prisma.TransactionClient;
type MutationPayload = Omit<MutationResult, 'applied'>;

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, stable(item)]),
    );
  }
  return value;
}

export function hashMutationInput(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function money(value: unknown, name: string) {
  if (!value || typeof value !== 'object') {
    throw new BadRequestException(`${name} is required`);
  }
  const amountMinor = (value as any).amountMinor;
  const currency = (value as any).currency;
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
    throw new BadRequestException(`${name}.amountMinor must be a non-negative integer`);
  }
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new BadRequestException(`${name}.currency must be a three-letter uppercase code`);
  }
  return { amount: amountMinor / 100, currency };
}

@Injectable()
export class GoalApplicationService {
  constructor(private readonly prisma: PrismaService) {}

  async listGoals(
    actor: GoalActor,
    filters: {
      type?: GoalType;
      status?: GoalStatus;
      updatedAfter?: string;
      limit?: number;
      cursor?: string;
    },
  ) {
    const limit = Math.min(Math.max(filters.limit ?? 25, 1), 50);
    const where: Prisma.GoalWhereInput = goalScope(actor);
    if (filters.type) where.type = filters.type;
    if (filters.status) where.status = filters.status;
    if (filters.updatedAfter) where.updatedAt = { gt: new Date(filters.updatedAfter) };

    let cursor: { updatedAt: string; id: string } | undefined;
    if (filters.cursor) {
      try {
        cursor = JSON.parse(Buffer.from(filters.cursor, 'base64url').toString('utf8'));
      } catch {
        throw new BadRequestException('Invalid cursor');
      }
      if (
        !cursor ||
        typeof cursor.updatedAt !== 'string' ||
        typeof cursor.id !== 'string' ||
        !cursor.id ||
        Number.isNaN(Date.parse(cursor.updatedAt))
      ) {
        throw new BadRequestException('Invalid cursor');
      }
      const before = new Date(cursor.updatedAt);
      where.AND = [
        {
          OR: [
            { updatedAt: { lt: before } },
            { updatedAt: before, id: { lt: cursor.id } },
          ],
        },
      ];
    }

    const rows = await this.prisma.goal.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const selected = rows.slice(0, limit);
    const last = selected[selected.length - 1];

    return {
      schemaVersion: '1' as const,
      goals: selected.map(goal => typeof actor === 'string' ? mapGoalSummary(goal) :
        { ...mapGoalSummary(goal), assignedMemberId: goal.mcpAssigneeId }),
      nextCursor:
        hasMore && last
          ? Buffer.from(
              JSON.stringify({ updatedAt: last.updatedAt.toISOString(), id: last.id }),
            ).toString('base64url')
          : null,
    };
  }

  async getGoal(actor: GoalActor, goalId: string): Promise<GoalResult> {
    const goal = await this.prisma.goal.findFirst({
      where: { id: goalId, ...goalScope(actor) },
      include: includeFor(actor),
    });
    if (!goal) throw new NotFoundException('Goal not found');
    return { schemaVersion: '1', goal: this.mapScoped(goal, actor) };
  }

  async createGoal(actor: GoalActor, input: CreateGoalInput): Promise<MutationResult> {
    return this.withIdempotency(actor, 'create_goal', input.clientRequestId, input, async (tx) => {
      await this.validateParent(tx, actor, input.parentGoalId);
      const common = {
        userId: typeof actor === 'string' ? actor : actor.userId,
        ...(typeof actor !== 'string' && { mcpTeamId: actor.teamId }),
        agentCreated: true,
        briefPending: true,
        type: input.type as GoalType,
        title: input.title,
        description: input.description ?? '',
        deadline: input.deadline ? new Date(input.deadline) : null,
        parentGoalId: input.parentGoalId ?? null,
      };
      const details = input.details ?? {};
      let goal: any;

      if (input.type === 'item') {
        const target = money((details as any).target, 'details.target');
        goal = await tx.goal.create({
          data: {
            ...common,
            itemData: {
              create: {
                productImage: null,
                bestPrice: target.amount,
                currency: target.currency,
                retailerUrl: '',
                retailerName: 'Search',
                statusBadge: 'pending_search',
                searchTerm: (details as any).searchTerm ?? input.title,
                category: (details as any).category ?? 'general',
                searchFilters: ((details as any).preferences ?? undefined) as Prisma.InputJsonValue,
              },
            },
          },
          include: includeFor(actor),
        });
      } else if (input.type === 'finance') {
        const target = money((details as any).target, 'details.target');
        const current = money(
          (details as any).current ?? { amountMinor: 0, currency: target.currency },
          'details.current',
        );
        if (target.currency !== current.currency) {
          throw new BadRequestException('Current and target currencies must match');
        }
        goal = await tx.goal.create({
          data: {
            ...common,
            financeData: {
              create: {
                institutionIcon: '',
                accountName: (details as any).sourceLabel ?? input.title,
                currentBalance: current.amount,
                targetBalance: target.amount,
                currency: target.currency,
                progressHistory: [current.amount],
              },
            },
          },
          include: includeFor(actor),
        });
      } else if (input.type === 'action') {
        const tasks = Array.isArray((details as any).tasks) ? (details as any).tasks : [];
        goal = await tx.goal.create({
          data: {
            ...common,
            actionData: {
              create: {
                motivation: (details as any).motivation ?? null,
                completionPercentage: this.taskPercentage(tasks),
                tasks: {
                  create: tasks.map((task: any) => ({
                    title: task.title,
                    completed: task.completed ?? false,
                  })),
                },
              },
            },
          },
          include: includeFor(actor),
        });
      } else {
        goal = await tx.goal.create({
          data: {
            ...common,
            groupData: {
              create: {
                icon: (details as any).icon ?? null,
                color: (details as any).color ?? null,
                layout: (details as any).layout ?? 'grid',
                progressType: (details as any).progressType ?? 'average',
                progress: (details as any).progress ?? 0,
              },
            },
          },
          include: includeFor(actor),
        });
      }

      return this.payload(goal, actor, `Created ${input.type} goal “${input.title}”.`);
    });
  }

  async updateGoal(actor: GoalActor, input: UpdateGoalInput): Promise<MutationResult> {
    return this.withIdempotency(actor, 'update_goal', input.clientRequestId, input, async (tx) => {
      const goal = await this.ownedGoal(tx, actor, input.goalId);
      await this.validateParent(tx, actor, input.parentGoalId, goal.id);

      const hasCommonChange = ['title', 'description', 'deadline', 'parentGoalId'].some(
        (key) => input[key as keyof UpdateGoalInput] !== undefined,
      );
      if (!hasCommonChange && (!input.details || !Object.keys(input.details).length)) {
        throw new BadRequestException('No goal changes supplied');
      }

      const base: Record<string, unknown> = {};
      for (const key of ['title', 'description', 'parentGoalId'] as const) {
        if (input[key] !== undefined) base[key] = input[key];
      }
      if (input.deadline !== undefined) {
        base.deadline = input.deadline ? new Date(input.deadline) : null;
      }
      await this.updateGoalRow(tx, actor, goal, input.expectedUpdatedAt, base);

      const details = input.details;
      if (details && Object.keys(details).length) {
        await this.updateDetails(tx, goal, details);
      }
      const updated = await this.ownedGoal(tx, actor, goal.id);
      return this.payload(updated, actor, `Updated goal “${updated.title}”.`);
    });
  }

  async setGoalStatus(
    actor: GoalActor,
    input: {
      goalId: string;
      status: McpWritableGoalStatus;
      clientRequestId: string;
      expectedUpdatedAt?: string;
    },
  ): Promise<MutationResult> {
    return this.withIdempotency(actor, 'set_goal_status', input.clientRequestId, input, async (tx) => {
      const goal = await this.ownedGoal(tx, actor, input.goalId);
      await this.updateGoalRow(tx, actor, goal, input.expectedUpdatedAt, { status: input.status });
      const updated = await this.ownedGoal(tx, actor, goal.id);
      return this.payload(updated, actor, `Set “${updated.title}” to ${input.status}.`);
    });
  }

  async addGoalTask(
    actor: GoalActor,
    input: { goalId: string; title: string; clientRequestId: string },
  ): Promise<MutationResult> {
    return this.withIdempotency(actor, 'add_goal_task', input.clientRequestId, input, async (tx) => {
      const goal = await this.ownedActionGoal(tx, actor, input.goalId);
      if (typeof actor !== 'string') await this.updateGoalRow(tx, actor, goal, undefined, {});
      await tx.task.create({ data: { actionGoalId: goal.actionData.id, title: input.title } });
      await this.recalculateTasks(tx, goal.actionData.id);
      await tx.goal.update({ where: { id: goal.id }, data: { updatedAt: new Date() } });
      const updated = await this.ownedGoal(tx, actor, goal.id);
      return this.payload(updated, actor, `Added task “${input.title}”.`);
    });
  }

  async updateGoalTask(
    actor: GoalActor,
    input: {
      goalId: string;
      taskId: string;
      title?: string;
      completed?: boolean;
      clientRequestId: string;
      expectedUpdatedAt?: string;
    },
  ): Promise<MutationResult> {
    return this.withIdempotency(actor, 'update_goal_task', input.clientRequestId, input, async (tx) => {
      const goal = await this.ownedActionGoal(tx, actor, input.goalId);
      await this.updateGoalRow(tx, actor, goal, input.expectedUpdatedAt, {});
      const task = goal.actionData.tasks.find((candidate: any) => candidate.id === input.taskId);
      if (!task) throw new NotFoundException('Task not found');
      const data: Record<string, unknown> = {};
      if (input.title !== undefined) data.title = input.title;
      if (input.completed !== undefined) data.completed = input.completed;
      if (!Object.keys(data).length) throw new BadRequestException('No task changes supplied');
      await tx.task.update({ where: { id: task.id }, data });
      await this.recalculateTasks(tx, goal.actionData.id);
      const updated = await this.ownedGoal(tx, actor, goal.id);
      return this.payload(updated, actor, `Updated task “${input.title ?? task.title}”.`);
    });
  }

  async removeGoalTask(
    actor: GoalActor,
    input: { goalId: string; taskId: string; clientRequestId: string },
  ): Promise<MutationResult> {
    return this.withIdempotency(actor, 'remove_goal_task', input.clientRequestId, input, async (tx) => {
      const goal = await this.ownedActionGoal(tx, actor, input.goalId);
      const task = goal.actionData.tasks.find((candidate: any) => candidate.id === input.taskId);
      if (!task) throw new NotFoundException('Task not found');
      if (typeof actor !== 'string') await this.updateGoalRow(tx, actor, goal, undefined, {});
      await tx.task.delete({ where: { id: task.id } });
      await this.recalculateTasks(tx, goal.actionData.id);
      await tx.goal.update({ where: { id: goal.id }, data: { updatedAt: new Date() } });
      const updated = await this.ownedGoal(tx, actor, goal.id);
      return this.payload(updated, actor, `Removed task “${task.title}”.`);
    });
  }

  private async updateDetails(tx: Tx, goal: any, details: Record<string, unknown>) {
    const allowed: Record<string, string[]> = {
      item: ['searchTerm', 'category', 'preferences', 'target'],
      finance: ['sourceLabel', 'current', 'target'],
      action: ['motivation'],
      group: ['icon', 'color', 'layout', 'progressType', 'progress'],
    };
    const invalid = Object.keys(details).filter((key) => !allowed[goal.type].includes(key));
    if (invalid.length) {
      throw new BadRequestException(
        `Fields ${invalid.join(', ')} do not apply to ${goal.type} goals`,
      );
    }

    if (goal.type === 'item') {
      const data: Record<string, unknown> = {};
      if (details.searchTerm !== undefined) data.searchTerm = details.searchTerm;
      if (details.category !== undefined) data.category = details.category;
      if (details.preferences !== undefined) data.searchFilters = details.preferences as Prisma.InputJsonValue;
      if (details.target !== undefined) {
        const target = money(details.target, 'details.target');
        data.bestPrice = target.amount;
        data.currency = target.currency;
      }
      await tx.itemGoalData.update({ where: { goalId: goal.id }, data });
    } else if (goal.type === 'finance') {
      const data: Record<string, unknown> = {};
      if (details.sourceLabel !== undefined) data.accountName = details.sourceLabel;
      const current = details.current !== undefined
        ? money(details.current, 'details.current')
        : undefined;
      const target = details.target !== undefined
        ? money(details.target, 'details.target')
        : undefined;
      if (current && target && current.currency !== target.currency) {
        throw new BadRequestException('Current and target currencies must match');
      }
      const requestedCurrency = current?.currency ?? target?.currency;
      if (
        requestedCurrency &&
        requestedCurrency !== goal.financeData.currency &&
        (!current || !target)
      ) {
        throw new BadRequestException(
          'Changing a finance goal currency requires both current and target amounts',
        );
      }
      if (details.current !== undefined) {
        data.currentBalance = current!.amount;
        data.currency = current!.currency;
      }
      if (details.target !== undefined) {
        data.targetBalance = target!.amount;
        data.currency = target!.currency;
      }
      await tx.financeGoalData.update({ where: { goalId: goal.id }, data });
    } else if (goal.type === 'action') {
      const data: Record<string, unknown> = {};
      if (details.motivation !== undefined) data.motivation = details.motivation;
      await tx.actionGoalData.update({ where: { goalId: goal.id }, data });
    } else {
      const data: Record<string, unknown> = {};
      for (const key of ['icon', 'color', 'layout', 'progressType', 'progress']) {
        if (details[key] !== undefined) data[key] = details[key];
      }
      await tx.groupGoalData.update({ where: { goalId: goal.id }, data });
    }
  }

  private async withIdempotency(
    actor: GoalActor,
    toolName: string,
    clientRequestId: string,
    input: unknown,
    operation: (tx: Tx) => Promise<MutationPayload>,
  ): Promise<MutationResult> {
    const inputHash = hashMutationInput(input);
    const userId = typeof actor === 'string' ? actor : actor.userId;
    const teamScoped = typeof actor !== 'string';
    const mutationName = teamScoped ? `team:${actor.memberId}:${toolName}` : toolName;
    const replay = async (db: Tx, record: any) => {
      const prior = this.replay(record, inputHash);
      if (!teamScoped) return prior;
      // Old result snapshots cannot bypass current assignment or leak old subgoals.
      const current = await this.ownedGoal(db, actor, prior.goal.id);
      return { ...this.payload(current, actor, 'Existing mutation already applied.'), applied: false };
    };
    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.mcpMutation.findUnique({
          where: { userId_toolName_clientRequestId: { userId, toolName: mutationName, clientRequestId } },
        });
        if (existing) return replay(tx, existing);

        const record = await tx.mcpMutation.create({
          data: {
            userId,
            toolName: mutationName,
            clientRequestId,
            inputHash,
            input: stable(input) as Prisma.InputJsonValue,
          },
        });
        const payload = await operation(tx);
        await tx.mcpMutation.update({
          where: { id: record.id },
          data: { status: 'applied', result: payload as unknown as Prisma.InputJsonValue },
        });
        return { ...payload, applied: true };
      }, teamScoped ? { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } : undefined);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await this.prisma.mcpMutation.findUnique({
          where: { userId_toolName_clientRequestId: { userId, toolName: mutationName, clientRequestId } },
        });
        if (existing) return replay(this.prisma, existing);
      }
      if (teamScoped && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
        throw new ConflictException('Concurrent team goal change; retry the same request');
      }
      throw error;
    }
  }

  private replay(record: any, inputHash: string): MutationResult {
    if (record.inputHash !== inputHash) {
      throw new ConflictException('clientRequestId was already used with different input');
    }
    if (record.status !== 'applied' || !record.result) {
      throw new ConflictException('The original mutation is still being resolved; retry shortly');
    }
    return { ...(record.result as MutationPayload), applied: false };
  }

  private async ownedGoal(tx: Tx, actor: GoalActor, goalId: string) {
    const goal = await tx.goal.findFirst({ where: { id: goalId, ...goalScope(actor) }, include: includeFor(actor) });
    if (!goal) throw new NotFoundException('Goal not found');
    return goal as any;
  }

  private async ownedActionGoal(tx: Tx, actor: GoalActor, goalId: string) {
    const goal = await this.ownedGoal(tx, actor, goalId);
    if (goal.type !== 'action' || !goal.actionData) {
      throw new BadRequestException('Goal is not an action goal');
    }
    return goal;
  }

  private async validateParent(tx: Tx, actor: GoalActor, parentGoalId?: string | null, goalId?: string) {
    if (parentGoalId === undefined || parentGoalId === null) return;
    if (parentGoalId === goalId) throw new BadRequestException('A goal cannot parent itself');
    const parent = await tx.goal.findFirst({ where: { id: parentGoalId, ...goalScope(actor) } });
    if (!parent) throw new NotFoundException('Parent goal not found');
    if (parent.type !== 'group') throw new BadRequestException('Parent goal must be a group goal');
    let ancestor = parent;
    for (let depth = 0; ancestor.parentGoalId && depth < 100; depth += 1) {
      if (ancestor.parentGoalId === goalId) {
        throw new BadRequestException('A goal cannot be moved beneath one of its descendants');
      }
      const next = await tx.goal.findFirst({
        where: { id: ancestor.parentGoalId, ...(typeof actor === 'string' ? goalScope(actor) : { userId: actor.userId, mcpTeamId: actor.teamId }) },
      });
      if (!next) {
        if (typeof actor !== 'string') throw new BadRequestException('Parent hierarchy crosses teams');
        break;
      }
      ancestor = next;
      if (depth === 99 && ancestor.parentGoalId && typeof actor !== 'string') {
        throw new BadRequestException('Parent hierarchy exceeds supported depth');
      }
    }
  }

  private async updateGoalRow(
    tx: Tx,
    actor: GoalActor,
    goal: any,
    expected: string | undefined,
    data: Record<string, unknown>,
  ) {
    const where: Prisma.GoalWhereInput = { id: goal.id, ...goalScope(actor) };
    if (expected) where.updatedAt = new Date(expected);
    const updated = await tx.goal.updateMany({
      where,
      data: { ...data, updatedAt: new Date() },
    });
    if (updated.count === 0) {
      const current = await this.ownedGoal(tx, actor, goal.id);
      throw new ConflictException({
        message: 'Goal changed since it was read',
        current: { schemaVersion: '1', goal: this.mapScoped(current, actor) },
      });
    }
  }

  private async recalculateTasks(tx: Tx, actionGoalId: string) {
    const tasks = await tx.task.findMany({ where: { actionGoalId } });
    await tx.actionGoalData.update({
      where: { id: actionGoalId },
      data: { completionPercentage: this.taskPercentage(tasks) },
    });
  }

  private taskPercentage(tasks: Array<{ completed?: boolean }>) {
    if (!tasks.length) return 0;
    return Math.round((tasks.filter((task) => task.completed).length / tasks.length) * 100);
  }

  private mapScoped(goal: any, actor: GoalActor) {
    if (typeof actor === 'string') return mapCanonicalGoal(goal);
    const parent = goal.parentGoal;
    const parentVisible = parent && parent.userId === actor.userId && parent.mcpTeamId === actor.teamId
      && (actor.role === 'orchestrator' || !parent.mcpAssigneeId || parent.mcpAssigneeId === actor.memberId);
    return { ...mapCanonicalGoal(parentVisible ? goal : { ...goal, parentGoal: null, parentGoalId: null }),
      assignedMemberId: goal.mcpAssigneeId ?? null };
  }

  async assignTeamGoal(actor: TeamGoalAccess, input: { goalId: string; memberId: string | null; clientRequestId: string }) {
    return this.withIdempotency(actor, 'assign_goal', input.clientRequestId, input, async tx => {
      const goal = await this.ownedGoal(tx, actor, input.goalId);
      if (actor.role === 'worker' &&
          (input.memberId !== null ? input.memberId !== actor.memberId : goal.mcpAssigneeId !== actor.memberId)) {
        throw new ForbiddenException('Workers can only claim or release their own assignment');
      }
      if (input.memberId !== null) {
        const target = await tx.goalMcpMember.findFirst({
          where: { id: input.memberId, teamId: actor.teamId, revokedAt: null },
        });
        if (!target) throw new NotFoundException('Assignment member not found');
      }
      await this.updateGoalRow(tx, actor, goal, undefined, { mcpAssigneeId: input.memberId });
      return this.payload(await this.ownedGoal(tx, actor, goal.id), actor, 'Updated goal assignment.');
    });
  }

  private payload(goal: any, actor: GoalActor, summary: string): MutationPayload {
    return { schemaVersion: '1', goal: this.mapScoped(goal, actor), summary };
  }
}
