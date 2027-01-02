import { formIssues, parseNumber, runnerPct, type MandateForm } from "./copierSetup.ts";

// What each rule of the signal copier does, for the "i" next to it. Every text
// follows Core's code (crates/copier-risk, crates/copier-broker and
// jarvis-api/src/copier), not the name of the field. Change it with that code.

/** At most 4 decimals, without an exponent. */
const num = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 4 });
const EQUITY = 1000, PRICE = 50_000;
const ofEquity = (pct: number) => `With ${num(pct)}% and an equity of ${num(EQUITY)} USDT, that is ${num((EQUITY * pct) / 100)} USDT.`;
const away = (pct: number) => num((PRICE * pct) / 100);

/** Per limit what it does, and an example with its filled-in value. */
const LIMITS: Record<string, [text: string, example?: (value: number) => string]> = {
  risk_per_trade_pct: ["The size of a trade is chosen so that its stop costs at most this part of the equity, with fees and stop slippage counted in. A jump in the price past the stop can cost more.", ofEquity],
  daily_loss_pct: ["A signal is skipped when the net loss of the last 24 hours, plus the risk of the open trades and of the new one, would be more than this part of the equity at that moment. Trades that are open stay open. An open trade counts with its full starting risk until it closes, also when its stop is already at the entry.", ofEquity],
  weekly_loss_pct: [
    "A signal is skipped when its risk no longer fits in this limit. When the net loss of the last 7 days reaches this part of the equity that is left, the channel is switched off until you sign again and its waiting entries are cancelled; open trades keep their stop.",
    (v) => `Because a loss also lowers the equity, ${num(v)}% is reached after losing about ${num(Number(((v / (100 + v)) * 100).toFixed(1)))}% of what you had.`,
  ],
  max_open_positions: ["Counts every copied trade in this account that is not closed, also one whose entry still waits. At the limit a new signal is skipped, not kept for later. A contract never has two copied trades at once."],
  max_trades_per_day: ["Counts the copied trades of the last 24 hours in this account, also those whose entry never filled. At the limit new signals are skipped."],
  max_leverage: ["Each trade gets the highest leverage, up to this one, that keeps the liquidation price well behind the stop; a wide stop gets less. It does not raise the risk per trade, it only lowers the margin. With little free balance, a lower leverage also makes the trade smaller."],
  max_signal_age_ms: ["Counted from when the message was posted. An older signal is skipped, and editing the message does not make it newer.", (v) => `With ${num(v)} s, a signal that arrives later than that after a lost connection is not traded.`],
  sl_min_distance_pct: ["An entry is not placed when its stop is closer than this to the entry price or the live price. Normal price moves would hit such a stop.", (v) => `With ${num(v)}% and a price of ${num(PRICE)}, the stop must be at least ${away(v)} away.`],
  sl_max_distance_pct: ["An entry is not placed when its stop is farther than this from the entry price or the live price, or when the entry price itself is that far from the live price.", (v) => `With ${num(v)}% and a price of ${num(PRICE)}, the stop may be at most ${away(v)} away.`],
  tp_max_distance_pct: ["A signal is skipped when one of its targets is farther than this from the live price, because that is usually a misread number.", (v) => `With ${num(v)}% and a price of ${num(PRICE)}, a target may be at most ${away(v)} away.`],
  max_entry_deviation_bps: ["A signal is skipped when the live price is farther than this from its entry price, or from the nearest edge of its range. Signals that enter at the market price are not checked. 100 bps is 1%.", (v) => `With ${num(v)} bps and an entry at ${num(PRICE)}, the price may be at most about ${away(v / 100)} away.`],
  slippage_bps: ["An entry at the market price gets a price at most this much worse than the live price, and what does not fill is cancelled. A signal with its own price never gets a worse price than that, and what does not fill keeps waiting.", (v) => `With ${num(v)} bps and a price of ${num(PRICE)}, a buy at the market price pays at most ${num(PRICE + (PRICE * v) / 10_000)}.`],
  stop_slippage_bps: ["The size of a trade counts on a stop that fills this much worse than its price. It does not move the stop; a higher value gives smaller trades and lower leverage.", (v) => `With ${num(v)} bps, a stop at ${num(PRICE)} under a long counts as ${num(PRICE - (PRICE * v) / 10_000)}.`],
  maintenance_margin_pct: ["WEEX liquidates a position when its margin falls below a part of its value. The copier reads that part from WEEX and uses the higher of the two to choose the leverage, so this is the least it counts with. When WEEX does not give it, simulation counts with 10% and live skips the signal. A higher value gives lower leverage."],
  cooldown_after_losses: ["After this many losing trades in a row, all channels together, new signals are skipped for the length of the break. After the break one more loss starts it again, until a trade closes without a loss. A trade that is stopped at its entry without an earlier profit counts as a loss, because of the fees."],
  cooldown_ms: ["How long new signals are skipped, counted from the last loss. Open trades go on.", (v) => (v === 0 ? "With 0 there is no break." : v >= 120 ? `With ${num(v)} min, that is ${num(Number((v / 60).toFixed(1)))} hours.` : "")],
};

