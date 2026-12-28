import { Injectable, Logger, Optional } from '@nestjs/common';
import OpenAI from 'openai';
import { ChatCompletionMessageParam } from 'openai/resources';
import { ConfigService } from '@nestjs/config';
import { BaseChatService, ChatResponse, StreamChunk } from './base-chat.service';
import { ThreadService } from '../thread/thread.service';
import { CommandParserService } from '../parsing/command-parser.service';
import { ProposalType } from '../parsing/command-parser.types';
import { PromptsService } from '../prompts/prompts.service';
import { AgentRoutingService } from '../../agent-routing.service';
import { AiModelsService } from '../../ai-models.service';
import { ThreadHistory } from '../thread/thread.types';
import { DspyWorkerService } from '../dspy-worker.service';
import { buildDspyChatResponse, DspyWorkerChatResponse } from './dspy-chat-contract';
import { buildAssistantResponseMetadata } from './chat-response-metadata';

/**
 * Service for handling overview chat conversations.
 *
 * The overview chat provides a unified interface that:
 * - Has context of all user goals
 * - Can route to specialists for finance/items questions
 * - Can create new goals via structured commands
 */
@Injectable()
export class OverviewChat extends BaseChatService {
  protected override readonly logger = new Logger(OverviewChat.name);
  private openai: OpenAI;
  private readonly apiKey: string;

  /** In-memory cache of thread histories for overview chats */
  private threadHistories = new Map<string, ThreadHistory>();

  constructor(
    private configService: ConfigService,
    threadService: ThreadService,
    promptsService: PromptsService,
    commandParserService: CommandParserService,
    private aiModelsService: AiModelsService,
    @Optional() private dspyWorkerService?: DspyWorkerService,
    @Optional() private agentRoutingService?: AgentRoutingService,
  ) {
    super(threadService, promptsService, commandParserService);
    this.apiKey = this.configService.get<string>('OPENAI_API_KEY') || '';
    this.openai = new OpenAI({ apiKey: this.apiKey });
  }

  /**
   * Handle an overview chat message (non-streaming).
   *
   * Routes to specialists for domain-specific queries, otherwise
   * handles directly with full goal context.
   *
   * @param userId - The user ID
   * @param message - The user's message
   * @param goals - Array of user's goals for context
   * @param chatId - The chat ID for persistence
   * @returns Response with content and optional commands
   */
  async overviewChat(
    userId: string,
    message: string,
    goals: any[],
    chatId: string,
  ): Promise<ChatResponse> {
    const dspyResponse = await this.tryDspyOverviewChat(userId, message, goals, chatId);
    if (dspyResponse) {
      return dspyResponse;
    }

    // Route finance questions to the wealth advisor
    if (this.detectFinanceIntent(message, goals)) {
      const routedResponse = await this.trySpecialistRouting(userId, message, chatId, 'finances');
      if (routedResponse) {
        return routedResponse;
      }
    }

    // Route item-related queries (URLs, product links) to the items specialist
    if (this.detectItemsIntent(message, goals)) {
      const routedResponse = await this.trySpecialistRouting(userId, message, chatId, 'items');
      if (routedResponse) {
        return routedResponse;
      }
    }

    // Use a special thread ID for overview chat
    const threadId = `overview_${userId}`;

    // Check if we need to summarize before processing this message
    const shouldSummarize = await this.threadService.shouldSummarize(chatId);
    if (shouldSummarize) {
      this.logger.log(`Triggering summarization for chat ${chatId}`);
      await this.threadService.summarizeChat(chatId);
      // Clear the in-memory history to force reload with summaries
      this.threadHistories.delete(threadId);
    }

    // Load conversation history (includes summaries if available)
    let history = this.threadHistories.get(threadId);
    if (!history) {
      const messages = await this.threadService.loadThreadHistory(threadId, userId, chatId);
      history = { messages };
      this.threadHistories.set(threadId, history);
    }

    try {
      const model = await this.aiModelsService.getModelForUser(userId);
      // Add user message
      history.messages.push({ role: 'user', content: message });

      // Create messages with goal context in system prompt
      const messages: ChatCompletionMessageParam[] = [
        { role: 'system', content: this.promptsService.getOverviewSystemPrompt(goals, model.id) },
        ...history.messages,
      ];

      const response = await this.openai.chat.completions.create({
        model: model.apiModel,
        messages,
      });

      const content = response.choices[0]?.message?.content;
      if (!content) {
        throw new Error('No response from OpenAI');
      }

      // Add assistant response to history
      history.messages.push({ role: 'assistant', content });

      // Parse structured commands BEFORE saving to include metadata
      const commands = this.commandParserService.sanitizeCommands(
        this.commandParserService.parseCommands(content),
      );
      const confirmableCommands =
        this.commandParserService.getCommandsRequiringConfirmation(commands);

      // Build metadata for assistant message if proposal detected
      let assistantMetadata: any = undefined;
      if (commands.length > 0) {
        assistantMetadata = { commands };
      }
      if (confirmableCommands.length > 0) {
        assistantMetadata = {
          ...assistantMetadata,
          goalPreview: this.commandParserService.generateGoalPreview(confirmableCommands),
          awaitingConfirmation: true,
          proposalType: this.commandParserService.getProposalTypeForCommand(confirmableCommands[0].type),
        };
      }

      // Save messages to database with chatId and metadata
      await this.threadService.saveMessages(threadId, userId, [
        { role: 'user', content: message },
        { role: 'assistant', content, metadata: assistantMetadata },
      ], chatId);

      const apiResponse: ChatResponse = {
        content: this.commandParserService.cleanCommandsFromContent(content),
        commands,
      };

      // Add confirmation data if commands exist
      if (confirmableCommands.length > 0) {
        apiResponse.goalPreview = assistantMetadata.goalPreview;
        apiResponse.awaitingConfirmation = true;
        apiResponse.proposalType = assistantMetadata.proposalType;
      }

      return apiResponse;
    } catch (error) {
      await this.persistUnavailableResponseIfQuotaError(userId, message, chatId, history, error);
      this.logger.error('Overview chat error:', error);
      throw error;
    }
  }

