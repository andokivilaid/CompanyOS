/**
 * The HTML pages two output viewers render in a WebView:
 * - `imageViewerHtml`: one image fitted to the screen, pinch to zoom up to 5×
 *   (iOS and Android alike; WebView zoom needs no native module).
 * - `sheetViewerHtml`: an Excel workbook as a grid, one tab a sheet, through
 *   SheetJS from cdnjs (the pdf.js / mammoth.js pattern of
 *   `components/files/file-preview-html.ts`). Android only: iOS WebKit
 *   renders the workbook itself.
 *
 * Pure strings: unit-tested in `output-viewer-html.test.ts`.
 */

export interface ViewerColors {
  background: string;
  foreground: string;
  muted: string;
  /** Header and alternate-row fill. */
  fill: string;
}

/** Escapes text for an HTML attribute or element body. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A data URL the viewer accepts: base64 image bytes only, nothing that runs. */
export function isImageDataUrl(value: string): boolean {
  return /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i.test(value);
}

export function imageViewerHtml(dataUrl: string, alt: string, colors: ViewerColors): string {
  const src = isImageDataUrl(dataUrl) ? dataUrl : '';
  return `<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=5, user-scalable=yes">
<style>
html,body{margin:0;height:100%;background:${colors.background};}
body{display:flex;align-items:center;justify-content:center;}
img{max-width:100%;max-height:100%;object-fit:contain;display:block;}
</style></head>
<body><img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"></body></html>`;
}

const SHEETJS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';

/** Base64 alphabet only: the bytes go into a script string literal. */
export function isBase64(value: string): boolean {
  return /^[A-Za-z0-9+/=\s]*$/.test(value);
}

export function sheetViewerHtml(base64: string, colors: ViewerColors, bottomInset = 0): string {
  const data = isBase64(base64) ? base64.replace(/\s/g, '') : '';
  return `<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=4, user-scalable=yes">
<script src="${SHEETJS_URL}"></script>
<style>
html,body{margin:0;background:${colors.background};color:${colors.foreground};font:13px -apple-system,Roboto,sans-serif;}
#tabs{position:sticky;top:0;display:flex;gap:6px;padding:10px 12px;overflow-x:auto;background:${colors.background};z-index:2;}
#tabs button{border:0;border-radius:999px;padding:6px 12px;font:inherit;background:transparent;color:${colors.muted};white-space:nowrap;}
#tabs button.on{background:${colors.fill};color:${colors.foreground};}
#grid{padding:0 12px ${16 + bottomInset}px;overflow-x:auto;}
table{border-collapse:collapse;}
td{padding:6px 10px;white-space:nowrap;max-width:260px;overflow:hidden;text-overflow:ellipsis;}
tr:nth-child(even) td{background:${colors.fill};}
tr:first-child td{font-weight:600;}
#status{padding:24px;text-align:center;color:${colors.muted};}
</style></head>
<body>
<div id="tabs"></div><div id="grid"><div id="status">Loading…</div></div>
<script>
(function(){
  var grid=document.getElementById('grid'),tabs=document.getElementById('tabs');
  function fail(){grid.innerHTML='<div id="status">This workbook did not open.</div>';}
  try{
    if(typeof XLSX==='undefined'){fail();return;}
    var wb=XLSX.read("${data}",{type:'base64'});
    function show(i){
      var name=wb.SheetNames[i];
      // Cell values are text, never markup: each cell is set with textContent.
      var rows=XLSX.utils.sheet_to_json(wb.Sheets[name],{header:1,raw:false,defval:''});
      var table=document.createElement('table');
      for(var r=0;r<rows.length;r++){
        var tr=document.createElement('tr');
        for(var c=0;c<rows[r].length;c++){var td=document.createElement('td');td.textContent=String(rows[r][c]);tr.appendChild(td);}
        table.appendChild(tr);
      }
      grid.replaceChildren(table);
      var b=tabs.querySelectorAll('button');for(var k=0;k<b.length;k++){b[k].className=k===i?'on':'';}
    }
    if(wb.SheetNames.length>1){
      wb.SheetNames.forEach(function(n,i){var b=document.createElement('button');b.textContent=n;b.onclick=function(){show(i);};tabs.appendChild(b);});
    } else { tabs.style.display='none'; }
    if(wb.SheetNames.length===0){fail();return;}
    show(0);
  }catch(e){fail();}
})();
</script>
</body></html>`;
}
