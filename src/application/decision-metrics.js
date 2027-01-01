// Response counts include successful idempotent replays. Use durable audit
// events for distinct decisions. No caller strings become labels.
export function createDecisionMetrics(write) {
  const counts = { ALLOW: 0, DENY: 0, REQUIRE_APPROVAL: 0 };
  return {
    observe(decision) {
      if (!Object.hasOwn(counts, decision.outcome)) return;
      counts[decision.outcome]++;
      write({ event: 'authorization.response', outcome: decision.outcome,
        reason: /^[A-Z_]{1,64}$/.test(decision.reasonCode) ? decision.reasonCode : 'OTHER' });
    },
    snapshot() {
      return { event: 'authorization.responses_total', counts: { ...counts } };
    }
  };
}
