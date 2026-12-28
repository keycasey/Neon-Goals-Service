import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../config/prisma.service';
import type { WorkroomBoard, WorkroomItem, WorkroomWorker } from './workroom.contract';

@Controller('workroom')
@UseGuards(JwtAuthGuard)
export class WorkroomController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Get('board')
  async board(@CurrentUser('userId') userId: string): Promise<WorkroomBoard> {
    const [rows, capacities, requesters] = await this.prisma.$transaction([
      this.prisma.decisionWorkItem.findMany({
        where: { goal: { userId } }, orderBy: { id: 'asc' },
        include: { requests: { where: { request: { userId } }, orderBy: { requestId: 'asc' },
          select: { requestId: true, request: { select: { status: true } } } } },
      }),
      this.prisma.workroomCapacity.findMany({ where: { userId } }),
      this.prisma.decisionRequest.findMany({
        where: { userId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], distinct: ['workerId'],
        select: { workerId: true, displayName: true, portraitUrl: true },
      }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const cap = new Map(capacities.map(row => [row.workerId, row.capacityPoints]));
    const workers = new Map<string, WorkroomWorker>();
    const worker = (id: string) => {
      let row = workers.get(id);
      if (!row) {
        row = { workerId: id, displayName: id, portraitUrl: null,
          assignedUnfinishedPoints: 0, capacityPoints: cap.get(id) ?? 20 };
        workers.set(id, row);
      }
      return row;
    };
    capacities.forEach(row => worker(row.workerId));
    requesters.forEach(row => Object.assign(worker(row.workerId), row));
    const items: WorkroomItem[] = rows.map(({ id, title, goalId, points, assignedWorkerId, assignmentVersion, status, requests }) => {
      if (assignedWorkerId) worker(assignedWorkerId).assignedUnfinishedPoints += status === 'completed' ? 0 : points;
      return { id, title, goalId, points, assignedWorkerId, assignmentVersion,
        status: status !== 'completed' && requests.some(link => link.request.status === 'pending') ? 'blocked' : status,
        decisionRequestIds: requests.map(link => link.requestId) };
    });
    return { items, workers: [...workers.values()].sort((a, b) => a.workerId.localeCompare(b.workerId)) };
  }
}
