import { describe, expect, test } from 'bun:test';
import { phoneColumns } from './table-columns';

const PHONE = 358;
const total = (widths: number[] | null) => Math.round(widths!.reduce((sum, w) => sum + w, 0));

describe('phoneColumns', () => {
  test('a name and two numbers fit a phone and fill it', () => {
    const widths = phoneColumns(['Client', 'Invoices', 'Total (USD)'], [['Blue Harbor Cafe', '2', '$1,095.00']], [false, true, true], PHONE, 1);
    expect(total(widths)).toBe(PHONE);
  });
  test('five short columns fit when their text may take two lines', () => {
    const rows = [['Fri 25 (today)', '8', '5', 'Light rain, cloudy', '28%']];
    expect(phoneColumns(['Day', 'High (°C)', 'Low (°C)', 'Weather', 'Rain chance'], rows, [false, true, true, false, true], PHONE, 1)).not.toBeNull();
  });
  test('two columns keep their shape with a sentence in one', () => {
    const rows = [['Mon 28 to Wed 30', 'Easy 20 to 40 min or rest; 8+ h sleep; test your race kit once']];
    const widths = phoneColumns(['When', 'What to do'], rows, [false, false], PHONE, 1);
    expect(widths![1]!).toBeGreaterThan(widths![0]!);
  });
  test('six columns do not fit, nor a table at a very large text size', () => {
    const columns = ['Region', 'Seats', 'Active', 'Spend', 'Trend', 'Owner'];
    expect(phoneColumns(columns, [['EU West', '120', '104', '8,400 EUR', 'up', 'Platform']], [false, true, true, true, false, false], PHONE, 1)).toBeNull();
    expect(phoneColumns(['Name', 'Quantity'], [['Apples', '3']], [false, true], 200, 3)).toBeNull();
  });
});
