-- Add emailSnoozedUntil for the one-click RFC 8058 email snooze action (#1129).
ALTER TABLE "NotificationPreference" ADD COLUMN "emailSnoozedUntil" TIMESTAMP(3);
