'use client';

import { useState } from 'react';
import { copy, fill, message } from '@/shared/copy.ts';
import { declineText, pointsText, type CheckoutLoyalty, type RewardOption } from '@/shared/loyalty.ts';
import { formatMoney } from '@/shared/money.ts';
import { Field, MoneyText } from '../ui.tsx';
import { StepHeading, useCheckout } from './CheckoutClient.tsx';

/**
 * "Use your beans". A buyer who can spend points (signed in, or confirmed their email here) sees their balance and the
 * rewards Flint's preview lists for this order. A guest sees one line offering the code step that lets them spend.
 * Nothing shows while the store runs no program, on a subscription, or for a guest Flint can't send a code to.
 */
export function LoyaltySection() {
  const { snap } = useCheckout();
  const loyalty = snap.state.loyalty;
  if (!loyalty || loyalty.buyer === 'not_offered') return null;
  const spender = loyalty.buyer === 'signed_in' || loyalty.buyer === 'confirmed';
  const codeOpen = snap.state.verification?.purpose === 'identify_customer' && snap.state.verification.status === 'code_sent';
  // A reward on the order always shows here: the discount list leaves it out.
  if (!spender && !loyalty.can_confirm && !codeOpen && !loyalty.applied) return null;
  // Flint's preview couldn't be read, for example with a key that lacks loyalty scopes: there is nothing to offer.
  if (spender && !loyalty.rewards && !loyalty.applied) return null;
  const title = fill(copy.loyalty.sectionHeading, { points: loyalty.points_name.plural });
  return (
    <section className="step" aria-labelledby="loyalty-title" data-section="loyalty" data-testid="sf-loyalty" data-buyer={loyalty.buyer}>
      <StepHeading id="loyalty-title" title={title} />
      <div className="stack">
        {spender ? <Rewards loyalty={loyalty} /> : (
          <>
            {loyalty.applied ? <AppliedReward loyalty={loyalty} removable={false} /> : null}
            {codeOpen ? <CodeForm loyalty={loyalty} /> : loyalty.can_confirm ? <GuestPrompt loyalty={loyalty} /> : loyalty.applied ? <p className="muted flush">{copy.loyalty.appliedLocked}</p> : null}
          </>
        )}
        <p className="field-error" role="alert" data-job-error="loyalty" data-testid="sf-loyalty-error" hidden={!snap.jobErrors.loyalty}>{snap.jobErrors.loyalty}</p>
      </div>
    </section>
  );
}

function GuestPrompt({ loyalty }: { loyalty: CheckoutLoyalty }) {
  const { controller, snap } = useCheckout();
  const next = `/sign-in?next=${encodeURIComponent(`/checkout/${snap.state.checkout_ref}`)}`;
  return (
    <div className="loyalty-prompt" data-testid="sf-loyalty-guest">
      <p className="flush">{fill(copy.loyalty.guestPrompt, { points: loyalty.points_name.plural })}</p>
      <div className="actions">
        <button className="button button-small" type="button" disabled={snap.locked} onClick={() => void controller.requestLoyaltyCode()} data-testid="sf-loyalty-confirm">{copy.loyalty.confirmEmail}</button>
        <a className="button button-quiet button-small" href={next} data-testid="sf-loyalty-sign-in">{copy.loyalty.signIn}</a>
      </div>
    </div>
  );
}

function CodeForm({ loyalty }: { loyalty: CheckoutLoyalty }) {
  const { controller, snap } = useCheckout();
  const [code, setCode] = useState('');
  const [problem, setProblem] = useState('');
  const verification = snap.state.verification!;
  const queued = controller.isQueued('verification-confirm');
  return (
    <form className="panel" noValidate data-testid="sf-loyalty-code-form" onSubmit={(event) => {
      event.preventDefault();
      if (!/^\d{6}$/.test(code.trim())) { setProblem(message('code_required')); return; }
      setProblem('');
      void controller.job('verification-confirm', { code: code.trim() });
    }}>
      <p className="choice-title">{copy.loyalty.confirmHeading}</p>
      <p className="small">{message('loyalty_code_email', { email: verification.masked_email ?? verification.email })}</p>
      <Field id="loyalty-code" name="code" label={copy.checkout.returningCode} value={code} onChange={(event) => setCode(event.target.value)} required autoComplete="one-time-code" inputMode="numeric" maxLength={6} className="code-field" testid="sf-loyalty-code" data-sensitive="true" error={problem || undefined} />
      <div className="actions">
        <button className="button button-primary" type="submit" aria-busy={queued} disabled={queued || snap.locked} data-testid="sf-loyalty-code-confirm">{copy.checkout.returningConfirm}</button>
        <button className="button button-quiet" type="button" disabled={snap.locked} onClick={() => void controller.requestLoyaltyCode()} data-testid="sf-loyalty-code-resend">{copy.checkout.signupCodeResend}</button>
      </div>
      <p className="field-error" role="alert" data-testid="sf-loyalty-code-error" hidden={!snap.jobErrors.verification}>{snap.jobErrors.verification}</p>
      <p className="hint flush">{fill(copy.loyalty.guestPrompt, { points: loyalty.points_name.plural })}</p>
    </form>
  );
}