/** Without a form, or when its value is not valid, there is no example. */
export function limitRule(key: string, form: MandateForm | null = null): string {
  const [text, example] = LIMITS[key];
  const value = form && !formIssues(form)[key] ? parseNumber(form.limits[key]) : null;
  return example && value !== null ? `${text} ${example(value)}`.trim() : text;
}

export function targetsRule(form: MandateForm): string {
  const left = runnerPct(form.targets);
  const text = "This part of the position is closed at each target of the signal. When a signal has fewer targets, its last one also gets the parts that are left over.";
  return left ? `${text} With these values ${num(left)}% runs on until its stop or a follow-up closes it.` : text;
}

export const RULES = {
  days: "After this many days no new trades open and entries that still wait are cancelled. Open trades keep their stop and targets. Sign again to go on, for at most 30 days at a time.",
  entry_mode: "Used when a signal gives a range, or a market entry and a second price. With Split each price gets half of the risk, so the trade is smaller when only one of them fills. A signal with one price uses that price.",
  tp1: "When the first target has closed its part, entries that still wait are cancelled and the stop moves to your average entry price, if that lowers the risk. Fees can still make that a small loss. Off also ignores a message such as \"TP1 hit\".",
  trim: "For a message such as \"trim some\" without a percentage. On: the stop moves to your average entry price if that lowers the risk, entries that still wait are cancelled, and nothing is sold. A message with a percentage closes that part instead.",
  followups: "A follow-up is a message that the template reads as an instruction, such as \"SL to entry\" or \"close 50%\". It is carried out in simulation only. A reply belongs to the signal it answers; without a reply it belongs to the author's last signal, and only when that is the only open trade of the channel. When that is not sure, nothing is done. After 10 minutes only a message that closes the whole trade still counts; it also waits for a working WEEX key. Another stop before anything has filled cancels the waiting entry.",
  changes: "Before its entry is sent, an edited signal counts with its new text and a deleted one is not sent. After that, in simulation, the entries that still wait are cancelled when it is deleted, edited into what the template reads as a cancellation, or given another stop before anything has filled. No new entry is placed then. Once there is a position, another stop is followed only to a lower risk, which also cancels those entries. New targets, entry prices or another instrument are not followed.",
  stop: "Nothing new is copied from this channel in either account, and the broker is asked to cancel its entries that still wait. Open trades keep their stop and targets, and in simulation their follow-ups still count. Copying starts again only after you approve a template version.",
  halt: "The broker opens nothing new in the account and cancels entries that still wait. Open trades stay, with their stop and targets; targets that were not placed yet wait until the halt ends. In simulation follow-ups still count, except closing a part of a trade. Only your signature ends a halt.",
  flatten: "This halts the account and closes every copied trade at the market price; their stops and targets are removed after that. Positions you opened yourself are left alone. So is a copied position that you added to: you cannot resume until you close it on WEEX. Without a working WEEX key nothing is closed until there is one.",
  approval: "After you revoke the device that approved the template, nothing new is copied. An entry that already waits can still open; stop the channel to cancel it. Open trades are still followed in simulation: their follow-ups count, and so do edits and deletions of their signals. To copy new signals again, approve the template with another device. Limits that the device signed stay valid until you also run sudo jarvis devices revoke on the Home Node.",
} as const;
