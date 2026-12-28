// Internal receipt policy only. Callers must obtain identities, GitHub check
// results and deployment/runtime evidence from authenticated control-plane
// adapters, not issue text, agent prose, or user-submitted JSON.
type Target = Readonly<{ projectId: string; repositoryId: string; issueNumber: number }>;
type Principal = Readonly<{ issuer: string; subject: string }>;
type Release = Readonly<{ commit: string; artifact: string }>;
type Fix = Target & Release & Readonly<{
  principal: Principal; runId: string; regressionRunId: string;
  regressionStatus: 'passed' | 'failed'; testedAt: number;
}>;
type Deployment = Target & Release & Readonly<{
  deploymentId: string; environment: string; authorized: boolean;
  status: 'healthy' | 'failed' | 'rolled-back'; deployedAt: number;
}>;
type Verification = Target & Release & Readonly<{
  principal: Principal; runId: string; deploymentId: string;
  result: 'passed' | 'failed'; observedAt: number;
}>;
type LiveRelease = Release & Readonly<{
  deploymentId: string; environment: string; observedAt: number; healthy: boolean;
}>;

const matchTarget = (a: Target, b: Target) =>
  a.projectId === b.projectId && a.repositoryId === b.repositoryId && a.issueNumber === b.issueNumber;
const matchRelease = (a: Release, b: Release) => a.commit === b.commit && a.artifact === b.artifact;
const samePrincipal = (a: Principal, b: Principal) => a.issuer === b.issuer && a.subject === b.subject;
const validPrincipal = (p: Principal) => !!p.issuer.trim() && !!p.subject.trim();
const validRelease = (r: Release) => /^[0-9a-f]{40}$/.test(r.commit) && /^sha256:[0-9a-f]{64}$/.test(r.artifact)
  && r.commit.length === 40 && r.artifact.length === 71;
const validTime = (time: number, now: number) => Number.isSafeInteger(time) && time > 0 && time <= now;
const freshLive = 60_000;

type Decision = Readonly<{ disposition: 'eligible'; repositoryId: string; issueNumber: number; deploymentId: string }>
  | Readonly<{ disposition: 'hold'; reason: 'target' | 'regression' | 'deployment' | 'independent-verification' | 'live-release' }>;

// Deliberately does not close a GitHub issue or change Workroom task state.
// Only an authorized closure consumer can act on a freshly evaluated decision.
export function evaluateWorkroomClosure(input: Readonly<{
  target: Target; environment: string;
  assignedFixer: Principal; assignedVerifier: Principal;
  fix?: Fix; deployment?: Deployment; verification?: Verification; live?: LiveRelease;
}>, now = Date.now()): Decision {
  const { target, environment, assignedFixer, assignedVerifier, fix, deployment, verification, live } = input;
  if (!target.projectId.trim() || !target.repositoryId.trim() || !Number.isSafeInteger(target.issueNumber)
    || target.issueNumber < 1 || !environment.trim()
    || [fix, deployment, verification].some(receipt => receipt && !matchTarget(receipt, target))) {
    return { disposition: 'hold', reason: 'target' };
  }
  if (!fix || !validPrincipal(assignedFixer) || !samePrincipal(assignedFixer, fix.principal)
    || !fix.runId.trim() || !fix.regressionRunId.trim() || fix.regressionStatus !== 'passed'
    || !validRelease(fix) || !validTime(fix.testedAt, now)) return { disposition: 'hold', reason: 'regression' };

  if (!deployment || !deployment.authorized || deployment.status !== 'healthy'
    || !deployment.deploymentId.trim() || deployment.environment !== environment
    || !matchRelease(deployment, fix) || !validTime(deployment.deployedAt, now)
    || deployment.deployedAt < fix.testedAt) return { disposition: 'hold', reason: 'deployment' };

  if (!verification || !validPrincipal(assignedVerifier) || !samePrincipal(assignedVerifier, verification.principal)
    || samePrincipal(fix.principal, verification.principal) || !verification.runId.trim()
    || verification.runId === fix.runId || verification.result !== 'passed'
    || verification.deploymentId !== deployment.deploymentId || !matchRelease(verification, fix)
    || !validTime(verification.observedAt, now) || verification.observedAt <= deployment.deployedAt) {
    return { disposition: 'hold', reason: 'independent-verification' };
  }

  if (!live || !live.healthy || live.environment !== environment || live.deploymentId !== deployment.deploymentId
    || !matchRelease(live, fix) || !validTime(live.observedAt, now) || live.observedAt < verification.observedAt
    || now - live.observedAt > freshLive) return { disposition: 'hold', reason: 'live-release' };

  return { disposition: 'eligible', repositoryId: target.repositoryId, issueNumber: target.issueNumber,
    deploymentId: deployment.deploymentId };
}
