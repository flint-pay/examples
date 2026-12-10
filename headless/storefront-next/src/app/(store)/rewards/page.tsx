import Link from 'next/link';
import { redirect } from 'next/navigation';
import { copy, fill } from '@/shared/copy.ts';
import { formatDay } from '@/shared/format.ts';
import { howItWorks, pointsText, type PointsName } from '@/shared/loyalty.ts';
import { pageVisitor } from '@/server/session.ts';
import type { RewardsAccount } from '@/server/flint/loyalty.ts';
import { Notice } from '@/components/ui.tsx';

export const metadata = { title: copy.loyalty.pageTitle };

const activityLabels: Record<string, string> = {
  earn: copy.loyalty.activityEarn,
  earn_reversal: copy.loyalty.activityEarnReversal,
  redeem: copy.loyalty.activityRedeem,
  redeem_reversal: copy.loyalty.activityRedeemReversal,
  adjustment: copy.loyalty.activityAdjustment,
  forfeiture: copy.loyalty.activityForfeiture,
};

/** An earn that is only the bonus for joining reads as the bonus. */
function activityLabel(row: RewardsAccount['activity'][number]): string {
  if (row.transaction_type === 'earn' && row.earnings.length > 0 && row.earnings.every((item) => item.type === 'enrollment')) return copy.loyalty.activityEnrollment;
  return row.description || activityLabels[row.transaction_type] || copy.loyalty.activityAdjustment;
}

function signed(points: number, name: PointsName): string {
  return `${points > 0 ? '+' : points < 0 ? '-' : ''}${pointsText(Math.abs(points), name)}`;
}

export default async function RewardsPage() {
  const { rt, user } = await pageVisitor('/rewards');
  if (!user || user.status === 'closed') redirect(`/sign-in?next=${encodeURIComponent('/rewards')}`);
  if (!rt.identity.isBound(user, rt.preflight.sandboxId)) {
    return (
      <section className="state-panel" data-testid="sf-rewards" data-state="verify">
        <h1>{copy.loyalty.pageTitle}</h1>
        <p>{copy.loyalty.pageVerify}</p>
        <Link className="button" href={`/verify-email?next=${encodeURIComponent('/rewards')}`}>{copy.loyalty.pageVerifyLink}</Link>
      </section>
    );
  }
  let data: RewardsAccount | null = null;
  let failed = false;
  try {
    data = await rt.loyalty.account(user);
  } catch (error) {
    console.error(JSON.stringify({ event: 'rewards_page_failed', code: (error as { code?: string }).code ?? 'UNKNOWN_ERROR' }));
    failed = true;
  }
  if (failed || !data) {
    return (
      <section className="state-panel" data-testid="sf-rewards" data-state={failed ? 'error' : 'no_program'}>
        <h1>{copy.loyalty.pageTitle}</h1>
        <p role={failed ? 'alert' : undefined}>{failed ? copy.loyalty.pageUnavailable : copy.loyalty.pageNoProgram}</p>
        <Link className="button" href={failed ? '/rewards' : '/'}>{failed ? copy.errors.retry : copy.complete.continueShopping}</Link>
      </section>
    );
  }
  const name = data.program.points_name;
  const available = data.account?.available_points ?? 0;
  const line = howItWorks(await rt.loyalty.summary());
  return (
    <div data-testid="sf-rewards" data-state="loaded">
      <section className="section-head">
        <div>
          <p className="eyebrow">{data.program.name}</p>
          <h1>{copy.loyalty.pageTitle}</h1>
          <p className="muted">{line ?? fill(copy.loyalty.pageLead, { points: name.plural })}</p>
        </div>
      </section>
      <div className="rewards-grid">
        <div className="panel-card stack">
          <div>
            <h2 className="small muted flush">{copy.loyalty.pageBalance}</h2>
            <p className="points-big" data-testid="sf-rewards-balance" data-points={available}>{pointsText(available, name)}</p>
          </div>
          {data.account && data.account.reserved_points > 0 ? <p className="hint flush">{fill(copy.loyalty.pageHeld, { points: pointsText(data.account.reserved_points, name) })}</p> : null}
          {data.account ? <p className="muted flush">{copy.loyalty.pageLifetime}: {pointsText(data.account.lifetime_points, name)}</p> : <Notice tone="info"><p>{copy.loyalty.pageNoAccount}</p></Notice>}
          <h2>{copy.loyalty.pageCatalog}</h2>
          {data.rewards.length ? (
            <ul className="reward-list" role="list" data-testid="sf-rewards-catalog">
              {data.rewards.map((reward) => {
                const short = reward.points_cost - available;
                return (
                  <li className="reward-row" key={reward.loyalty_reward_id} data-can-apply={short <= 0}>
                    <span className="reward-body">
                      <span className="reward-name">{reward.name}</span>
                      <span className="muted small">{pointsText(reward.points_cost, name)} · {short <= 0 ? copy.loyalty.pageCanGet : fill(copy.loyalty.pageNeedMore, { points: pointsText(short, name) })}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : <p className="muted flush">{copy.loyalty.pageCatalogEmpty}</p>}
        </div>
        <div className="panel-card stack">
          <h2>{copy.loyalty.pageActivity}</h2>
          {data.activity.length ? (
            <ul className="activity-list" role="list" data-testid="sf-rewards-activity">
              {data.activity.map((row) => (
                <li key={row.loyalty_transaction_id}>
                  <span>
                    <span className="reward-name">{activityLabel(row)}</span>
                    <span className="muted small"> {formatDay(row.created_at, true)}</span>
                  </span>
                  <span className="points-change" data-sign={row.points >= 0 ? 'plus' : 'minus'}>{signed(row.points, name)}</span>
                </li>
              ))}
            </ul>
          ) : <p className="muted flush">{fill(copy.loyalty.pageActivityEmpty, { points: name.plural })}</p>}
        </div>
      </div>
    </div>
  );
}
