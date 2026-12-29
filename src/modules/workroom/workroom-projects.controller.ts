import { Controller, Get, Header, NotFoundException, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../config/prisma.service';

@Controller('workroom/projects')
@UseGuards(JwtAuthGuard)
export class WorkroomProjectsController {
  constructor(private readonly config: ConfigService, private readonly prisma: PrismaService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@CurrentUser('userId') userId: string) {
    if (!userId || this.config.get('WORKROOM_PROJECTS_ENABLED') !== 'true') {
      throw new NotFoundException();
    }
    const projects = await this.prisma.workroomProject.findMany({
      where: { ownerId: userId, owner: { isDemo: false } },
      select: {
        id: true, title: true, outcome: true, repositoryId: true, sourceUrl: true,
        tasks: { select: { id: true, title: true, acceptance: true, issueNumber: true, state: true } },
      },
      orderBy: { id: 'asc' },
    });
    if (!projects.length) return [];
    const epics = await this.prisma.workroomEpic.findMany({
      where: { project: { ownerId: userId, owner: { isDemo: false } }, projectId: { in: projects.map(p => p.id) } },
      select: { id: true, projectId: true, key: true, title: true, summary: true, criteria: true },
      orderBy: { key: 'asc' },
    });
    const canProvisionEpics = this.config.get('WORKROOM_PROVISIONING_ENABLED') === 'true';
    return projects.map(project => ({
      ...project, canProvisionEpics, epics: epics.filter(epic => epic.projectId === project.id),
    }));
  }
}
