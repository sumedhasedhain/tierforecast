import type { Report } from './forecast.ts';
export const renderHtml = (r: Report): string => JSON.stringify(r);
