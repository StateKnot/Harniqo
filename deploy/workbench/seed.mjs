import {isHarness} from '../../packages/client/harness-id.ts';
export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

function fields(value, required) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === required.length && required.every(key => Object.hasOwn(value, key));
}

const emptyProfile=['organizationId','projectId','budgetPolicyId'];
export function isProjectProfile(profile) { return fields(profile,emptyProfile); }

export function validateSeed(seed,{beforeOpenCodeProvision=false,beforeOctopProvision=false}={}) {
  const needsThread=seed?.profile?.harness==='octop' && !beforeOctopProvision;
  const needsSession=seed?.profile?.harness==='opencode' && !beforeOpenCodeProvision;
  const projectOnly=isProjectProfile(seed?.profile);
  const profileFields = projectOnly ? emptyProfile : [
    'organizationId', 'projectId', 'principalId', 'sessionId', 'workspaceId', 'deploymentId',
    'executionTargetId', 'runtimeInstanceId', 'harnessReleaseId', 'platformEpoch',
    'deploymentRevisionId', 'configurationRevisionId', 'inputSnapshotId', 'budgetPolicyId', 'name',
    ...(['openclaw','opencode','octop'].includes(seed?.profile?.harness) && seed.profile.outputApproval===true ? ['outputApproval'] : []),
    ...(needsSession?['opencodeSessionId']:[]),
    ...(needsThread?['octopThreadId']:[]),
    ...(isHarness(seed?.profile?.harness) ? ['harness'] : []),
  ];
  if (!fields(seed, ['profile', 'identities', 'budget']) || !fields(seed.profile, profileFields)
    || (needsSession && (typeof seed.profile.opencodeSessionId!=='string' || !/^ses_[a-zA-Z0-9]{26}$/u.test(seed.profile.opencodeSessionId)))
    || (needsThread && (typeof seed.profile.octopThreadId!=='string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/u.test(seed.profile.octopThreadId)))
    || !profileFields.filter(key => key !== 'octopThreadId' && key !== 'opencodeSessionId' && key !== 'name' && key !== 'harness' && key !== 'outputApproval').every(key => uuid.test(seed.profile[key]))
    || (!projectOnly && (typeof seed.profile.name !== 'string' || !seed.profile.name.trim() || seed.profile.name.length > 128))
    || !Array.isArray(seed.identities) || seed.identities.length < 1 || seed.identities.length > 32
    || !fields(seed.budget, ['organizationRunLimit', 'projectRunLimit', 'concurrentLimit'])
    || !Object.values(seed.budget).every(value => Number.isSafeInteger(value) && value > 0)
    || seed.budget.concurrentLimit > Math.min(seed.budget.organizationRunLimit, seed.budget.projectRunLimit)) {
    throw new Error('INVALID_SEED');
  }
  for (const identity of seed.identities) {
    if (!fields(identity, ['issuer', 'subject', 'principalId', 'canRead', 'canSubmit'])
      || typeof identity.issuer !== 'string' || !/^https:\/\/[^?#@\\\s]+$/u.test(identity.issuer)
      || typeof identity.subject !== 'string' || !identity.subject || identity.subject.length > 255
      || !uuid.test(identity.principalId) || typeof identity.canRead !== 'boolean'
      || typeof identity.canSubmit !== 'boolean' || identity.canSubmit && !identity.canRead) {
      throw new Error('INVALID_SEED_IDENTITY');
    }
  }
  if (projectOnly && !seed.identities.some(identity=>identity.canRead)) throw new Error('READABLE_MEMBER_REQUIRED');
  if (!projectOnly && !seed.identities.some(identity => identity.principalId === seed.profile.principalId && identity.canSubmit)) {
    throw new Error('PRIMARY_PRINCIPAL_NOT_GRANTED');
  }
}
