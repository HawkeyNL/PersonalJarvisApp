import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { RULES, limitRule, targetsRule } from "../src/copierRules.ts";
import { LIMIT_FIELDS, defaultForm } from "../src/copierSetup.ts";
import { CLOSED, isOpen, nextTip, tipPlace } from "../src/infoTip.ts";

const read = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const after = (...events) => events.reduce(nextTip, CLOSED);

test("an explanation opens on hover, focus and press, and closes when asked", () => {
  for (const open of [["enter"], ["focus"], ["press"], ["enter", "press"], ["enter", "press", "leave"], ["focus", "press"], ["enter", "focus", "leave"]]) assert.ok(isOpen(after(...open)), open.join());
  for (const closed of [["enter", "leave"], ["focus", "blur"], ["press", "press"], ["enter", "press", "press"], ["press", "blur"], ["enter", "focus", "press", "close"]]) assert.ok(!isOpen(after(...closed)), closed.join());
});

test("an explanation stays in the window", () => {
  const tip = { width: 320, height: 140 };
  for (const view of [{ width: 420, height: 600 }, { width: 1280, height: 900 }]) {
    for (const left of [0, 200, view.width - 24]) {
      for (const top of [0, 300, view.height - 24]) {
        const at = tipPlace({ left, top, bottom: top + 24 }, tip, view);
        assert.ok(at.left >= 8 && at.left + tip.width <= view.width - 8, `${left}`);
        assert.ok(at.top >= 8 && at.top + tip.height <= view.height - 8, `${top}`);
        assert.ok(at.top >= top + 24 || at.top + tip.height <= top, "it never covers its button");
      }
    }
  }
});

test("the i is a named button, linked to its text, that Escape closes alone", () => {
  const source = read("components/InfoTip.vue");
  assert.match(source, /<button [^>]*type="button" :aria-label="`About \$\{about\}`" :aria-describedby="id"/);
  assert.match(source, /:id="id" [^>]*role="tooltip"/);
  assert.match(source, /event\.stopPropagation\(\);\s+close\(\);/);
});

test("every limit has an explanation, and the form shows it", () => {
  const form = defaultForm("simulation");
  const texts = LIMIT_FIELDS.map((f) => limitRule(f.key, form));
  assert.equal(new Set(texts).size, LIMIT_FIELDS.length);
  for (const text of [...texts, targetsRule(form), ...Object.values(RULES)]) {
    assert.ok(text.length > 60 && text.length < 540 && /[.]$/.test(text), text);
    assert.doesNotMatch(text, /NaN|undefined|null/);
  }
  const mandate = read("components/copier/CopierMandateForm.vue");
  assert.match(mandate, /<InfoTip :about="f\.label" :text="limitRule\(f\.key, form\)"/);
  const pages = ["components/copier/CopierMandateForm.vue", "components/copier/CopierStop.vue", "components/copier/CopierHalt.vue", "views/TradingCopierChannel.vue"].map(read).join("\n");
  for (const key of Object.keys(RULES)) assert.ok(pages.includes(`RULES.${key}`), `${key} is shown`);
});

// Core (copier/config.rs ExitConfig, reader.rs): a revoked approval still reads
// what belongs to an open trade, and never opens one.
test("a revoked device stops new trades, not the following of open ones", () => {
  assert.match(RULES.approval, /nothing new is copied\. An entry that already waits can still open; stop the channel to cancel it\. Open trades are still followed in simulation: .* edits and deletions/);
});

// What a field's name does not tell, from Core's code.
test("the explanations follow the broker, not the name of the field", () => {
  // exec.rs reads WEEX's own maintenance margin; without it 10, or no live trade.
  assert.match(limitRule("maintenance_margin_pct"), /uses the higher of the two .* simulation counts with 10% and live skips the signal/);
  // entry.rs: IOC with a cap for a market leg, GTC at its own price for the others.
  assert.match(limitRule("slippage_bps"), /^An entry at the market price .* is cancelled\. A signal with its own price never gets a worse price than that, and what does not fill keeps waiting\./);
  assert.match(RULES.changes, /a cancellation, or given another stop before anything has filled\. No new entry is placed then\./);
  assert.match(limitRule("daily_loss_pct"), /Trades that are open stay open\. An open trade counts with its full starting risk until it closes, also when its stop is already at the entry\./);
  assert.match(limitRule("cooldown_after_losses"), /stopped at its entry without an earlier profit counts as a loss, because of the fees\./);
  assert.match(limitRule("max_leverage"), /little free balance, a lower leverage also makes the trade smaller/);
  assert.match(RULES.halt, /targets that were not placed yet wait until the halt ends/);
  assert.match(RULES.followups, /in simulation only/);
  assert.match(RULES.followups, /After 10 minutes only a message that closes the whole trade still counts; it also waits for a working WEEX key\./);
  assert.match(RULES.approval, /Limits that the device signed stay valid until you also run sudo jarvis devices revoke/);
  // Needed to decide, so it is also in the question itself.
  assert.match(read("components/copier/CopierHalt.vue"), /<li>A copied position that you added to yourself is left alone\. You cannot resume until you close it on WEEX\.<\/li>/);
});

test("an example uses the filled-in value, and only a valid one", () => {
  const form = defaultForm("production");
  const at = (key, value) => limitRule(key, { ...form, limits: { ...form.limits, [key]: value } });
  assert.match(at("risk_per_trade_pct", "0,5"), /With 0\.5% and an equity of 1,000 USDT, that is 5 USDT\.$/);
  // Core compares the loss with what is left: 10% is 1/11, 100% is half.
  assert.match(at("weekly_loss_pct", "10"), /10% is reached after losing about 9\.1%/);
  assert.match(at("weekly_loss_pct", "100"), /100% is reached after losing about 50%/);
  assert.match(at("slippage_bps", "30"), /at most 50,150\.$/);
  assert.match(at("stop_slippage_bps", "100"), /counts as 49,500\.$/);
  assert.match(at("max_entry_deviation_bps", "50"), /at most about 250 away\.$/);
  assert.match(at("sl_min_distance_pct", "0.2"), /at least 100 away\.$/);
  assert.match(at("cooldown_ms", "240"), /that is 4 hours\.$/);
  assert.match(at("cooldown_ms", "0"), /there is no break\.$/);
  for (const bad of ["", "x", "0", "101"]) assert.equal(at("weekly_loss_pct", bad), limitRule("weekly_loss_pct"), bad);
  assert.match(targetsRule({ ...form, targets: ["50", "30", "", "", ""] }), /these values 20% runs on/);
  assert.doesNotMatch(targetsRule({ ...form, targets: ["50", "60", "", "", ""] }), /these values/);
});
