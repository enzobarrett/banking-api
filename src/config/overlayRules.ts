// src/config/overlayRules.ts
export interface OverlayRule {
    name: string;
    /** Percentage as a decimal (e.g., 0.15 = 15%) */
    percentage: number;
}

/**
 * Applied automatically to incoming deposits (Plaid amount < 0).
 * Example names match your Federal, Retirement Sweep, Ohio, and Cleveland buckets.
 */
export const OVERLAY_RULES: OverlayRule[] = [
    { name: 'Federal', percentage: 0 },          // 0%
    { name: 'Retirement Sweep', percentage: 0.15 }, // 15%
    { name: 'Ohio', percentage: 0.0275 },             // 2.75%
    { name: 'Cleveland', percentage: 0.025 },       // 2.5%
];
