import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark';
const KEY = 'theme';
const listeners = new Set<() => void>();

/** 지금 그려진 모드. 처음 값은 `index.html`이 첫 그림 전에 정한다(이 기기에서 고른 것, 없으면 라이트). */
const current = (): Theme => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

export function setTheme(theme: Theme) {
    document.documentElement.dataset.theme = theme;
    try {
        localStorage.setItem(KEY, theme);
    } catch {
        // 저장할 수 없는 기기에서는 이번에만 바뀐다.
    }
    listeners.forEach((notify) => notify());
}

export const useTheme = (): Theme =>
    useSyncExternalStore((notify) => {
        listeners.add(notify);
        return () => listeners.delete(notify);
    }, current);

/** 차트가 직접 칠하는 색과, 같은 색으로 적는 글자. 라이트에서는 흰 바탕에 읽히게 진하다. */
const PALETTES = {
    light: {
        up: '#138a45',
        down: '#d63031',
        neutral: '#6b717d',
        text: '#5a5f6a',
        grid: '#eef0f3',
        line: '#dfe3e8',
        guide: '#a9afba',
        /** 내 선(평단, 걸어 둔 주문). 지지의 초록, 저항의 빨강과 섞이지 않게 글자색 하나다. 무엇인지는 이름표가 말한다. */
        mine: '#191b1f',
        picked: '#b7791f',
        ma: { 5: '#b58900', 20: '#1f5fd6', 60: '#0f9d76', 120: '#d9730d', 200: '#8b46d6' },
        level: {
            support: '#0f7a3d',
            resistance: '#c92a2a',
            entry: '#1f5fd6',
            stop: '#b84a0a',
            // 지지의 초록과 멀게. 범례의 짧은 견본으로도 갈려야 한다.
            target: '#0e7490',
            pattern: '#6b717d',
        },
        drawings: ['#0891b2', '#c27803', '#d6336c', '#5c940d', '#6d3fd1', '#a16207'],
    },
    dark: {
        up: '#2fbf6b',
        down: '#e5484d',
        neutral: '#94a3b8',
        text: '#a9adb6',
        grid: '#25282d',
        line: '#30343a',
        guide: '#5a5f69',
        mine: '#eceef1',
        picked: '#facc15',
        ma: { 5: '#facc15', 20: '#60a5fa', 60: '#34d399', 120: '#fb923c', 200: '#c084fc' },
        level: {
            support: '#4fd58a',
            resistance: '#ff7b7b',
            entry: '#7ab0ff',
            stop: '#ff9b57',
            target: '#45cfe8',
            pattern: '#a9adb6',
        },
        drawings: ['#22d3ee', '#f59e0b', '#f472b6', '#a3e635', '#a78bfa', '#fde047'],
    },
};
export type Palette = (typeof PALETTES)[Theme];
export const usePalette = (): Palette => PALETTES[useTheme()];
