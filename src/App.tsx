import { BrowserRouter, Routes, Route, NavLink } from 'react-router';
import { lazy, Suspense, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type SessionUser } from '@/lib/api';
import { setTheme, useTheme } from '@/lib/theme';
import { MobileNav } from '@/components/MobileNav';
import { Choices } from '@/components/Stepper';
import { VersionBadge } from '@/components/VersionBadge';
import type { NavItem } from '@/components/MobileNav';
import { LoginPage } from '@/pages/Login';

const StatusPage = lazy(() => import('./pages/Status').then((m) => ({ default: m.StatusPage })));
const PositionsPage = lazy(() =>
    import('./pages/Positions').then((m) => ({ default: m.PositionsPage })),
);
const TradesPage = lazy(() => import('./pages/Trades').then((m) => ({ default: m.TradesPage })));
const AnalysisPage = lazy(() =>
    import('./pages/Analysis').then((m) => ({ default: m.AnalysisPage })),
);
const TradePage = lazy(() => import('./pages/Trade').then((m) => ({ default: m.TradePage })));
const PendingPage = lazy(() => import('./pages/Pending').then((m) => ({ default: m.PendingPage })));
const SettingsPage = lazy(() =>
    import('./pages/Settings').then((m) => ({ default: m.SettingsPage })),
);
const CronRunsPage = lazy(() =>
    import('./pages/CronRuns').then((m) => ({ default: m.CronRunsPage })),
);

const INVESTMENT_DISCLAIMER =
    '본 서비스는 Siglens의 분석 결과를 바탕으로 이용자가 설정한 값에 따라 자동 매매를 진행하는 서비스입니다. 모든 투자 판단, 설정값 구성, 자동 매매 실행 및 그 결과에 대한 책임은 이용자 본인에게 있으며, Siglens 및 Siglens Trader는 투자 손실이나 기타 불이익에 대해 책임을 지지 않습니다.';

/**
 * Session gate. Every dashboard endpoint is auth-guarded server-side, so the
 * dashboard is only mounted once a session resolves — otherwise its queries
 * would just fan out 401s behind the login form.
 */
export function App() {
    const { data: user, isPending } = useQuery({
        queryKey: ['me'],
        queryFn: ({ signal }) => api.getMe(signal),
        // A session lasts 30 days; polling it on the global 10s interval is pure noise.
        refetchInterval: false,
        staleTime: 5 * 60_000,
        retry: false,
    });
    const queryClient = useQueryClient();
    // 앞 사람의 것은 남기지 않는다. 로그인 화면으로 바뀐 뒤에 지운다: 화면이 떠 있는 동안 지우면 그 화면이 다시 만든다.
    useEffect(() => {
        if (user !== null) return;
        queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey[0] !== 'me' });
    }, [user, queryClient]);

    if (isPending) {
        return (
            <div className="bg-page flex min-h-dvh items-center justify-center">
                <LoadingSpinner />
            </div>
        );
    }

    if (!user) return <LoginPage />;

    return <Dashboard user={user} />;
}

