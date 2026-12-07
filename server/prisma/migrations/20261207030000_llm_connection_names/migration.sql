-- Several connections per provider, told apart by a name that configs refer
-- to. Existing rows were unique per provider, so naming them after it cannot
-- collide, and settings that already say `connection: openai` keep resolving
-- to the same row. llm_provider_order held provider ids, which are now those
-- rows' names, so it keeps its meaning as the order of connection names.

-- AlterTable
ALTER TABLE "llm_credentials" ADD COLUMN "name" TEXT;
UPDATE "llm_credentials" SET "name" = "provider";
ALTER TABLE "llm_credentials" ALTER COLUMN "name" SET NOT NULL;

-- DropIndex
DROP INDEX "llm_credentials_workspace_id_provider_key";

-- CreateIndex
CREATE UNIQUE INDEX "llm_credentials_workspace_id_name_key" ON "llm_credentials"("workspace_id", "name");

-- CreateIndex
CREATE INDEX "llm_credentials_workspace_id_provider_idx" ON "llm_credentials"("workspace_id", "provider");
