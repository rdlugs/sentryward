import { Router } from "express";
import { integrations } from "../services/integrations";

export const router = Router();

// Errors are { message: <CODE> } across the API; clients switch on message.
router.post("/api/integrations/:id/connect", async (req, res) => {
  const integration = await integrations.find(req.params.id);
  if (!integration) return res.status(404).json({ message: "INTEGRATION_NOT_FOUND" });
  if (!integration.approved) return res.status(403).json({ message: "INTEGRATION_NOT_APPROVED" });
  await integrations.connect(integration);
  res.status(204).end();
});
