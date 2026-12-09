-- Per-user idle-thread recap view and dismissal watermarks on agent_conversation_reviews.
-- Additive, DSQL-safe, no backfill, no index (reuses existing unique (conversation_id, user_id) index).
ALTER TABLE "agent_conversation_reviews" ADD COLUMN IF NOT EXISTS "last_viewed_at" TIMESTAMP(3);
ALTER TABLE "agent_conversation_reviews" ADD COLUMN IF NOT EXISTS "last_viewed_message_id" UUID;
ALTER TABLE "agent_conversation_reviews" ADD COLUMN IF NOT EXISTS "recap_dismissed_for_updated_at" TIMESTAMP(3);
