import { BadRequestException, Body, Controller, Header, NotFoundException, Post, UseGuards } from '@nestjs/common';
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

const select = { id: true, sourceUrl: true } as const;

@Controller('workroom/projects')
@UseGuards(JwtAuthGuard)
export class WorkroomProvisioningController {
  constructor(private readonly config: ConfigService, private readonly prisma: PrismaService) {}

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
