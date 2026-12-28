/** Portable wire types for /api/decision-requests. No server dependencies. */
export interface DecisionRequester {
  workerId: string;
  displayName: string;
  portraitUrl: string | null;
}

export interface DecisionWorkItem {
  id: string;
  title: string;
  status: 'blocked' | 'ready' | 'in_progress' | 'completed';
}

export interface DecisionOption {
  id: string;
  label: string;
}

interface DecisionRequestBase {
  id: string;
  goalId: string;
  version: number;
  requester: DecisionRequester;
  prompt: string;
  reason: string;
  options: DecisionOption[];
  affectedWork: DecisionWorkItem[];
  createdAt: string;
}

export type DecisionRequest = DecisionRequestBase & (
  | { status: 'pending'; answer: null; supersededById: null }
  | { status: 'answered'; answer: DecisionAnswer; supersededById: null }
  | { status: 'superseded'; answer: null; supersededById: string }
);

export interface DecisionAnswer {
  optionId: string;
  answeredAt: string;
}

export interface SubmitDecisionAnswer {
  /** Version displayed when the owner reviewed the decision. */
  version: number;
  optionId: string;
  /** Reuse for retries of the same submission. */
  idempotencyKey: string;
}
