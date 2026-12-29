import { BadRequestException, Body, ConflictException, Controller, HttpCode, Param, Header, NotFoundException, Post, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../config/prisma.service';

const input = z.strictObject({
  title: z.string().trim().min(1).max(160),
  outcome: z.string().trim().min(1).max(2000),
  sourceUrl: z.string().regex(/^https:\/\/discord\.com\/channels\/[1-9]\d{16,19}\/[1-9]\d{16,19}\/[1-9]\d{16,19}$/),
  repositoryId: z.string().regex(/^[1-9]\d{0,19}$/).optional(),
  tasks: z.array(z.strictObject({
    title: z.string().trim().min(1).max(160),
    acceptance: z.string().trim().min(1).max(2000),
    issueNumber: z.number().int().min(1).max(2147483647).optional(),
  })).min(1).max(30),
}).refine(project => project.repositoryId !== undefined || project.tasks.every(task => task.issueNumber === undefined));

const epicInput = z.strictObject({
  key: z.string().trim().regex(/^[A-Z0-9][A-Z0-9_-]{0,99}$/),
  title: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(2000),
  criteria: z.array(z.string().trim().min(1).max(1000)).min(1).max(30),
});

const select = { id: true, sourceUrl: true } as const;

@Controller('workroom/projects')
@UseGuards(JwtAuthGuard)
export class WorkroomProvisioningController {
  constructor(private readonly config: ConfigService, private readonly prisma: PrismaService) {}

  @Post(':projectId/epics')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async provisionEpic(@CurrentUser('userId') ownerId: string, @Param('projectId') projectId: string, @Body() body: unknown) {
    if (!ownerId || !projectId || this.config.get('WORKROOM_PROJECTS_ENABLED') !== 'true'
      || this.config.get('WORKROOM_PROVISIONING_ENABLED') !== 'true') throw new NotFoundException();
    const parsed = epicInput.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid Workroom Epic');
    const project = { id: projectId, ownerId, owner: { isDemo: false } };
    const fields = { id: true, projectId: true, key: true, title: true, summary: true, criteria: true } as const;
    try {
      return await this.prisma.workroomEpic.create({
        data: { ...parsed.data, project: { connect: project } }, select: fields,
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error;
      if (error.code === 'P2025' || error.code === 'P2018') throw new NotFoundException();
      if (error.code !== 'P2002') throw error;
      const existing = await this.prisma.workroomEpic.findFirst({
        where: { project, key: parsed.data.key }, select: fields,
      });
      if (!existing) throw new NotFoundException();
      if (existing.title !== parsed.data.title || existing.summary !== parsed.data.summary
        || JSON.stringify(existing.criteria) !== JSON.stringify(parsed.data.criteria)) {
        throw new ConflictException('Epic key already in use');
      }
      return existing;
    }
  }

  @Post()
  @Header('Cache-Control', 'private, no-store')
  async provision(@CurrentUser('userId') ownerId: string, @Body() body: unknown) {
    if (!ownerId || this.config.get('WORKROOM_PROJECTS_ENABLED') !== 'true'
      || this.config.get('WORKROOM_PROVISIONING_ENABLED') !== 'true') {
      throw new NotFoundException();
    }
    const parsed = input.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid Workroom project or acceptance tasks');

    const { tasks, ...project } = parsed.data;
    const where = { ownerId, sourceUrl: project.sourceUrl, owner: { isDemo: false } };
    const existing = await this.prisma.workroomProject.findFirst({ where, select });
    if (existing) return existing;
    try {
      // The guarded relation connect and nested creates are one Prisma write.
      return await this.prisma.workroomProject.create({
        data: { ...project, owner: { connect: { id: ownerId, isDemo: false } }, tasks: { create: tasks } },
        select,
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error;
      if (error.code === 'P2025' || error.code === 'P2018') throw new NotFoundException();
      if (error.code === 'P2002') {
        const winner = await this.prisma.workroomProject.findFirst({ where, select });
        if (winner) return winner;
      }
      throw error;
    }
  }
}
