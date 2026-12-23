-- Composite indexes supporting workspace-scoped Notification Delivery Activity Center (#1212):
--   1. (createdAt, id) supports stable keyset cursor pagination while new deliveries arrive.
--   2. (channel, status, createdAt) supports filtered channel/status/time-window queries.
-- Both indexes are created CONCURRENTLY so deployments do not take write locks on NotificationDelivery.

CREATE INDEX CONCURRENTLY IF NOT EXISTS "NotificationDelivery_createdAt_id_idx"
  ON "NotificationDelivery"("createdAt", "id");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "NotificationDelivery_channel_status_createdAt_idx"
  ON "NotificationDelivery"("channel", "status", "createdAt");
