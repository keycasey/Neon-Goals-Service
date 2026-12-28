import type { DecisionRequester, DecisionWorkItem } from './decision.contract';

/** GET /api/workroom/board; JWT owner scope, with no owner selector. */
export interface WorkroomBoard {
  items: WorkroomItem[];
  workers: WorkroomWorker[];
}

export interface WorkroomItem extends DecisionWorkItem {
  goalId: string;
  points: number;
  assignedWorkerId: string | null;
  assignmentVersion: number;
  decisionRequestIds: string[];
}

export interface WorkroomWorker extends DecisionRequester {
  assignedUnfinishedPoints: number;
  capacityPoints: number;
}
