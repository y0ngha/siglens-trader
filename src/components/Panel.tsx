import type { ReactNode } from 'react';

export const CARD = 'rounded-lg border border-[#262626] bg-[#141414] p-3';

/**
 * 한 덩어리의 정보: 작은 회색 제목과 상자. 제목을 상자 밖에 두고 상자 사이로 바탕을 보여, 어디서 다른 이야기가 시작되는지
 * 읽지 않아도 보인다. 담을 것이 없으면 제목 줄만 있다.
 */
export function Panel({
    title,
    aside,
    children,
}: {
    title: string;
    /** 제목 오른쪽에 놓는 버튼이나 짧은 말. */
    aside?: ReactNode;
    children?: ReactNode;
}) {
    return (
        <section>
            <div className="flex items-center justify-between gap-2 px-1 pb-1.5">
                <h3 className="shrink-0 text-sm font-medium text-neutral-400">{title}</h3>
                {aside}
            </div>
            {children && <div className={CARD}>{children}</div>}
        </section>
    );
}

export type Fact = readonly [name: ReactNode, value: ReactNode];

/** 짧은 값 여럿을 한 줄로. 이름을 값 위에 작게 적어, 숫자만 이어진 줄에서 무엇이 무엇인지 세지 않아도 된다. */
export function Facts({ items }: { items: readonly Fact[] }) {
    return (
        <dl className="flex flex-wrap justify-between gap-x-3 gap-y-1.5 text-xs">
            {items.map(([name, value], i) => (
                <div key={i}>
                    <dt className="text-[11px] text-neutral-500">{name}</dt>
                    <dd className="text-neutral-200 tabular-nums">{value}</dd>
                </div>
            ))}
        </dl>
    );
}
