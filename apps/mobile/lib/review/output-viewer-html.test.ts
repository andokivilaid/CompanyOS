import { describe, expect, test } from 'bun:test';

import { escapeHtml, imageViewerHtml, isImageDataUrl, sheetViewerHtml } from './output-viewer-html';

const colors = { background: 'hsl(0 0% 100%)', foreground: 'hsl(0 0% 9%)', muted: 'hsl(0 0% 45%)', fill: 'hsl(0 0% 96%)' };

describe('imageViewerHtml', () => {
  test('fits the image and allows pinch zoom to 5x', () => {
    const html = imageViewerHtml('data:image/png;base64,iVBORw0KGgo=', 'chart.png', colors);
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(html).toContain('maximum-scale=5');
    expect(html).toContain('user-scalable=yes');
    expect(html).toContain('object-fit:contain');
  });

  test('draws nothing for a source that is not image bytes, and escapes the name', () => {
    expect(isImageDataUrl('javascript:alert(1)')).toBe(false);
    expect(isImageDataUrl('data:text/html;base64,PGI+')).toBe(false);
    const html = imageViewerHtml('data:text/html;base64,PGI+', '"><script>x</script>', colors);
    expect(html).toContain('src=""');
    expect(html).not.toContain('<script>x');
    expect(escapeHtml('<a href="x">')).toBe('&lt;a href=&quot;x&quot;&gt;');
  });
});

describe('sheetViewerHtml', () => {
  test('loads SheetJS and reads the workbook from base64', () => {
    const html = sheetViewerHtml('UEsDBA==', colors, 72);
    expect(html).toContain('xlsx.full.min.js');
    expect(html).toContain('XLSX.read("UEsDBA==",{type:\'base64\'})');
    expect(html).toContain('padding:0 12px 88px');
  });

  test('anything but base64 never reaches the script', () => {
    const html = sheetViewerHtml('");alert(1);("', colors);
    expect(html).toContain('XLSX.read("",');
    expect(html).not.toContain('alert(1)');
  });
});

describe('a workbook cell is text, never markup', () => {
  test('a cell that holds HTML shows as text and creates no element', async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    const attack = '"><img src=x onerror="window.hit=1">';
    // A stand-in for SheetJS: one sheet whose one cell holds the attack.
    (window as unknown as { XLSX: unknown }).XLSX = {
      read: () => ({ SheetNames: ['Sheet1'], Sheets: { Sheet1: {} } }),
      utils: { sheet_to_json: () => [['Name'], [attack]] },
    };
    const html = sheetViewerHtml('UEsDBA==', colors);
    const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
    window.document.body.innerHTML = '<div id="tabs"></div><div id="grid"></div>';
    window.eval(script);
    const grid = window.document.getElementById('grid')!;
    expect(grid.querySelectorAll('img').length).toBe(0);
    expect(grid.querySelectorAll('td')[1]?.textContent).toBe(attack);
    await window.happyDOM.close();
  });
});
