import { Router } from "express";
import {
  addPackFromLibrary,
  addRuleFromLibrary,
  getLibraryRuleDetail,
  listLibrary,
  listLibraryPacks,
} from "../controllers/rulesLibrary.controller.ts";
import { userLimiter } from "../middleware/apiLimiter.ts";
import { requireAuth } from "../middleware/requireAuth.ts";
import { requireWorkspace, requireWorkspaceRole } from "../middleware/requireWorkspace.ts";

export const rulesLibraryRouter = Router();

rulesLibraryRouter.use(userLimiter, requireAuth, requireWorkspace);
rulesLibraryRouter.get("/", listLibrary);
// Before "/:id", so "packs" is never read as a rule id.
rulesLibraryRouter.get("/packs", listLibraryPacks);
rulesLibraryRouter.post("/packs/:pack/add", requireWorkspaceRole("admin"), addPackFromLibrary);
rulesLibraryRouter.get("/:id", getLibraryRuleDetail);
rulesLibraryRouter.post("/:id/add", requireWorkspaceRole("admin"), addRuleFromLibrary);
