import { NavLink, useLocation } from 'react-router';
import { useState, useEffect, useCallback, useRef, type ReactNode } from 'react';

export interface NavItem {
    to: string;
    label: string;
    icon: string;
    badge?: number;
    primary: boolean;
}

export function MobileNav({
    navItems,
    children,
}: {
    navItems: NavItem[];
    /** 더보기 메뉴의 맨 아래에 놓을 것. */
    children?: ReactNode;
}) {
    const [sheetOpen, setSheetOpen] = useState(false);
    const location = useLocation();

    const primaryItems = navItems.filter((item) => item.primary);
    const overflowItems = navItems.filter((item) => !item.primary);
    const overflowPaths = overflowItems.map((item) => item.to);
    const isOverflowActive = overflowPaths.includes(location.pathname);

    // Ref to the "더보기" trigger button for focus restore on close
    const moreButtonRef = useRef<HTMLButtonElement>(null);
    // Ref to the first focusable element inside the sheet
    const firstSheetItemRef = useRef<HTMLAnchorElement>(null);

    const closeSheet = useCallback(() => setSheetOpen(false), []);

    // Close sheet on route change
    useEffect(() => {
        closeSheet();
    }, [location.pathname, closeSheet]);

    // Close sheet on Escape key
    useEffect(() => {
        if (!sheetOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') closeSheet();
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [sheetOpen, closeSheet]);

    // Fix 1: Move focus into sheet on open; restore to trigger button on close
    // 처음 그릴 때는 돌려줄 포커스가 없다 — 그때도 옮기면 페이지를 열 때마다 "더보기"가 포커스를 가져간다.
    const wasOpenRef = useRef(false);
    useEffect(() => {
        if (sheetOpen) {
            firstSheetItemRef.current?.focus();
        } else if (wasOpenRef.current) {
            moreButtonRef.current?.focus();
        }
        wasOpenRef.current = sheetOpen;
    }, [sheetOpen]);

    // Fix 2: Lock background scroll while sheet is open
    useEffect(() => {
        if (!sheetOpen) return;
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => {
            document.body.style.overflow = previousOverflow;
        };
    }, [sheetOpen]);

    return (
        <>
            {/* Bottom sheet overlay — only in DOM when open */}
            {sheetOpen && (
                <div
                    className="fixed inset-x-0 top-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-20 bg-black/50 sm:hidden"
                    aria-hidden="true"
                    onClick={closeSheet}
                />
            )}

            {/* Bottom sheet panel — only rendered when open; sits ABOVE the nav bar */}
            {sheetOpen && (
                <div
                    role="dialog"
                    aria-label="더보기 메뉴"
                    aria-modal="true"
                    data-testid="overflow-sheet"
                    className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-30 sm:hidden"
                >
                    <div className="border-line bg-card rounded-t-2xl border-t">
                        {overflowItems.map((item, idx) => (
                            <NavLink
                                key={item.to}
                                to={item.to}
                                end={item.to === '/'}
                                onClick={closeSheet}
                                ref={idx === 0 ? firstSheetItemRef : undefined}
                                data-testid={`overflow-link-${item.label}`}
                                className={({ isActive }) =>
                                    `border-line flex min-h-[44px] items-center gap-3 border-b px-6 py-3 text-sm transition-colors ${isActive ? 'text-ink' : 'text-neutral-400 active:text-neutral-200'}`
                                }
                            >
                                <span className="text-base" aria-hidden="true">
                                    {item.icon}
                                </span>
                                <span>{item.label}</span>
                            </NavLink>
                        ))}
                        {children && <div className="px-6 py-3">{children}</div>}
                    </div>
                </div>
            )}

            {/* Bottom nav bar */}
            <nav
                className="border-line bg-page fixed inset-x-0 bottom-0 z-20 flex min-h-[52px] items-center justify-around border-t pb-[env(safe-area-inset-bottom)] sm:hidden"
                aria-label="Mobile navigation"
                data-testid="mobile-nav"
            >
                {primaryItems.map((item) => (
                    <MobileNavLink
                        key={item.to}
                        to={item.to}
                        label={item.label}
                        icon={item.icon}
                        badge={item.badge}
                    />
                ))}

                {/* 더보기 button */}
                <button
                    type="button"
                    aria-expanded={sheetOpen}
                    aria-label="더보기 메뉴 열기"
                    data-testid="more-button"
                    ref={moreButtonRef}
                    onClick={() => setSheetOpen((prev) => !prev)}
                    data-overflow-active={isOverflowActive || sheetOpen}
                    className={`text-2xs relative flex min-h-[52px] flex-1 flex-col items-center justify-center gap-0.5 transition-colors ${isOverflowActive || sheetOpen ? 'text-ink' : 'text-neutral-500'}`}
                >
                    <span className="text-base" aria-hidden="true">
                        ⋯
                    </span>
                    <span>더보기</span>
                </button>
            </nav>
        </>
    );
}

function MobileNavLink({
    to,
    label,
    icon,
    badge,
}: {
    to: string;
    label: string;
    icon: string;
    badge?: number;
}) {
    return (
        <NavLink
            to={to}
            end={to === '/'}
            data-testid={`primary-link-${label}`}
            className={({ isActive }) =>
                `text-2xs relative flex min-h-[52px] flex-1 flex-col items-center justify-center gap-0.5 transition-colors ${isActive ? 'text-ink' : 'text-neutral-500'}`
            }
        >
            <span className="text-base" aria-hidden="true">
                {icon}
            </span>
            <span>{label}</span>
            {badge != null && badge > 0 && (
                <span
                    data-testid="badge"
                    className="absolute top-1 right-1/4 flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-red-500 px-0.5 text-[9px] leading-none font-bold text-white"
                >
                    {badge > 9 ? '9+' : badge}
                </span>
            )}
        </NavLink>
    );
}
