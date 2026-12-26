-- INT-2: optional HMAC request signing per workspace API key (additive, nullable/defaulted).
ALTER TABLE "WorkspaceApiKey" ADD COLUMN "signingSecretEncrypted" TEXT;
ALTER TABLE "WorkspaceApiKey" ADD COLUMN "signatureRequired" BOOLEAN NOT NULL DEFAULT false;
