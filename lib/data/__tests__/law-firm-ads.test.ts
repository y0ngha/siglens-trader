import { describe, expect, it } from 'vitest';
import { isLawFirmSolicitation } from '../law-firm-ads';

describe('isLawFirmSolicitation', () => {
    it.each([
        'INVESTOR ALERT: Pomerantz Law Firm Reminds Investors with Losses on their Investment in NVIDIA Corporation',
        'ROSEN, A LEADING INVESTOR RIGHTS FIRM, Encourages Snowflake Inc. Investors to Secure Counsel Before Deadline',
        'NVDA Deadline: NVDA Investors Have Opportunity to Lead NVIDIA Corporation Securities Fraud Lawsuit',
        'Investor Notice: Robbins LLP Informs Investors of the Alignment Healthcare, Inc. Class Action Lawsuit',
    ])('원고 모집 광고: %s', (title) => {
        expect(isLawFirmSolicitation(title)).toBe(true);
    });

    it.each([
        'Boeing settles shareholder class action over 737 MAX',
        'Rosenblatt raises Nvidia price target to $240',
        'SEC alerts investors to securities fraud scheme',
        'Nvidia faces securities fraud lawsuit over export disclosures',
        'Bernstein Upgrades Arm on data center opportunity',
    ])('사건 보도와 리서치는 남긴다: %s', (title) => {
        expect(isLawFirmSolicitation(title)).toBe(false);
    });
});