function Rewards({ loyalty }: { loyalty: CheckoutLoyalty }) {
  const { controller, snap } = useCheckout();
  const name = loyalty.points_name;
  const applied = loyalty.applied;
  const queued = controller.isQueued('loyalty-apply') || controller.isQueued('loyalty-remove');
  const rewards = (loyalty.rewards ?? []).filter((reward) => reward.decline_reason !== 'already_applied');
  return (
    <>
      {typeof loyalty.available_points === 'number' ? <p className="flush" data-testid="sf-loyalty-balance">{fill(copy.loyalty.balance, { points: pointsText(loyalty.available_points, name) })}</p> : null}
      {applied ? <AppliedReward loyalty={loyalty} removable /> : null}
      {!applied && rewards.length ? (
        <ul className="reward-list" role="list" data-testid="sf-loyalty-rewards">
          {rewards.map((reward) => <RewardRow key={reward.loyalty_reward_id} reward={reward} loyalty={loyalty} disabled={snap.locked || queued} onUse={() => void controller.job('loyalty-apply', { loyalty_reward_id: reward.loyalty_reward_id })} />)}
        </ul>
      ) : null}
      {!applied && loyalty.rewards && !rewards.length ? <p className="muted flush">{copy.loyalty.noRewards}</p> : null}
    </>
  );
}

/** The reward on the order. Remove shows only to a buyer whose credential can take it off. */
function AppliedReward({ loyalty, removable }: { loyalty: CheckoutLoyalty; removable: boolean }) {
  const { controller, snap } = useCheckout();
  const applied = loyalty.applied!;
  const name = loyalty.points_name;
  const queued = controller.isQueued('loyalty-apply') || controller.isQueued('loyalty-remove');
  return (
    <ul className="applied-list" role="list">
      <li data-testid="sf-loyalty-applied">
        <span className="applied-name">{applied.points ? fill(copy.loyalty.applied, { name: applied.name, points: pointsText(applied.points, name) }) : fill(copy.loyalty.appliedNoPoints, { name: applied.name })}</span>
        <span className="applied-amount"><MoneyText value={applied.applied_money} text={`-${formatMoney(applied.applied_money)}`} /></span>
        {removable ? (
          <button className="button button-quiet button-small" type="button" disabled={snap.locked || queued} aria-label={fill(copy.loyalty.removeLabel, { name: applied.name })}
            onClick={() => void controller.job('loyalty-remove', { order_discount_id: applied.order_discount_id })} data-testid="sf-loyalty-remove">{copy.loyalty.remove}</button>
        ) : null}
      </li>
    </ul>
  );
}

function RewardRow({ reward, loyalty, disabled, onUse }: { reward: RewardOption; loyalty: CheckoutLoyalty; disabled: boolean; onUse: () => void }) {
  const name = loyalty.points_name;
  const cost = pointsText(reward.points_cost, name);
  return (
    <li className="reward-row" data-testid={`sf-loyalty-reward-${reward.points_cost}`} data-can-apply={reward.can_apply}>
      <span className="reward-body">
        <span className="reward-name">{reward.name}</span>
        <span className="muted small">
          {cost}
          {reward.can_apply && reward.discount_money ? <> · {fill(copy.loyalty.takesOff, { amount: formatMoney(reward.discount_money) })}</> : null}
          {!reward.can_apply ? <> · <span data-testid="sf-loyalty-decline">{declineText(reward, loyalty.available_points, name, copy.loyalty.decline)}</span></> : null}
        </span>
      </span>
      {reward.can_apply ? (
        <button className="button button-dark button-small" type="button" disabled={disabled} aria-label={fill(copy.loyalty.useLabel, { name: reward.name, points: cost })} onClick={onUse} data-testid="sf-loyalty-use">{copy.loyalty.use}</button>
      ) : null}
    </li>
  );
}
