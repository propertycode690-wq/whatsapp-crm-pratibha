-- AI-2: website knowledge source metadata (additive, nullable).
ALTER TABLE "AiKnowledgeItem" ADD COLUMN "sourceUrl" VARCHAR(2048);
ALTER TABLE "AiKnowledgeItem" ADD COLUMN "sourceMeta" JSONB;
CREATE INDEX "AiKnowledgeItem_customerId_sourceUrl_idx" ON "AiKnowledgeItem"("customerId", "sourceUrl");
