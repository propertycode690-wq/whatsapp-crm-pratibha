-- WhatsApp users who hide their phone number are identified by a business-scoped user ID of up to
-- 131 characters. Widening only: no data is modified.
ALTER TABLE "Conversation" ALTER COLUMN "externalContactId" TYPE VARCHAR(160);
