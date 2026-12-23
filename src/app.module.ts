import { Module, NestModule, MiddlewareConsumer } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { PrismaModule } from './config/prisma.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { GoalsModule } from './modules/goals/goals.module';
import { ChatsModule } from './modules/chats/chats.module';
import { AiModule } from './modules/ai/ai.module';
import { BrowserUseModule } from './modules/browser-use/browser-use.module';
import { ScraperModule } from './modules/scraper/scraper.module';
import { PlaidModule } from './modules/plaid/plaid.module';
import { ExtractionModule } from './modules/extraction/extraction.module';
import { ProjectionsModule } from './modules/projections/projections.module';
import { LoggerMiddleware } from './common/middleware/logger.middleware';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { validateEnvironment } from './config/env.validation';
import { HealthController } from './health.controller';
import { WorkroomProjectsController } from "./modules/workroom/workroom-projects.controller";
import { McpModule } from './modules/mcp/mcp.module';
import { WishlistModule } from './modules/wishlist/wishlist.module';
import { TodosModule } from './modules/todos/todos.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnvironment,
    }),
    ThrottlerModule.forRoot([{
      ttl: 60000, // Time-to-live in milliseconds (1 minute)
      limit: 10,  // Maximum number of requests within the TTL
    }]),
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    UsersModule,
    GoalsModule,
    ChatsModule,
    AiModule,
    BrowserUseModule,
    ScraperModule,
    PlaidModule,
    ExtractionModule,
    ProjectionsModule,
    McpModule,
    WishlistModule,
    TodosModule,
  ],
  controllers: [HealthController, WorkroomProjectsController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(LoggerMiddleware)
      .forRoutes('*'); // Apply to all routes
  }
}
