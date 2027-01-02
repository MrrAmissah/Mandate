// The deployment controls these labels. Verify the running digest independently.
export function deploymentScope(env) {
  const { MANDATE_RELEASE_TARGET:target, MANDATE_RELEASE_COMMIT:commit, MANDATE_IMAGE:ref } = env;
  const image = typeof ref === 'string' && /^[^@\s]+@(sha256:[a-f0-9]{64})$/.exec(ref)?.[1];
  if (typeof target !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,95}$/.test(target) ||
      typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit) || !image) {
    throw Error('Release evidence requires a target, full revision and digest-pinned image.');
  }
  return { target, commit, image };
}

export function evidenceSample(sample, scope, phase) {
  if (!['review','promotion'].includes(phase)) throw Error('Unknown evidence phase.');
  return { ...sample, ...scope, phase };
}

export function checkSample(result, scope, phase, reviewedAt, now) {
  const checked = typeof result.checkedAt === 'string' ? Date.parse(result.checkedAt) : NaN;
  const review = Date.parse(reviewedAt);
  const timely = phase === 'review'
    ? checked <= review && review - checked <= 300000
    : phase === 'promotion' && checked > review && checked <= now && now - checked <= 60000;
  if (!timely || new Date(checked).toISOString() !== result.checkedAt ||
      result.phase !== phase || result.event !== 'mandate.monitor' || result.ok !== true ||
      !Array.isArray(result.alerts) || result.alerts.length ||
      result.target !== scope.target || result.commit !== scope.commit || result.image !== scope.image) {
    throw Error('Invalid release monitor sample.');
  }
}
