// Loyalty rules shared by server and client components. Points are whole numbers with a merchant-chosen name, such as
// "beans". Everything loyalty is optional: with no active program, none of this shows.

import { copy, fill } from './copy.ts';
import { formatMoney } from './money.ts';
import type { Money } from './types.ts';

export type PointsName = { singular: string; plural: string };

/**
 * Who can spend points in this checkout.
 * - `signed_in`: a signed-in buyer whose account is linked to the order's customer. The server applies rewards with its
 *   API key, which charges the order's customer.
 * - `confirmed`: a guest who confirmed their email with a code in this checkout. Flint lets the checkout credential that
 *   confirmation returned charge that customer's points, and no other credential.
 * - `guest`: neither. Flint refuses rewards from an unconfirmed checkout credential, so the page offers the code step.
 * - `not_offered`: a subscription signup. Rewards don't apply to subscriptions, though their orders still earn.
 */
export type LoyaltyBuyer = 'signed_in' | 'confirmed' | 'guest' | 'not_offered';

export function loyaltyBuyer(input: {
  kind: 'order' | 'subscription';
  /** The Flint customer of a signed-in, email-confirmed account, or null. */
  signedInCustomerId?: string | null;
  orderCustomerId?: string | null;
  /** The email the buyer confirmed with a code in this checkout, or null. */
  confirmedEmail?: string | null;
}): LoyaltyBuyer {
  if (input.kind !== 'order') return 'not_offered';
  if (input.signedInCustomerId && input.orderCustomerId === input.signedInCustomerId) return 'signed_in';
  if (input.confirmedEmail) return 'confirmed';
  return 'guest';
}

/** "1 bean", "250 beans". */
export function pointsText(count: number, name: PointsName): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? name.singular : name.plural}`;
}

/** Whole-dollar amounts drop their cents: "$5", "$4.50". */
export function shortMoney(money: Money | null | undefined): string {
  return formatMoney(money).replace(/\.00$/, '');
}

export type ProgramReward = { loyalty_reward_id: string; name: string; description: string | null; points_cost: number; discount_label: string | null };

/** What the store shows about its program, read once a minute from the active program and its rewards. */
export type ProgramSummary = {
  name: string;
  points_name: PointsName;
  /** One spend rule: `points` for each `spend_money`. Null when the program earns some other way. */
  earn: { points: number; spend_money: Money } | null;
  enrollment_points: number;
  /** Customers join on their first paid order. When false they join on their own, and the bonus is for joining. */
  automatic_enrollment: boolean;
  /** Active rewards, cheapest first. */
  rewards: ProgramReward[];
};

/** A reward's deal in a few words: "$5 off" or "10% off". Null when the deal is more specific than that. */
export function discountLabel(method: { type?: string; amount_off_money?: Money | null; percent_off?: number | string | null } | null | undefined, discountClass?: string): string | null {
  if (!method || (discountClass && discountClass !== 'order')) return null;
  if (method.type === 'amount_off' && method.amount_off_money) return `${shortMoney(method.amount_off_money)} off`;
  if (method.type === 'percent_off' && method.percent_off !== null && method.percent_off !== undefined) return `${Number(method.percent_off)}% off`;
  return null;
}

/**
 * The line that says how points work, built from the program instead of hard-coded numbers:
 * "Earn 1 bean for every $1, plus 250 beans on your first order. 250 beans gets $5 off."
 * Returns null when there is nothing simple to say.
 */
export function howItWorks(summary: ProgramSummary | null, templates: { earn: string; earnWithBonus: string; earnWithJoinBonus: string; reward: string } = { earn: copy.loyalty.earn, earnWithBonus: copy.loyalty.earnWithBonus, earnWithJoinBonus: copy.loyalty.earnWithJoinBonus, reward: copy.loyalty.reward }): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  if (summary.earn) {
    const params = { earn: pointsText(summary.earn.points, summary.points_name), spend: shortMoney(summary.earn.spend_money), bonus: pointsText(summary.enrollment_points, summary.points_name) };
    parts.push(fill(summary.enrollment_points <= 0 ? templates.earn : summary.automatic_enrollment ? templates.earnWithBonus : templates.earnWithJoinBonus, params));
  }
  const first = summary.rewards[0];
  if (first) parts.push(fill(templates.reward, { cost: pointsText(first.points_cost, summary.points_name), reward: first.discount_label ?? first.name }));
  return parts.length ? parts.join(' ') : null;
}

/** A reward as the checkout lists it, from Flint's reward preview for this order and customer. */
export type RewardOption = {
  loyalty_reward_id: string;
  name: string;
  points_cost: number;
  can_apply: boolean;
  decline_reason: string | null;
  discount_money: Money | null;
};

/** The loyalty part of the checkout state. Present only while the store runs a program. */
export type CheckoutLoyalty = {
  points_name: PointsName;
  /** What the order earns if paid now, before any enrollment bonus. Null once paid. */
  estimated_points: number | null;
  /** What the order earned, once Flint decided. Null until then. */
  earned_points: number | null;
  /** The last estimate the checkout showed, kept for the confirmation page, where the order no longer has one. */
  last_estimate: number | null;
  buyer: LoyaltyBuyer;
  /** A guest can ask for the code that lets them spend points. */
  can_confirm: boolean;
  available_points?: number | null;
  rewards?: RewardOption[];
  applied?: { order_discount_id: string; name: string; points: number | null; applied_money: Money | null } | null;
};

/** Short text for a reward the buyer can't use on this order. */
export function declineText(option: RewardOption, available: number | null | undefined, name: PointsName, templates: Record<string, string>): string {
  if (option.decline_reason === 'insufficient_points') {
    const short = Math.max(option.points_cost - (available ?? 0), 0);
    return fill(templates.insufficient_points ?? '', { more: `${short.toLocaleString('en-US')} more ${short === 1 ? name.singular : name.plural}` });
  }
  return templates[option.decline_reason ?? ''] ?? templates.not_offered ?? '';
}

/**
 * What the confirmation says about points. Flint decides once whether a paid order earns: `earned_points` is null until
 * then and the real total after, 0 when it didn't earn. A guest order has no decision until it has a customer, which a
 * returning buyer who paid without confirming their email gets only when their guest purchases are linked. So until a
 * decision, a guest sees what the order can earn and how to collect, and is never promised points flatly. A decision of
 * 0 is final for everyone. Returns null when there is nothing to say.
 */
export function earnedMessage(loyalty: Pick<CheckoutLoyalty, 'buyer' | 'earned_points' | 'last_estimate' | 'points_name'> | null | undefined, templates: { estimate: string; estimateGuest: string; collect: string; earned: string; earnedNone: string } = copy.loyalty): { state: 'estimate' | 'earned' | 'none'; points: number; text: string; collect: string | null } | null {
  if (!loyalty) return null;
  const name = loyalty.points_name;
  const earned = loyalty.earned_points;
  if (earned === null) {
    const estimate = loyalty.last_estimate ?? 0;
    if (estimate <= 0) return null;
    const known = loyalty.buyer === 'signed_in' || loyalty.buyer === 'confirmed';
    const points = pointsText(estimate, name);
    return known
      ? { state: 'estimate', points: estimate, text: fill(templates.estimate, { points }), collect: null }
      : { state: 'estimate', points: estimate, text: fill(templates.estimateGuest, { points }), collect: fill(templates.collect, { points: name.plural }) };
  }
  if (earned > 0) return { state: 'earned', points: earned, text: fill(templates.earned, { points: pointsText(earned, name) }), collect: null };
  return { state: 'none', points: 0, text: fill(templates.earnedNone, { points: name.plural }), collect: null };
}
