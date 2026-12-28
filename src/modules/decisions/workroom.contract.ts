import type { DecisionRequester, DecisionWorkItem } from './decision.contract';

/** GET /api/workroom/board; JWT owner scope, with no owner selector. */
export interface WorkroomBoard {
  items: (WorkroomItem | ProjectBoardItem)[];
  workers: WorkroomWorker[];
  /** Linked Epics only, not a complete project inventory. */
  linkedEpics?: ProjectBoardEpic[];
}

export interface ProjectBoardEpic {
  id: string;
  projectId: string;
  key: string;
  title: string;
  summary: string;
  criteria: string[];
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

/** Project tasks have optional estimates and no implicit personal Goal. */
export interface ProjectBoardItem extends DecisionWorkItem {
  projectId: string;
  projectTitle: string;
  epicId?: string;
  pickupAcknowledged?: boolean;
  issueNumber: number | null;
  acceptance: string;
  assignedWorkerId: string | null;
  points: number | null;
  decisionRequestIds: [];
}
