import { Controller, Post, Body, UseGuards, Res, Param, HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import { OpenAIService } from './openai/openai.service';
import { PrismaService } from '../../config/prisma.service';
import { GoalCommandService } from './goal-command.service';
import { ChatsService } from '../chats/chats.service';
import { JwtOrApiKeyGuard } from '../../common/guards/jwt-or-api-key.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RateLimitService } from '../../common/services/rate-limit.service';

@Controller('ai/goal-chat')
@UseGuards(JwtOrApiKeyGuard)
export class AiGoalChatController {
  constructor(
    private openaiService: OpenAIService,
    private prisma: PrismaService,
    private goalCommandService: GoalCommandService,
    private chatsService: ChatsService,
    private rateLimitService: RateLimitService,
  ) {}

  private async loadGoalContext(goalId: string, userId: string) {
    const goal = await this.prisma.goal.findFirst({
      where: { id: goalId, userId },
      include: {
        itemData: true,
        financeData: true,
        actionData: true,
        groupData: true,
      },
    });

    if (!goal) {
      return null;
    }

    return {
      id: goal.id,
      type: goal.type,
      title: goal.title,
      description: goal.description,
      ...(goal.itemData && { itemData: goal.itemData }),
      ...(goal.financeData && { financeData: goal.financeData }),
      ...(goal.actionData && { actionData: goal.actionData }),
      ...(goal.groupData && { groupData: goal.groupData }),
    };
  }

  /**
   * Continue conversation for an existing goal
   * Uses Goal.threadId for conversation persistence via database
   */
  @Post(':goalId')
  async chat(
    @Param('goalId') goalId: string,
    @CurrentUser('userId') userId: string,
    @Body() body: { message: string },
  ) {
    // Check rate limit (throws 429 if exceeded)
    await this.rateLimitService.checkAndIncrement(userId);

    const goalContext = await this.loadGoalContext(goalId, userId);
    if (!goalContext) {
      return {
        error: 'Goal not found',
      };
    }

    const result = await this.openaiService.continueGoalConversation(
      goalId,
      userId,
      body.message,
      goalContext,
    );

    // Return both content and commands
    // Frontend will execute CREATE_SUBGOAL commands
    return {
      content: result.content,
      commands: result.commands,
      goalPreview: result.goalPreview,
      awaitingConfirmation: result.awaitingConfirmation,
      proposalType: result.proposalType,
      redirectProposal: result.redirectProposal,
      goalIntent: result.goalIntent,
      matchedGoalId: result.matchedGoalId,
      matchedGoalTitle: result.matchedGoalTitle,
      targetCategory: result.targetCategory,
      toolScope: result.toolScope,
      routed: result.routed,
      specialist: result.specialist,
    };
  }

  /**
   * Streaming goal chat endpoint kept for frontend compatibility.
   * Goal view chat currently resolves the response first, then emits one SSE payload.
   */
  @Post(':goalId/stream')
  async chatStream(
    @Param('goalId') goalId: string,
    @CurrentUser('userId') userId: string,
    @Body() body: { message: string },
    @Res() res: Response,
  ) {
    await this.rateLimitService.checkAndIncrement(userId);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    try {
      const goalContext = await this.loadGoalContext(goalId, userId);
      if (!goalContext) {
        res.write(`data: ${JSON.stringify({
          content: "I couldn't load this goal in the current session.",
          done: true,
          error: 'Goal not found',
        })}\n\n`);
        res.end();
        return;
      }

      const result = await this.openaiService.continueGoalConversation(
        goalId,
        userId,
        body.message,
        goalContext,
      );

      res.write(`data: ${JSON.stringify({
        content: result.content,
        commands: result.commands,
        goalPreview: result.goalPreview,
        awaitingConfirmation: result.awaitingConfirmation,
        proposalType: result.proposalType,
        redirectProposal: result.redirectProposal,
        goalIntent: result.goalIntent,
        matchedGoalId: result.matchedGoalId,
        matchedGoalTitle: result.matchedGoalTitle,
        targetCategory: result.targetCategory,
        toolScope: result.toolScope,
        routed: result.routed,
        specialist: result.specialist,
        done: true,
      })}\n\n`);
      res.end();
    } catch (error) {
      console.error('Goal chat stream error:', error);
      res.write(`data: ${JSON.stringify({
        content: '',
        done: true,
        error: 'Stream error',
      })}\n\n`);
      res.end();
    }
  }

  /**
   * Confirm and execute parsed commands for a specific goal
   * Frontend calls this after user confirms the command preview
   */
  @Post(':goalId/confirm')
  async confirmCommands(
    @Param('goalId') goalId: string,
    @CurrentUser('userId') userId: string,
    @Body() body: { commands: any[] },
  ) {
    // Verify the goal belongs to the user
    const goal = await this.prisma.goal.findUnique({
      where: { id: goalId },
    });

    if (!goal) {
      return {
        error: 'Goal not found',
      };
    }

    if (goal.userId !== userId) {
      return {
        error: 'Unauthorized',
      };
    }

    const chat = await this.chatsService.getGoalChat(userId, goalId);
    const executedCommands = await this.goalCommandService.executeCommands(userId, body.commands, {
      sourceChatId: chat.id,
    });
    return {
      executedCommands,
      message: 'Commands executed successfully',
    };
  }
}

@Controller('ai/overview')
@UseGuards(JwtOrApiKeyGuard)  // Allow either JWT or API key auth
export class AiOverviewController {
  constructor(
    private openaiService: OpenAIService,
    private prisma: PrismaService,
    private goalCommandService: GoalCommandService,
    private chatsService: ChatsService,
    private rateLimitService: RateLimitService,
  ) {}

  /**
   * Overview agent - chat with automatic goal context
   * Uses overview_${userId} threadId for conversation persistence via database
   */
  @Post('chat')
  async chat(
    @CurrentUser('userId') userId: string,
    @Body() body: { message: string },
  ) {
    // Check rate limit (throws 429 if exceeded)
    await this.rateLimitService.checkAndIncrement(userId);

    // Get or create the overview chat
    const chat = await this.chatsService.getOrCreateOverviewChat(userId);

    // Fetch user's active goals with subgoals
    const goals = await this.prisma.goal.findMany({
      where: {
        userId,
        status: 'active',
        parentGoalId: null, // Only top-level goals
      },
      include: {
        subgoals: {
          where: { status: 'active' },
        },
        itemData: true,
        financeData: true,
        actionData: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    // Send to overview agent (which will route to specialists as needed)
    const result = await this.openaiService.overviewChat(
      userId,
      body.message,
      goals,
      chat.id,
    );

    // Execute commands if any were returned
    const executedCommands = result.commands && result.commands.length > 0
      ? await this.goalCommandService.executeCommands(userId, result.commands, {
          sourceChatId: chat.id,
        })
      : [];

    const response: any = {
      content: result.content,
      commands: result.commands,
      executedCommands,
      redirectProposal: result.redirectProposal,
      goalIntent: result.goalIntent,
      matchedGoalId: result.matchedGoalId,
      matchedGoalTitle: result.matchedGoalTitle,
      targetCategory: result.targetCategory,
      toolScope: result.toolScope,
      goalPreview: result.goalPreview,
      awaitingConfirmation: result.awaitingConfirmation,
      proposalType: result.proposalType,
      routed: result.routed,
      specialist: result.specialist,
    };

    // Pass through extraction info if routed to items specialist
    if (result.extraction) {
      response.extraction = result.extraction;
    }

    return response;
  }

  /**
   * Overview agent - streaming chat with automatic goal context
   * Uses overview_${userId} threadId for conversation persistence via database
   */
  @Post('chat/stream')
  async chatStream(
    @CurrentUser('userId') userId: string,
    @Body() body: { message: string },
    @Res() res: Response,
  ) {
    const controller = new AbortController();
    const { signal } = controller;
    const onClose = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once('close', onClose);
    if (res.destroyed) onClose();

    try {
      // Keep rate-limit failures on Nest's normal HTTP error path.
      await this.rateLimitService.checkAndIncrement(userId);
      if (signal.aborted) return;
      await this.writeOverviewStream(userId, body.message, res, signal);
    } finally {
      res.off('close', onClose);
    }
  }

  private async writeOverviewStream(userId: string, message: string, res: Response, signal: AbortSignal) {

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    try {
      // Get or create the overview chat
      const chat = await this.chatsService.getOrCreateOverviewChat(userId);
      if (signal.aborted) return;

      // Fetch user's active goals
      const goals = await this.prisma.goal.findMany({
        where: {
          userId,
          status: 'active',
          parentGoalId: null,
        },
        include: {
          subgoals: { where: { status: 'active' } },
          itemData: true,
          financeData: true,
          actionData: true,
        },
        orderBy: { createdAt: 'desc' },
      });

      if (signal.aborted) return;

      // Stream response - pass through chunks from service (which routes to specialists as needed)
      for await (const chunk of this.openaiService.overviewChatStream(
        userId,
        message,
        goals,
        chat.id,
        signal,
      )) {
        if (signal.aborted || res.destroyed) return;
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);

        if (chunk.done) {
          res.end();
          return;
        }
      }
      if (!signal.aborted && !res.destroyed) res.end();
    } catch (error) {
      if (signal.aborted || res.destroyed) return;
      console.error('Stream error:', error);
      res.write(`data: ${JSON.stringify({ content: '', done: true, error: 'Stream error' })}\n\n`);
      res.end();
    }
  }

  /**
   * Confirm and execute parsed commands
   * Frontend calls this after user confirms the goal preview
   */
  @Post('chat/confirm-commands')
  async confirmCommands(
    @CurrentUser('userId') userId: string,
    @Body() body: { commands: any[] },
  ) {
    const chat = await this.chatsService.getOrCreateOverviewChat(userId);
    const executedCommands = await this.goalCommandService.executeCommands(userId, body.commands, {
      sourceChatId: chat.id,
    });
    return {
      executedCommands,
      message: 'Commands executed successfully',
    };
  }

  /**
   * Cancel pending goal commands
   * Frontend calls this when user clicks "Cancel" on the goal preview
   */
  @Post('chat/cancel-commands')
  async cancelCommands(
    @CurrentUser('userId') userId: string,
    @Body() body?: { reason?: string },
  ) {
    const reason = body?.reason || 'User cancelled';
    return {
      cancelled: true,
      message: `Goal creation cancelled: ${reason}`,
    };
  }

  /**
   * Stop an active stream
   * Frontend calls this when user clicks stop button during streaming
   */
  @Post('chat/stop')
  async stopStream(
    @CurrentUser('userId') userId: string,
    @Res() res: Response,
  ) {
    // Abort all active streams for this user
    this.openaiService.abortUserStreams(userId);

    res.status(HttpStatus.OK).json({
      stopped: true,
      message: 'Stream stopped',
    });
  }
}
