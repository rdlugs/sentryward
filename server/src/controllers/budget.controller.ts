import type { Request, Response } from "express";
import { HttpError } from "../lib/httpError.ts";
import { prisma } from "../lib/prisma.ts";
import { saveBudgetSchema } from "../schemas/budget.schema.ts";
import { budgetStatus, resetUncrossedAlerts, unpricedModels } from "../services/budget.ts";

export async function getBudget(req: Request, res: Response) {
  res.json(await budgetStatus(req.workspaceId!));
}

// Switching a budget on needs a price for every model recent reviews called:
// an unpriced call adds nothing to the spend, so alerts would come late or not
// at all, and the hard stop would let reviews through. So does switching the
// hard stop on. Changing an existing budget is not held up, since alerts are already
// running and the card warns about the calls left out. The check and the save
// run under the workspace row lock that deleteModelPrice also takes, so a price
// deleted in between cannot slip past the check.
export async function saveBudget(req: Request, res: Response) {
  const { monthlyBudgetUsd, hardStop } = saveBudgetSchema.parse(req.body);
  const workspaceId = req.workspaceId!;
  const now = new Date();
  const unpriced = await prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw<{ monthly_budget_usd: number | null; budget_hard_stop: boolean }[]>`
      SELECT monthly_budget_usd, budget_hard_stop FROM workspaces
      WHERE id = ${workspaceId}::uuid
      FOR NO KEY UPDATE
    `;
    if (!current) throw new HttpError(404, "Workspace not found");
    let unpriced: string[] | undefined;
    // Off with the budget, so a budget set again later never stops reviews
    // unless that is asked for again.
    const budgetHardStop = monthlyBudgetUsd !== null && (hardStop ?? current.budget_hard_stop);
    const newBudget = monthlyBudgetUsd !== null && current.monthly_budget_usd === null;
    if (newBudget || (budgetHardStop && !current.budget_hard_stop)) {
      unpriced = await unpricedModels(workspaceId, now, tx);
      if (unpriced.length) {
        const message = `Set a price for ${unpriced.join(", ")} under Model prices first`;
        throw new HttpError(400, message, { [newBudget ? "monthlyBudgetUsd" : "hardStop"]: [message] });
      }
    }
    await tx.workspace.update({ where: { id: workspaceId }, data: { monthlyBudgetUsd, budgetHardStop } });
    // Clearing the budget keeps the month's alerts: setting it again re-arms
    // only what that budget has not reached.
    if (monthlyBudgetUsd !== null) await resetUncrossedAlerts(tx, workspaceId, monthlyBudgetUsd, now);
    return unpriced;
  });
  res.json(await budgetStatus(workspaceId, now, unpriced));
}
