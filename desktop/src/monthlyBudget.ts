// Pure helpers for the monthly budget editor. No Vue or Tauri imports, so
// behavioral tests can load this file directly. The native command validates
// again, builds the OS prompt from the amounts and signs Core's payload.

/** Core `MAX_MONTHLY_BUDGET_CENTS` (€500), used when Core omits it. */
export const MAX_MONTHLY_BUDGET_CENTS = 50_000;

export type BudgetPolicy = {
  budget?: { monthly_hard_cents: number; monthly_soft_cents: number } | null;
  budget_source?: "file" | "core_env" | null;
  budget_sha256?: string | null;
  budget_unavailable_reason?: string | null;
  budget_mutation?: string;
  budget_max_cents?: number;
};

/** The editor is shown only to a Core that accepts the signed budget. */
export const budgetEditable = (policy: BudgetPolicy | null | undefined) =>
  policy?.budget_mutation === "device-signed-budget-v1" && !!policy.budget_sha256;

/** Whole euros with at most two decimals, "," or "." as separator, to cents.
 *  Null for anything else (signs, exponents, thousands separators, empty). */
export function parseEuroCents(text: string): number | null {
  const match = /^(\d{1,7})(?:[.,](\d{1,2}))?$/.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

export const formatCents = (cents: number) => `€${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

/** Text for an input: whole euros stay short. */
export const centsInput = (cents: number) => (cents % 100 ? formatCents(cents).slice(1) : String(cents / 100));

/** First reason the amounts cannot be signed, or null. Mirrors Core's
 *  `MonthlyBudget::validate`: soft <= hard <= max. */
export function budgetIssue(hard: number | null, soft: number | null, max = MAX_MONTHLY_BUDGET_CENTS): string | null {
  if (hard === null || soft === null) return "Enter amounts in euros, with at most two decimals.";
  if (hard > max) return `The hard budget can be at most ${formatCents(max)}.`;
  if (soft > hard) return "The soft budget cannot be higher than the hard budget.";
  return null;
}

export const budgetSourceLabel = (source: BudgetPolicy["budget_source"]) =>
  source === "file" ? "Set in app" : source === "core_env" ? "Core default" : "Unknown";

/** Why Core reports no usable saved budget, or null. */
export function budgetReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  if (reason === "budget_reload_required") return "The live budget differs from the saved budget. Set the budget again to make them match.";
  if (reason === "budget_invalid") return "The saved budget is invalid, so paid APIs are off. Set the budget again to repair it.";
  return "The saved budget cannot be read safely, so paid APIs are off. Repair it on the Home Node.";
}
