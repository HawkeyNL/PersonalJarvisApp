import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_MONTHLY_BUDGET_CENTS, budgetEditable, budgetIssue, budgetReason, centsInput, formatCents, parseEuroCents,
} from "../src/monthlyBudget.ts";

test("euros parse to integer cents with a dot or comma and at most two decimals", () => {
  for (const [text, cents] of [
    ["120", 12_000], ["12,50", 1_250], ["12.5", 1_250], ["0", 0], ["0.01", 1], [" 500.00 ", 50_000], ["007", 700],
  ]) assert.equal(parseEuroCents(text), cents, text);
  for (const text of ["", "12.505", "-1", "+1", "1e3", "1,000.00", "12.", ".5", "€12", "12 50", "NaN", "Infinity", "12345678"]) {
    assert.equal(parseEuroCents(text), null, text);
  }
});

test("limits mirror Core: soft <= hard <= €500, zero allowed", () => {
  assert.equal(MAX_MONTHLY_BUDGET_CENTS, 50_000);
  assert.equal(budgetIssue(0, 0), null);
  assert.equal(budgetIssue(50_000, 50_000), null);
  assert.equal(budgetIssue(12_000, 0), null);
  assert.match(budgetIssue(50_001, 0), /at most €500\.00/);
  assert.match(budgetIssue(100, 101), /soft budget/);
  assert.match(budgetIssue(null, 0), /euros/);
  assert.match(budgetIssue(10_000, 0, 5_000), /at most €50\.00/);
});

test("editor shows only for a Core that accepts the signed budget", () => {
  assert.equal(budgetEditable(undefined), false);
  assert.equal(budgetEditable({}), false);
  assert.equal(budgetEditable({ budget_mutation: "unavailable", budget_sha256: "ab" }), false);
  assert.equal(budgetEditable({ budget_mutation: "device-signed-budget-v1", budget_sha256: null }), false);
  assert.equal(budgetEditable({ budget_mutation: "device-signed-budget-v1", budget_sha256: "ab" }), true);
});

test("formatting round-trips through the parser", () => {
  assert.equal(formatCents(12_000), "€120.00");
  assert.equal(formatCents(5), "€0.05");
  for (const cents of [0, 5, 1_250, 12_000, 50_000]) assert.equal(parseEuroCents(centsInput(cents)), cents);
  assert.equal(centsInput(12_000), "120");
  assert.equal(budgetReason(null), null);
  assert.match(budgetReason("budget_invalid"), /Set the budget again/);
  assert.match(budgetReason("budget_unsafe"), /Home Node/);
});