function Dashboard({ user }: { user: SessionUser }) {
    const { data: pendingOrders } = useQuery({
        queryKey: ['pending'],
        queryFn: ({ signal }) => api.getPending(signal),
    });
    const pendingCount = pendingOrders?.length ?? 0;

    const navItems: NavItem[] = [
        { to: '/', label: '상태', icon: '●', primary: true },
        { to: '/positions', label: '포지션', icon: '◆', primary: true },
        { to: '/trade', label: '매매', icon: '⇄', primary: true },
        // 모바일 하단 탭은 5칸(4 + 더보기)이다 — 매매가 들어오면서 거래 내역은 더보기로 갔다.
        { to: '/trades', label: '봇 거래', icon: '↕', primary: false },
        { to: '/analysis', label: '분석', icon: '◎', primary: false },
        { to: '/audit', label: '감사', icon: '▦', primary: false },
        { to: '/pending', label: '승인', icon: '✓', badge: pendingCount, primary: true },
        { to: '/settings', label: '설정', icon: '⚙', primary: false },
    ];

    return (
        <BrowserRouter>
            <div className="bg-page text-ink flex min-h-dvh w-full max-w-full flex-col overflow-x-clip">
                {/* Desktop top nav — hidden on mobile */}
                <DesktopNav navItems={navItems} user={user} />

                {/* Fix 3: mobile bottom padding clears nav (52px) + safe-area; desktop uses sm:pb-4 */}
                <main className="min-w-0 flex-1 p-3 pb-[calc(3.5rem+env(safe-area-inset-bottom))] sm:p-4 sm:pb-4">
                    <Suspense fallback={<LoadingSpinner />}>
                        <Routes>
                            <Route path="/" element={<StatusPage />} />
                            <Route path="/positions" element={<PositionsPage />} />
                            <Route path="/trade" element={<TradePage />} />
                            <Route path="/trades" element={<TradesPage />} />
                            <Route path="/analysis" element={<AnalysisPage />} />
                            <Route path="/audit" element={<CronRunsPage />} />
                            <Route path="/pending" element={<PendingPage />} />
                            <Route path="/settings" element={<SettingsPage />} />
                        </Routes>
                    </Suspense>
                </main>

                <footer className="border-line text-2xs max-w-full min-w-0 border-t px-4 pt-4 pb-[calc(6rem+env(safe-area-inset-bottom))] text-center leading-5 text-neutral-500 sm:pb-4 sm:text-xs">
                    <p className="mx-auto max-w-5xl [overflow-wrap:anywhere] break-words">
                        {INVESTMENT_DISCLAIMER}
                    </p>
                    <VersionBadge />
                </footer>

                {/* Mobile bottom tab bar — hidden on desktop */}
                <MobileNav navItems={navItems}>
                    <ThemeChoice />
                    <div className="mt-3 flex items-center justify-between gap-2">
                        <span className="truncate text-xs text-neutral-500">{user.email}</span>
                        <LogoutButton />
                    </div>
                </MobileNav>
            </div>
        </BrowserRouter>
    );
}

function ThemeChoice() {
    return (
        <Choices
            label="화면 모드"
            options={[
                ['light', '라이트'],
                ['dark', '다크'],
            ]}
            value={useTheme()}
            onChange={setTheme}
            // 바탕과 띠의 색이 같다.
            className="border-line border"
        />
    );
}

function LogoutButton() {
    const queryClient = useQueryClient();
    const logout = useMutation({
        mutationFn: () => api.logout(),
        onSuccess: () => queryClient.setQueryData(['me'], null),
    });

    return (
        <button
            type="button"
            onClick={() => logout.mutate()}
            disabled={logout.isPending}
            className="min-h-11 shrink-0 rounded-md px-2 text-xs whitespace-nowrap text-neutral-400 transition-colors hover:text-neutral-200 disabled:opacity-50"
        >
            {logout.isError ? '로그아웃 실패, 다시 누르기' : '로그아웃'}
        </button>
    );
}

function DesktopNav({ navItems, user }: { navItems: NavItem[]; user: SessionUser }) {
    return (
        <nav
            className="scrollbar-hide border-line bg-page sticky top-[env(safe-area-inset-top)] z-10 hidden gap-1 overflow-x-auto border-b px-3 py-2 sm:flex sm:gap-3 sm:px-4 sm:py-3"
            aria-label="Main navigation"
        >
            {navItems.map((item) => (
                <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.to === '/'}
                    className={({ isActive }) =>
                        `flex items-center rounded-md px-3 py-2 text-sm whitespace-nowrap transition-colors ${isActive ? 'bg-fill-strong text-ink' : 'text-neutral-400 hover:text-neutral-200'}`
                    }
                >
                    {item.label}
                    {item.badge != null && item.badge > 0 && (
                        <span className="text-2xs ml-1.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-red-500 px-1 leading-none font-bold text-white">
                            {item.badge > 9 ? '9+' : item.badge}
                        </span>
                    )}
                </NavLink>
            ))}

            <div className="ml-auto flex items-center gap-2 pl-3">
                <div className="w-28 shrink-0">
                    <ThemeChoice />
                </div>
                <span className="max-w-[200px] truncate text-xs text-neutral-500">
                    {user.email}
                </span>
                <LogoutButton />
            </div>
        </nav>
    );
}

function LoadingSpinner() {
    return (
        <div className="flex items-center justify-center py-12">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-neutral-600 border-t-neutral-300" />
        </div>
    );
}
