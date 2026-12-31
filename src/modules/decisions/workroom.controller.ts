import { createHash } from 'node:crypto';
import { Controller, Get, Header, Inject, NotFoundException, Optional, Query, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../config/prisma.service';
import type { WorkroomBoard, WorkroomGoalItem, WorkroomWorker } from './workroom.contract';

@Controller('workroom')
@UseGuards(JwtAuthGuard)
export class WorkroomController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Optional() @Inject(ConfigService) private readonly config?: ConfigService,
  ) {}

  @Get('board')
  @Header('Cache-Control', 'private, no-store')
  async board(@CurrentUser('userId') userId: string, @Query('projects') projects?: string, @Query('goals') goals?: string): Promise<WorkroomBoard> {
    if (!userId) throw new NotFoundException();
    const includeProjects = projects === '1' && this.config?.get('WORKROOM_PROJECTS_ENABLED') === 'true';
    const [rows, capacities, requesters, projectTasks, links, receipts, goalItems] = await this.prisma.$transaction(tx => Promise.all([
      tx.decisionWorkItem.findMany({
        where: { goal: { userId } }, orderBy: { id: 'asc' },
        include: { requests: { where: { request: { userId } }, orderBy: { requestId: 'asc' },
          select: { requestId: true, request: { select: { status: true } } } } },
      }),
      tx.workroomCapacity.findMany({ where: { userId } }),
      tx.decisionRequest.findMany({
        where: { userId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], distinct: ['workerId'],
        select: { workerId: true, displayName: true, portraitUrl: true },
      }),
      includeProjects ? tx.workroomTask.findMany({
        where: { project: { ownerId: userId, owner: { isDemo: false } } },
        orderBy: { id: 'asc' },
        select: { id: true, title: true, state: true, points: true, acceptance: true, projectId: true,
          epic: { select: { id: true, projectId: true, key: true, title: true, summary: true, criteria: true } },
          issueNumber: true, project: { select: { title: true } },
          assignee: { select: { issuer: true, subject: true } } },
      }) : [],
      includeProjects ? tx.workroomWorkerLink.findMany({ where: { ownerId: userId } }) : [],
      includeProjects ? tx.$queryRaw<{ taskId: string; acknowledged: boolean }[]>`
        SELECT t.id AS "taskId", h."pickedUpAt" IS NOT NULL AS acknowledged
        FROM "WorkroomTask" t
        JOIN "WorkroomProject" p ON p.id = t."projectId"
        JOIN "User" u ON u.id = p."ownerId" AND NOT u."isDemo"
        JOIN "WorkroomHandoff" h ON h."taskId" = t.id AND h."toGrantId" = t."assigneeGrantId"
          AND h.revision = COALESCE(t."assignmentRevision", t.revision)
        WHERE p."ownerId" = ${userId}` : [],
      goals === '1' ? tx.goal.findMany({
        where: { userId, mcpTeamId: { not: null }, type: 'action', status: { not: 'archived' } },
        orderBy: { id: 'asc' },
        select: { id: true, title: true, status: true },
      }) : [],
    ]), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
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
    const items: WorkroomBoard['items'] = rows.map(({ id, title, goalId, points, assignedWorkerId, assignmentVersion, status, requests }) => {
      if (assignedWorkerId) worker(assignedWorkerId).assignedUnfinishedPoints += status === 'completed' ? 0 : points;
      return { id, title, goalId, points, assignedWorkerId, assignmentVersion,
        status: status !== 'completed' && requests.some(link => link.request.status === 'pending') ? 'blocked' : status,
        decisionRequestIds: requests.map(link => link.requestId) };
    });
    const pickup = new Map<string, boolean>(receipts.map(r => [r.taskId, r.acknowledged] as const));
    const identities = new Map<string, string>(links.map(l => [JSON.stringify([l.issuer, l.subject]), l.workerId] as const));
    const linked = new Map<string, NonNullable<WorkroomBoard['linkedEpics']>[number]>();
    for (const task of projectTasks ?? []) {
      const status = task.state === 'pending' ? 'ready' : task.state;
      if (status !== 'ready' && status !== 'in_progress' && status !== 'blocked' && status !== 'completed') continue;
      // Display only: revocation ends access, not attribution. Never authorize with this key.
      const mapped = task.assignee && identities.get(JSON.stringify([task.assignee.issuer, task.assignee.subject]));
      if (mapped && status !== 'completed') worker(mapped).assignedUnfinishedPoints += task.points ?? 0;
      if (mapped) worker(mapped);
      const assignedWorkerId = mapped ?? (task.assignee ? 'project-agent:' + createHash('sha256')
        .update(JSON.stringify([userId, task.assignee.issuer, task.assignee.subject])).digest('hex') : null);
      if (assignedWorkerId && !workers.has(assignedWorkerId)) {
        workers.set(assignedWorkerId, { workerId: assignedWorkerId,
          displayName: 'Agent · ' + assignedWorkerId.slice(-8), portraitUrl: null,
          assignedUnfinishedPoints: 0, capacityPoints: 0 });
      }
      const epic = task.epic?.projectId === task.projectId ? task.epic : null;
      if (epic) linked.set(epic.id, epic);
      items.push({ ...(pickup.has(task.id) ? { pickupAcknowledged: pickup.get(task.id) } : {}),
        ...(epic ? { epicId: epic.id } : {}), id: task.id, title: task.title, projectId: task.projectId, projectTitle: task.project.title,
        acceptance: task.acceptance, issueNumber: task.issueNumber, assignedWorkerId, status, points: task.points, decisionRequestIds: [] });
    }
    return { items, ...(goals === '1' ? {
      goalItems: goalItems.filter((goal): goal is WorkroomGoalItem => goal.status !== 'archived'),
    } : {}), ...(linked.size ? { linkedEpics: [...linked.values()] } : {}), workers: [...workers.values()].sort((a, b) => a.workerId.localeCompare(b.workerId)) };
  }
}
