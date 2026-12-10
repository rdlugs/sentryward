-- Linked repositories a repository's reviews read as evidence. A column of
-- their own rather than a key in `settings`, so they apply while the
-- repository follows the global config.

-- AlterTable
ALTER TABLE "repositories" ADD COLUMN "linked_repositories" JSONB NOT NULL DEFAULT '[]';
