import { describe, expect, it } from 'vitest';
import type { NewsItem } from '@y0ngha/siglens-core';
import { tellingFirst } from '../telling-news';

const items = (...titles: string[]) => titles.map((titleEn) => ({ titleEn }) as NewsItem);
const order = (symbol: string, ...titles: string[]) =>
    tellingFirst(symbol, items(...titles)).map((n) => n.titleEn);

describe('tellingFirst', () => {
    it('종목은 움직임이나 평가를 말하는 제목이 먼저다. 그 안에서는 받은 순서(최신순) 그대로다', () => {
        expect(
            order(
                'NVDA',
                'Arm vs. Nvidia: which is better?',
                'Nvidia drops 4%',
                'Nvidia opens a lab',
                'Why Nvidia Stock Jumped Today',
            ),
        ).toEqual([
            'Nvidia drops 4%',
            'Why Nvidia Stock Jumped Today',
            'Arm vs. Nvidia: which is better?',
            'Nvidia opens a lab',
        ]);
    });

    it('시장은 시장 전체를 말하는 제목이 먼저다. 한 회사의 등락은 앞세우지 않는다', () => {
        expect(order('MARKET', 'Acme drops 4%', 'Fed holds rates', 'S&P 500 slips')).toEqual([
            'Fed holds rates',
            'S&P 500 slips',
            'Acme drops 4%',
        ]);
    });

    it('edge: 낱말의 일부는 세지 않는다(Federated, uprising). 받은 배열은 고치지 않는다', () => {
        expect(order('MARKET', 'Federated opens', 'Fed cuts')).toEqual([
            'Fed cuts',
            'Federated opens',
        ]);
        expect(order('NVDA', 'Uprising grows', 'Shares rise')).toEqual([
            'Shares rise',
            'Uprising grows',
        ]);
        const given = items('Other', 'Stock falls');
        tellingFirst('NVDA', given);
        expect(given[0].titleEn).toBe('Other');
    });
});