  /**
   * Handle an overview chat message with streaming.
   *
   * Routes to specialists for domain-specific queries (non-streaming fallback),
   * otherwise streams the response with full goal context.
   *
   * @param userId - The user ID
   * @param message - The user's message
   * @param goals - Array of user's goals for context
   * @param chatId - The chat ID for persistence
   * @returns AsyncGenerator yielding stream chunks
   */
  async *overviewChatStream(
    userId: string,
    message: string,
    goals: any[],
    chatId: string,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamChunk, void, unknown> {
    if (signal?.aborted) return;
    if (this.dspyWorkerService?.isAvailable()) {
      try {
        const dspyStream = await this.tryDspyOverviewChatStream(
          userId,
          message,
          goals,
          chatId,
          signal,
        );
        if (dspyStream) {
          yield* dspyStream;
          return;
        }
      } catch (error) {
        if (signal?.aborted) return;
        if (this.isAbortError(error)) {
          this.logger.log('DSPy overview stream aborted by user');
          yield { content: '', done: true };
          return;
        }
        this.logger.warn(`DSPy overview stream failed, falling back: ${error instanceof Error ? error.message : error}`);
      }
    }

    // Route finance questions to the wealth advisor (non-streaming fallback)
    if (this.detectFinanceIntent(message, goals)) {
      const result = await this.trySpecialistRouting(userId, message, chatId, 'finances', signal);
      if (signal?.aborted) return;
      if (result) {
        yield { content: '*Consulting your Wealth Advisor...*\n\n', done: false };
        // Strip the routing indicator since we already yielded it
        const specialistContent = result.content.replace('*Consulting your Wealth Advisor...*\n\n', '');
        yield { content: specialistContent, done: false };
        const finalChunk: StreamChunk = { content: '', done: true };
        if (result.commands?.length) {
          finalChunk.commands = result.commands;
        }
        yield finalChunk;
        return;
      }
    }

    // Route item-related queries to the items specialist
    if (this.detectItemsIntent(message, goals)) {
      const result = await this.trySpecialistRouting(userId, message, chatId, 'items', signal);
      if (signal?.aborted) return;
      if (result) {
        yield { content: '*Consulting your Items Specialist...*\n\n', done: false };
        // Strip the routing indicator since we already yielded it
        const specialistContent = result.content.replace('*Consulting your Items Specialist...*\n\n', '');
        yield { content: specialistContent, done: false };
        const finalChunk: StreamChunk = {
          content: '',
          done: true,
          routed: true,
          specialist: 'items',
        };
        if (result.commands?.length) {
          finalChunk.commands = result.commands;
        }
        if (result.extraction) {
          finalChunk.extraction = result.extraction;
        }
        yield finalChunk;
        return;
      }
    }

    const threadId = `overview_${userId}`;

    // Check if we need to summarize before processing this message
    const shouldSummarize = await this.threadService.shouldSummarize(chatId);
    if (signal?.aborted) return;
    if (shouldSummarize) {
      this.logger.log(`Triggering summarization for chat ${chatId}`);
      await this.threadService.summarizeChat(chatId, signal);
      if (signal?.aborted) return;
      // Clear the in-memory history to force reload with summaries
      this.threadHistories.delete(threadId);
    }

    // Load conversation history (includes summaries if available)
    let history = this.threadHistories.get(threadId);
    if (!history) {
      const messages = await this.threadService.loadThreadHistory(threadId, userId, chatId);
      if (signal?.aborted) return;
      history = this.threadHistories.get(threadId) ?? { messages };
      this.threadHistories.set(threadId, history);
    }

    try {
      const model = await this.aiModelsService.getModelForUser(userId);
      if (signal?.aborted) return;

      // Create messages with goal context
      const messages: ChatCompletionMessageParam[] = [
        { role: 'system', content: this.promptsService.getOverviewSystemPrompt(goals, model.id) },
        ...history.messages,
        { role: 'user', content: message },
      ];

      const stream = await this.openai.chat.completions.create({
        model: model.apiModel,
        messages,
        stream: true,
      }, {
        signal,
      });

      let fullContent = '';

      for await (const chunk of stream) {
        if (signal?.aborted) return;
        const delta = chunk.choices[0]?.delta?.content || '';
        if (delta) {
          fullContent += delta;
          yield { content: delta, done: false };
        }
      }

      if (signal?.aborted) return;
      // Parse commands from the full response
      const commands = this.commandParserService.sanitizeCommands(
        this.commandParserService.parseCommands(fullContent),
      );
      const confirmableCommands =
        this.commandParserService.getCommandsRequiringConfirmation(commands);

      // Prepare final chunk
      const finalChunk: StreamChunk = {
        content: '',
        done: true,
      };

      // Build metadata for assistant message if proposal detected
      let assistantMetadata: any = undefined;
      // If commands were detected, add confirmation data
      if (commands.length > 0) {
        finalChunk.commands = commands;
        assistantMetadata = { commands };
      }
      if (confirmableCommands.length > 0) {
        finalChunk.goalPreview = this.commandParserService.generateGoalPreview(confirmableCommands);
        finalChunk.awaitingConfirmation = true;
        finalChunk.proposalType = confirmableCommands[0]?.data?.proposalType ||
          this.commandParserService.getProposalTypeForCommand(confirmableCommands[0].type);
        assistantMetadata = {
          ...assistantMetadata,
          goalPreview: finalChunk.goalPreview,
          awaitingConfirmation: true,
          proposalType: finalChunk.proposalType,
        };
      }

      // Save messages to database with chatId and metadata
      await this.threadService.saveMessages(threadId, userId, [
        { role: 'user', content: message },
        { role: 'assistant', content: fullContent, metadata: assistantMetadata },
      ], chatId);

      if (signal?.aborted) return;
      history.messages.push({ role: 'user', content: message }, { role: 'assistant', content: fullContent });
      yield finalChunk;
    } catch (error) {
      if (signal?.aborted) return;
      if (this.isAbortError(error)) {
        this.logger.log('Stream aborted by user');
        yield { content: '', done: true };
        return;
      }
      const unavailableResponse = await this.persistUnavailableResponseIfQuotaError(userId, message, chatId, history, error, signal);
      if (signal?.aborted) return;
      if (unavailableResponse) {
        yield { content: unavailableResponse.content, done: false };
        yield { content: '', done: true, error: unavailableResponse.error };
        return;
      }
      this.logger.error('Overview chat stream error:', error);
      throw error;
    }
  }

  private isQuotaError(error: any): boolean {
    return error?.code === 'insufficient_quota' || error?.status === 429;
  }

  private async persistUnavailableResponseIfQuotaError(
    userId: string,
    message: string,
    chatId: string,
    history: ThreadHistory,
    error: any,
    signal?: AbortSignal,
  ): Promise<ChatResponse | null> {
    if (signal?.aborted || !this.isQuotaError(error)) {
      return null;
    }

    const content = 'Agent unavailable. Please try again later.';
    const metadata = {
      error: 'agent_unavailable',
      reason: 'llm_provider_quota_exhausted',
    };

    const threadId = `overview_${userId}`;
    await this.threadService.saveMessages(threadId, userId, [
      { role: 'user', content: message },
      { role: 'assistant', content, metadata },
    ], chatId);

    if (signal?.aborted) return null;
    if (signal) history.messages.push({ role: 'user', content: message });
    history.messages.push({ role: 'assistant', content });

    return {
      content,
      error: 'agent_unavailable',
    };
  }

  /**
   * Route a message to a specialist and return the combined response.
   * Saves messages to the overview chat history.
   *
   * @param userId - The user ID
   * @param message - The user's message
   * @param goals - Array of user's goals for context
   * @param chatId - The chat ID for persistence
   * @param specialist - The specialist to route to ('finances' or 'items')
   * @returns Response with content and optional commands
   */
  private async handleSpecialistRouting(
    userId: string,
    message: string,
    chatId: string,
    specialist: string,
    signal?: AbortSignal,
  ): Promise<ChatResponse> {
    const threadId = `overview_${userId}`;

    // Load recent overview history for context (last 3 exchanges = 6 messages)
    let history = this.threadHistories.get(threadId);
    if (!history) {
      const messages = await this.threadService.loadThreadHistory(threadId, userId, chatId);
      signal?.throwIfAborted();
      history = this.threadHistories.get(threadId) ?? { messages };
      this.threadHistories.set(threadId, history);
    }

    const recentMessages = history.messages.slice(-6);
    const contextSummary = recentMessages
      .map(m => `${m.role}: ${typeof m.content === 'string' ? m.content.substring(0, 200) : ''}`)
      .join('\n');

    // Specialist-specific configuration
    const specialistConfig: Record<string, { name: string; indicator: string; fallbackChat: string }> = {
      finances: { name: 'Wealth Advisor', indicator: 'Consulting your Wealth Advisor...', fallbackChat: 'Finance Specialist' },
      items: { name: 'Items Specialist', indicator: 'Consulting your Items Specialist...', fallbackChat: 'Items Specialist' },
      actions: { name: 'Actions Specialist', indicator: 'Consulting your Actions Specialist...', fallbackChat: 'Actions Specialist' },
    };
    const config = specialistConfig[specialist] || specialistConfig.items;

    try {
      // Route to specialist
      const result = await this.agentRoutingService.routeToSpecialist(
        userId,
        specialist,
        message,
        contextSummary,
        signal,
      );

      signal?.throwIfAborted();
      // Prepend routing indicator to response
      const content = `*${config.indicator}*\n\n${result.content}`;

      // Add to overview history
      history.messages.push({ role: 'user', content: message });
      history.messages.push({ role: 'assistant', content });

      // Save to overview chat
      await this.threadService.saveMessages(threadId, userId, [
        { role: 'user', content: message },
        {
          role: 'assistant',
          content,
          metadata: buildAssistantResponseMetadata({
            commands: result.commands,
            extraction: result.extraction,
          }),
        },
      ], chatId);

      const response: ChatResponse = {
        content: this.commandParserService.cleanCommandsFromContent(content),
        commands: result.commands,
        routed: true,
        specialist,
      };

      // Pass through extraction info if present (for items specialist)
      if (result.extraction) {
        response.extraction = result.extraction;
      }

      return response;
    } catch (error: any) {
      signal?.throwIfAborted();
      this.logger.error(`Specialist routing failed: ${error.message}`);
      throw error;
    }
  }

  private async trySpecialistRouting(
    userId: string,
    message: string,
    chatId: string,
    specialist: string,
    signal?: AbortSignal,
  ): Promise<ChatResponse | null> {
    if (!this.agentRoutingService) {
      this.logger.warn(`AgentRoutingService not available for ${specialist}; falling back to overview handling`);
      return null;
    }

    try {
      return await this.handleSpecialistRouting(userId, message, chatId, specialist, signal);
    } catch (error: any) {
      signal?.throwIfAborted();
      this.logger.warn(
        `Specialist routing failed for ${specialist}; falling back to overview handling: ${error.message}`,
      );
      return null;
    }
  }

  private async tryDspyOverviewChat(
    userId: string,
    message: string,
    goals: any[],
    chatId: string,
  ): Promise<ChatResponse | null> {
    if (!this.dspyWorkerService?.isAvailable()) {
      return null;
    }

    const workerResponse = await this.getDspyOverviewWorkerResponse(userId, message, goals, chatId);
    if (!workerResponse) {
      return null;
    }

    const chatResponse = buildDspyChatResponse(workerResponse);
    return this.persistDspyOverviewResponse(userId, message, chatId, chatResponse);
  }

  private async tryDspyOverviewChatStream(
    userId: string,
    message: string,
    goals: any[],
    chatId: string,
    signal?: AbortSignal,
  ): Promise<AsyncGenerator<StreamChunk, void, unknown> | null> {
    if (!this.dspyWorkerService?.isAvailable()) {
      return null;
    }
    const persistedMessages = await this.buildDspyOverviewRecentMessages(userId, message, chatId, signal);
    signal?.throwIfAborted();
    const request = {
      chatType: 'overview' as const,
      userMessage: message,
      goals,
      recentMessages: persistedMessages,
      userId,
      chatId,
    };

    const self = this;
    return (async function* () {
      let fullContent = '';
      let finalChunk: StreamChunk | null = null;

      for await (const chunk of self.dspyWorkerService.buildStreamChunks(request, signal)) {
        if (signal?.aborted) return;
        if (chunk.content) {
          fullContent += chunk.content;
        }

        if (chunk.done) {
          finalChunk = chunk;
          const persistedResponse = await self.persistDspyOverviewResponse(
            userId,
            message,
            chatId,
            {
              content: fullContent,
              commands: chunk.commands,
              redirectProposal: chunk.redirectProposal,
              goalIntent: chunk.goalIntent,
              matchedGoalId: chunk.matchedGoalId,
              matchedGoalTitle: chunk.matchedGoalTitle,
              targetCategory: chunk.targetCategory,
              toolScope: chunk.toolScope,
              goalPreview: chunk.goalPreview,
              awaitingConfirmation: chunk.awaitingConfirmation,
              proposalType: chunk.proposalType,
            },
            signal,
          );

          if (signal?.aborted) return;
          if (persistedResponse) {
            yield {
              ...chunk,
              content: '',
            };
          }
          continue;
        }

        yield chunk;
      }

      if (signal?.aborted) return;
      if (!finalChunk) {
        throw new Error('DSPy worker stream completed without a terminal chunk');
      }
    })();
  }

  private async buildDspyOverviewRecentMessages(
    userId: string,
    message: string,
    chatId: string,
    signal?: AbortSignal,
  ): Promise<any[]> {
    const threadId = `overview_${userId}`;

    const shouldSummarize = await this.threadService.shouldSummarize(chatId);
    signal?.throwIfAborted();
    if (shouldSummarize) {
      this.logger.log(`Triggering summarization for chat ${chatId}`);
      await this.threadService.summarizeChat(chatId, signal);
      signal?.throwIfAborted();
      this.threadHistories.delete(threadId);
    }

    let history = this.threadHistories.get(threadId);
    if (!history) {
      const messages = await this.threadService.loadThreadHistory(threadId, userId, chatId);
      signal?.throwIfAborted();
      history = this.threadHistories.get(threadId) ?? { messages };
      this.threadHistories.set(threadId, history);
    }

    const persistedMessages = await this.threadService.loadChatHistoryWithMetadata(chatId, userId, 20);
    return [...persistedMessages, { role: 'user', content: message }];
  }

  private async getDspyOverviewWorkerResponse(
    userId: string,
    message: string,
    goals: any[],
    chatId: string,
  ): Promise<DspyWorkerChatResponse | null> {
    const recentMessages = await this.buildDspyOverviewRecentMessages(userId, message, chatId);

    return this.dspyWorkerService.tryGenerateChat({
      chatType: 'overview',
      userMessage: message,
      goals,
      recentMessages,
      userId,
      chatId,
    });
  }

  private async persistDspyOverviewResponse(
    userId: string,
    message: string,
    chatId: string,
    chatResponse: ChatResponse,
    signal?: AbortSignal,
  ): Promise<ChatResponse | null> {
    const threadId = `overview_${userId}`;
    let history = this.threadHistories.get(threadId);
    if (!history) {
      const messages = await this.threadService.loadThreadHistory(threadId, userId, chatId);
      signal?.throwIfAborted();
      history = this.threadHistories.get(threadId) ?? { messages };
      this.threadHistories.set(threadId, history);
    }

    signal?.throwIfAborted();
    const commands = this.commandParserService.sanitizeCommands(chatResponse.commands || []);
    const confirmableCommands = this.commandParserService.getCommandsRequiringConfirmation(commands);
    const goalPreview =
      confirmableCommands.length > 0
        ? this.commandParserService.generateGoalPreview(confirmableCommands)
        : chatResponse.goalPreview;
    const proposalType: ProposalType | undefined =
      chatResponse.proposalType ||
      (confirmableCommands.length > 0
        ? this.commandParserService.getProposalTypeForCommand(confirmableCommands[0].type)
        : undefined);
    const cleanedContent = this.commandParserService.cleanCommandsFromContent(chatResponse.content);
    const assistantMetadata = buildAssistantResponseMetadata({
      commands,
      dspyMetadata: chatResponse,
      goalPreview,
      awaitingConfirmation:
        chatResponse.awaitingConfirmation || confirmableCommands.length > 0 || undefined,
      proposalType,
    });

    history.messages.push({ role: 'user', content: message });
    history.messages.push({ role: 'assistant', content: chatResponse.content });

    await this.threadService.saveMessages(threadId, userId, [
      { role: 'user', content: message },
      { role: 'assistant', content: chatResponse.content, metadata: assistantMetadata },
    ], chatId);

    const response: ChatResponse = {
      content: cleanedContent,
      commands,
      ...assistantMetadata,
      proposalType,
    };

    if (chatResponse.redirectProposal?.target === 'category' && chatResponse.targetCategory) {
      response.routed = true;
      response.specialist = chatResponse.targetCategory;
    }

    return response;
  }

  /**
   * Detect if user is asking a finance-related question.
   */
  private detectFinanceIntent(message: string, goals: any[]): boolean {
    const lower = message.toLowerCase();

    // Keyword matching
    const financeKeywords = [
      'budget', 'spending', 'savings', 'saving', 'invest', 'investment',
      'debt', 'transaction', 'transactions', 'bank', 'account balance',
      'income', 'expense', 'expenses', 'net worth', 'credit',
      'retirement', 'mortgage', 'loan', 'interest rate',
      'financial', 'money', 'afford',
    ];
    const hasKeyword = financeKeywords.some(kw => lower.includes(kw));

    // Pattern matching for finance questions
    const financePatterns = [
      /how much have i (spent|saved|earned)/,
      /can i afford/,
      /break\s*down\s*(my\s+)?spending/,
      /where('s| is| does) my money/,
      /what('s| is| are) my (balance|finances|accounts)/,
      /am i on track.*(saving|budget|financial)/,
      /spending (habits|patterns|breakdown)/,
    ];
    const matchesPattern = financePatterns.some(p => p.test(lower));

    // Finance goal title matching
    const financeGoals = goals.filter(g => g.type === 'finance');
    const referencesFinanceGoal = financeGoals.some(g =>
      lower.includes(g.title.toLowerCase()),
    );

    return hasKeyword || matchesPattern || referencesFinanceGoal;
  }

  /**
   * Detect if user is asking an item-related question.
   */
  private detectItemsIntent(message: string, goals: any[]): boolean {
    // Check for URLs (product links)
    const urlRegex = /https?:\/\/[^\s<>"{}|\\^`\[\]]+/g;
    const hasUrls = urlRegex.test(message);

    if (hasUrls) {
      return true;
    }

    const lower = message.toLowerCase();

    // Pattern matching for item-related queries
    const itemsPatterns = [
      /i want to (buy|get|purchase)/,
      /looking (for|to buy)/,
      /find(ing)? (a |an )?(new |used )?(car|truck|vehicle|product|item)/,
      /compare.*(price|product|item)/,
      /how much (is|does|for) (this|the|a|an)/,
      /(product|item) link/,
      /extract.*(product|item|price)/,
    ];
    const matchesPattern = itemsPatterns.some(p => p.test(lower));

    // Item goal title matching
    const itemGoals = goals.filter(g => g.type === 'item');
    const referencesItemGoal = itemGoals.some(g =>
      lower.includes(g.title.toLowerCase()),
    );

    return matchesPattern || referencesItemGoal;
  }
}
