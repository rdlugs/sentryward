-- AlterTable
ALTER TABLE "findings" ADD COLUMN     "reactions_down" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reactions_read_at" TIMESTAMPTZ,
ADD COLUMN     "reactions_up" INTEGER NOT NULL DEFAULT 0;
