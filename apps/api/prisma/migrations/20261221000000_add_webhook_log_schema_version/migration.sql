-- Record the event contract type and schema version on each webhook delivery log row (#1211).
-- Both columns are nullable, so existing rows and the current writer stay valid.
ALTER TABLE "WebhookLog" ADD COLUMN "eventType" TEXT,
ADD COLUMN "schemaVersion" INTEGER;
