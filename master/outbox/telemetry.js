let newrelic = null;
try { newrelic = require('newrelic'); } catch { newrelic = null; }

function recordLag({ pending, failed, oldestPendingAgeMs }) {
  if (!newrelic) return;
  newrelic.recordMetric('Custom/Outbox/OldestPendingAgeMs', oldestPendingAgeMs);
  newrelic.recordMetric('Custom/Outbox/Pending', pending);
  newrelic.recordMetric('Custom/Outbox/Failed', failed);
  newrelic.recordCustomEvent('OutboxLag', { pending, failed, oldestPendingAgeMs });
}

module.exports = { recordLag };
