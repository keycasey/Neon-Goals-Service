import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DecisionsController } from './decisions.controller';
import { WorkroomController } from './workroom.controller';
import { DecisionsService } from './decisions.service';

@Module({ imports: [AuthModule], controllers: [DecisionsController, WorkroomController], providers: [DecisionsService], exports: [DecisionsService] })
export class DecisionsModule {}
