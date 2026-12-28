import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { DecisionsService } from './decisions.service';

@Controller('decision-requests')
@UseGuards(JwtAuthGuard)
export class DecisionsController {
  constructor(@Inject(DecisionsService) private readonly decisions: DecisionsService) {}

  @Get()
  list(@CurrentUser('userId') userId: string, @Query('goalId') goalId?: string) {
    if (goalId !== undefined && (typeof goalId !== 'string' || !goalId || goalId.length > 200)) {
      throw new BadRequestException('Invalid Goal ID');
    }
    return this.decisions.list(userId, goalId);
  }

  @Get(':id')
  get(@CurrentUser('userId') userId: string, @Param('id') id: string) {
    return this.decisions.get(userId, id);
  }

  @Post(':id/answer')
  @HttpCode(200)
  answer(@CurrentUser('userId') userId: string, @Param('id') id: string, @Body() body: Parameters<DecisionsService['answer']>[2]) {
    return this.decisions.answer(userId, id, body);
  }
}
