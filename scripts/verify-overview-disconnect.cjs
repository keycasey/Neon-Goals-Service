// Build first with bun run build:deploy. No database or external network required.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const OpenAI = require('openai').default;
const { Module } = require('@nestjs/common');
const { sign } = require('jsonwebtoken');
const { ConfigService } = require('@nestjs/config');
const { HttpService } = require('@nestjs/axios');
const { NestFactory } = require('@nestjs/core');
const src = '../dist/src';
const { AiOverviewController } = require(src + '/modules/ai/ai-goal-creation.controller');
const { SpecialistController } = require(src + '/modules/ai/specialist.controller');
const { OpenAIService } = require(src + '/modules/ai/openai/openai.service');
const { OverviewChat } = require(src + '/modules/ai/openai/chat/overview.chat');
const { CategoryChat } = require(src + '/modules/ai/openai/chat/category.chat');
const { DspyWorkerService } = require(src + '/modules/ai/openai/dspy-worker.service');
const { AgentRoutingService } = require(src + '/modules/ai/agent-routing.service');
const { PrismaService } = require(src + '/config/prisma.service');
const { ChatsService } = require(src + '/modules/chats/chats.service');
const { GoalCommandService } = require(src + '/modules/ai/goal-command.service');
const { ProductExtractionService } = require(src + '/modules/extraction/product-extraction.service');
const { RateLimitService } = require(src + '/common/services/rate-limit.service');
const jwtSecret = 'synthetic-disconnect-fixture';
const humanToken = sign({ sub: 'same-user' }, jwtSecret);

const turns = new Map();
const watchers = new Map();
function nextTurn(message) {
  return turns.has(message) ? Promise.resolve(turns.get(message))
    : new Promise(resolve => watchers.set(message, resolve));
}
const send = (res, data) => res.write('data: ' + JSON.stringify(data) + '\n\n');
const provider = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { messages, userMessage } = JSON.parse(body);
  const message = (userMessage ?? messages.at(-1).content).split("[User's Question]\n").at(-1);
  const closed = once(res, 'close').then(() => !res.writableFinished);
  const turn = { closed, messages, path: req.url, finish() {
    send(res, { choices: [{ delta: { content: 'complete' } }] });
    res.end('data: [DONE]\n\n');
  } };
  turns.set(message, turn);
  watchers.get(message)?.(turn);
  if (req.url === '/v1/chat/completions' && message !== 'before headers') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    send(res, { choices: [{ delta: { content: 'partial ' } }] });
  }
});

async function main() {
  let app;
  const timeout = setTimeout(() => { console.error('Timed out waiting for disconnect fixture'); process.exit(1); }, 12000);
  try {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const upstream = 'http://127.0.0.1:' + provider.address().port;
    const sdk = new OpenAI({ apiKey: 'synthetic-test', baseURL: upstream + '/v1', maxRetries: 0 });
    const config = new ConfigService({ JWT_SECRET: jwtSecret, OPENAI_API_KEY: 'synthetic-test' });
    const dspy = new DspyWorkerService(new ConfigService({ DSPY_WORKER_URL: upstream }));
    let dspyEnabled = false;
    let commandRuns = 0;
    const saved = [];
    const parsed = [];
    const threads = {
      shouldSummarize: async () => false,
      loadThreadHistory: async () => [],
      loadChatHistoryWithMetadata: async () => [],
      saveMessages: async (...args) => saved.push(args[2]),
    };
    const prompts = { getOverviewSystemPrompt: () => 'synthetic prompt' };
    const parser = {
      parseCommands(content) { parsed.push(content); return [{ type: 'synthetic' }]; },
      sanitizeCommands: value => value,
      getCommandsRequiringConfirmation: () => [],
      cleanCommandsFromContent: value => value,
    };
    const models = { getModelForUser: async () => ({ id: 'test', apiModel: 'test' }) };
    let route;
    const overview = new OverviewChat(config, threads, prompts, parser, models, {
      isAvailable: () => dspyEnabled,
      buildStreamChunks: (...args) => dspy.buildStreamChunks(...args),
    }, { routeToSpecialist: (...args) => route.routeToSpecialist(...args) });
    overview.openai = sdk;
    const category = new CategoryChat(config, threads, prompts, parser, models, dspy);
    category.openai = sdk;
    const openai = new OpenAIService(config, threads, prompts, parser, null, overview, category, {
      abortUserStreams: () => { throw new Error('Legacy stop must not be used'); },
    });
    class Harness {}
    Module({
      controllers: [AiOverviewController, SpecialistController],
      providers: [
        { provide: OpenAIService, useValue: openai },
        { provide: PrismaService, useValue: { goal: { findMany: async () => [] } } },
        { provide: ChatsService, useValue: {
          getOrCreateOverviewChat: async () => ({ id: 'overview' }),
          getOrCreateCategoryChat: async () => ({ id: 'category' }),
        } },
        { provide: GoalCommandService, useValue: { executeCommands: async () => { commandRuns++; return []; } } },
        { provide: ProductExtractionService, useValue: {} },
        { provide: RateLimitService, useValue: { checkAndIncrement: async () => {} } },
        { provide: ConfigService, useValue: config },
      ],
    })(Harness);
    app = await NestFactory.create(Harness, { logger: false, abortOnError: false });
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    route = new AgentRoutingService(new HttpService(), new ConfigService({ PORT: new URL(base).port }), {
      generateAgentToken: (sub, source) => sign({ sub, source, role: 'agent' }, jwtSecret),
    });
    const open = (message, signal) => fetch(base + '/api/ai/overview/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + humanToken },
      body: JSON.stringify({ message }), signal,
    });
    async function disconnectBeforeHeaders(message, upstreamPath) {
      const controller = new AbortController();
      const client = open(message, controller.signal);
      const turn = await nextTurn(message);
      assert.equal(turn.path, upstreamPath);
      controller.abort();
      await assert.rejects(client, { name: 'AbortError' });
      assert.equal(await turn.closed, true);
    }
    await disconnectBeforeHeaders('before headers', '/v1/chat/completions');
    dspyEnabled = true;
    await disconnectBeforeHeaders('worker awaiting response', '/dspy/chat/stream');
    dspyEnabled = false;
    await disconnectBeforeHeaders('check my budget', '/dspy/chat');

    const stopped = new AbortController();
    const a = await open('stop after partial', stopped.signal);
    const reader = a.body.getReader();
    assert.match(Buffer.from((await reader.read()).value).toString(), /partial/);
    const running = open('keep this turn');
    const keep = await nextTurn('keep this turn');
    stopped.abort();
    await assert.rejects(reader.read(), { name: 'AbortError' });
    assert.equal(await turns.get('stop after partial').closed, true);
    assert.deepEqual(keep.messages.map(m => m.content), ['synthetic prompt', 'keep this turn']);
    keep.finish();
    const response = await running;
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const events = (await response.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
    assert.deepEqual(events, [
      { content: 'partial ', done: false },
      { content: 'complete', done: false },
      { content: '', done: true, commands: [{ type: 'synthetic' }] },
    ]);
    assert.equal(await keep.closed, false);
    assert.deepEqual(parsed, ['partial complete']);
    assert.deepEqual(saved.map(pair => pair.map(m => m.content)), [['keep this turn', 'partial complete']]);
    assert.equal(commandRuns, 0);
    console.log('PASS: overview client disconnect cancels OpenAI, DSPy and routed specialist HTTP; concurrent normal SSE completes and persists alone.');
  } finally {
    clearTimeout(timeout);
    if (app) await app.close();
    provider.closeAllConnections();
    provider.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
