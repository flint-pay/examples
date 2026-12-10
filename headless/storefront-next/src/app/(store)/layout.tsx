import { SiteHeader } from '@/components/SiteHeader.tsx';
import { visitor } from '@/server/session.ts';

export default async function StoreLayout({ children }: { children: React.ReactNode }) {
  const found = await visitor({ mutating: false });
  const cart = found ? found.rt.carts.current(found.session, found.user) : undefined;
  const cartCount = found && cart ? found.rt.carts.lines(cart).reduce((sum, line) => sum + line.quantity, 0) : 0;
  const config = found?.rt.config;
  const balance = found?.user ? await found.rt.loyalty.balance(found.user) : null;
  return (
    <>
      <SiteHeader
        storeName={config?.storeName ?? 'Cedar & Stone'}
        user={found?.user ? { name: found.user.name, email: found.user.email } : null}
        cartCount={cartCount}
        accountOrigin={config?.accountOrigin ?? null}
        points={balance ? { count: balance.points.toLocaleString('en-US'), unit: balance.points === 1 ? balance.points_name.singular : balance.points_name.plural } : null}
      />
      <main id="main" tabIndex={-1} className="wrap">
        {children}
      </main>
    </>
  );
}
