-- CreateTable
CREATE TABLE "library_rule_adoptions" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "repository_id" UUID,
    "directory_path" TEXT,
    "target_key" TEXT NOT NULL,
    "rule_id" TEXT NOT NULL,
    "library_rule_id" TEXT NOT NULL,
    "library_version" INTEGER NOT NULL,
    "added_by_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "library_rule_adoptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "library_rule_adoptions_repository_id_idx" ON "library_rule_adoptions"("repository_id");

-- CreateIndex
CREATE UNIQUE INDEX "library_rule_adoptions_workspace_id_target_key_rule_id_key" ON "library_rule_adoptions"("workspace_id", "target_key", "rule_id");

-- AddForeignKey
ALTER TABLE "library_rule_adoptions" ADD CONSTRAINT "library_rule_adoptions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_rule_adoptions" ADD CONSTRAINT "library_rule_adoptions_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
