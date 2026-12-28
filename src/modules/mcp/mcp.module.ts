import { teamConnectorHost } from './team-connector-host';
import { TEAM_CONNECTOR_HOST } from './team-connector-reviews';
import { WorkroomPrivateClaimRuntime } from '../workroom/workroom-private-claim.runtime';
import { WorkroomOwnerPairingController } from './workroom-owner-pairing.controller';
import { WorkroomOwnerPairingRuntime } from './workroom-owner-pairing.runtime';
import { WorkroomAgentReadsController } from '../workroom/workroom-agent-reads.controller';
import { WorkroomOwnerPilotController } from './workroom-owner-pilot.controller';
import { ProjectLinksController } from './project-links.controller';
import { ConfigService } from '@nestjs/config';
import { ombCandidates } from './omb-candidates';
import { TEAM_CANDIDATES, TeamAccessController } from './team-access.controller';
import { Module } from '@nestjs/common';
import { GoalsModule } from '../goals/goals.module';
import { McpAuthGuard } from './mcp-auth.guard';
import { McpController } from './mcp.controller';
import { McpServerFactory } from './mcp-server.factory';
import { AuthModule } from '../auth/auth.module';
import { McpOAuthController } from './mcp-oauth.controller';
import { WishlistModule } from '../wishlist/wishlist.module';
import { TodosModule } from '../todos/todos.module';

@Module({
  imports: [GoalsModule, AuthModule, WishlistModule, TodosModule],
  controllers: [McpController, McpOAuthController, TeamAccessController, ProjectLinksController, WorkroomAgentReadsController, WorkroomOwnerPilotController, WorkroomOwnerPairingController],
  providers: [McpAuthGuard, McpServerFactory, WorkroomOwnerPairingRuntime, WorkroomPrivateClaimRuntime,
    { provide: TEAM_CONNECTOR_HOST, inject: [ConfigService], useFactory: teamConnectorHost },
    { provide: TEAM_CANDIDATES, inject: [ConfigService], useFactory: ombCandidates },
  ],
})
export class McpModule {}
