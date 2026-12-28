import type { DecisionRequest, SubmitDecisionAnswer } from '../../src/modules/decisions/decision.contract';

export const pendingWebsiteDecision = {
  id: 'website-homepage',
  goalId: 'launch-a-website',
  version: 1,
  requester: { workerId: 'neon-design', displayName: 'Neon', portraitUrl: null },
  prompt: 'Which homepage direction should we ship?',
  reason: 'Design and implementation are waiting on the same direction.',
  options: [{ id: 'editorial', label: 'Editorial' }, { id: 'minimal', label: 'Minimal' }],
  affectedWork: [
    { id: 'design-homepage', title: 'Design homepage', status: 'blocked' },
    { id: 'build-homepage', title: 'Build homepage', status: 'blocked' },
  ],
  createdAt: '2026-12-27T04:00:00.000Z',
  status: 'pending',
  answer: null,
  supersededById: null,
} satisfies DecisionRequest;

export const websiteAnswer = {
  version: 1, optionId: 'editorial', idempotencyKey: 'website-choice-1',
} satisfies SubmitDecisionAnswer;

export const answeredWebsiteDecision = {
  ...pendingWebsiteDecision,
  version: 2,
  status: 'answered',
  answer: { optionId: 'editorial', answeredAt: '2026-12-27T04:05:00.000Z' },
  affectedWork: pendingWebsiteDecision.affectedWork.map(item => ({ ...item, status: 'ready' as const })),
} satisfies DecisionRequest;

export const supersededWebsiteDecision = {
  ...pendingWebsiteDecision,
  version: 2,
  status: 'superseded',
  supersededById: 'website-homepage-revised',
} satisfies DecisionRequest;

export const replacementWebsiteDecision = {
  ...pendingWebsiteDecision,
  id: supersededWebsiteDecision.supersededById,
  prompt: 'Which homepage direction should we prototype first?',
} satisfies DecisionRequest;
