import { MemoryRouter } from 'react-router';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { MobileNav } from '../MobileNav';

const items = [
    { to: '/', label: '상태', icon: '●', primary: true },
    { to: '/settings', label: '설정', icon: '⚙', primary: false },
];
const more = () => screen.getByRole('button', { name: /더보기/ });

describe('MobileNav의 포커스', () => {
    it('페이지를 열 때 "더보기"로 포커스를 가져가지 않는다', () => {
        render(
            <MemoryRouter>
                <MobileNav navItems={items} />
            </MemoryRouter>,
        );
        expect(document.body).toHaveFocus();
    });

    it('시트를 열면 첫 메뉴로, 닫으면 "더보기"로 돌아간다', async () => {
        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <MobileNav navItems={items} />
            </MemoryRouter>,
        );
        await user.click(more());
        expect(screen.getByRole('link', { name: /설정/ })).toHaveFocus();
        await user.keyboard('{Escape}');
        expect(more()).toHaveFocus();
    });
});
