import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import JSZip from 'jszip';

import { elementKind, inlineBox, parseDeck } from '../deck/deck-model';
import { isKortixDeck } from '../deck/deck-template';
import { NotAPresentationError, pptxToDeck } from './pptx-to-deck';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', {
    value: win.DOMParser,
    configurable: true,
    writable: true,
  });
});

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = (items: Array<[string, string, string]>) =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(
      ([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`,
    )
    .join('')}</Relationships>`;
const xfrm = (x: number, y: number, w: number, h: number) =>
  `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`;
const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  ),
  (c) => c.charCodeAt(0),
);

/** A 4:3 deck (9144000 × 6858000 EMU) with two slides, a layout with a title placeholder and a master logo. */
async function deckFile(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    'ppt/presentation.xml',
    `<p:presentation ${NS}><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`,
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    rels([
      ['rId2', 'slide', 'slides/slide1.xml'],
      ['rId3', 'slide', 'slides/slide2.xml'],
    ]),
  );
  zip.file(
    'docProps/core.xml',
    `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Board review</dc:title></cp:coreProperties>`,
  );
  zip.file(
    'ppt/theme/theme1.xml',
    `<a:theme ${NS}><a:themeElements><a:clrScheme name="t"><a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="222222"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2><a:accent1><a:srgbClr val="FF5500"/></a:accent1></a:clrScheme><a:fontScheme name="f"><a:majorFont><a:latin typeface="Outfit"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`,
  );
  zip.file(
    'ppt/slideMasters/slideMaster1.xml',
    `<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></p:bgPr></p:bg><p:spTree>` +
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(0, 0, 9144000, 1000000)}</p:spPr></p:sp>` +
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Logo bar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(0, 6604000, 9144000, 254000)}<a:prstGeom prst="rect"/><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></p:spPr></p:sp>` +
      `</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1"/><p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400" b="1"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:buChar char="•"/><a:defRPr sz="2400"/></a:lvl1pPr></p:bodyStyle></p:txStyles></p:sldMaster>`,
  );
  zip.file(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    rels([['rId1', 'theme', '../theme/theme1.xml']]),
  );
  zip.file(
    'ppt/slideLayouts/slideLayout1.xml',
    `<p:sldLayout ${NS}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(457200, 274638, 8229600, 1143000)}</p:spPr><p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:r><a:t>Click to add title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sldLayout>`,
  );
  zip.file(
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
  );
  zip.file(
    'ppt/slides/slide1.xml',
    `<p:sld ${NS}><p:cSld><p:spTree>` +
      // The title takes its box and style from the layout and the master.
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Revenue &amp; growth</a:t></a:r></a:p></p:txBody></p:sp>` +
      // A filled rounded box with centered white text and a link.
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Card"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(457200, 2000000, 3000000, 1000000)}<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="0B1012"/></a:solidFill></p:spPr><p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="1800" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:hlinkClick r:id="rId9"/></a:rPr><a:t>Read more</a:t></a:r></a:p></p:txBody></p:sp>` +
      // A cropped picture inside a group that halves its children.
      `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="4" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>${xfrm(4572000, 2000000, 2000000, 2000000).replace('</a:xfrm>', '<a:chOff x="0" y="0"/><a:chExt cx="4000000" cy="4000000"/></a:xfrm>')}</p:grpSpPr>` +
      `<p:pic><p:nvPicPr><p:cNvPr id="5" name="Photo" descr="A chart"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId3"/><a:srcRect l="10000" r="10000"/><a:stretch/></p:blipFill><p:spPr>${xfrm(0, 0, 4000000, 4000000)}<a:prstGeom prst="rect"/></p:spPr></p:pic></p:grpSp>` +
      // A two by two table.
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="6" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="457200" y="4500000"/><a:ext cx="4000000" cy="800000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblGrid><a:gridCol w="2000000"/><a:gridCol w="2000000"/></a:tblGrid>` +
      `<a:tr h="400000"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>Q1</a:t></a:r></a:p></a:txBody><a:tcPr><a:solidFill><a:srgbClr val="EEEEEE"/></a:solidFill></a:tcPr></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>Q2</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr>` +
      `<a:tr h="400000"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>10</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>20</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>` +
      // A chart: not drawn, counted.
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="7" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"/></a:graphic></p:graphicFrame>` +
      `</p:spTree></p:cSld></p:sld>`,
  );
  zip.file(
    'ppt/slides/_rels/slide1.xml.rels',
    rels([
      ['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'],
      ['rId2', 'notesSlide', '../notesSlides/notesSlide1.xml'],
      ['rId3', 'image', '../media/image1.png'],
    ]).replace(
      '</Relationships>',
      `<Relationship Id="rId9" Type="${REL}/hyperlink" Target="https://example.com/q3" TargetMode="External"/></Relationships>`,
    ),
  );
  zip.file('ppt/media/image1.png', PNG);
  zip.file(
    'ppt/notesSlides/notesSlide1.xml',
    `<p:notes ${NS}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Open with the number.</a:t></a:r></a:p><a:p><a:r><a:t>Then the ask.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
  );
  zip.file(
    'ppt/slides/slide2.xml',
    `<p:sld ${NS} show="0"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Text"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(457200, 457200, 4000000, 1000000)}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:buChar char="–"/></a:pPr><a:r><a:t>First</a:t></a:r></a:p><a:p><a:pPr><a:buChar char="–"/></a:pPr><a:r><a:t>Second</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  );
  zip.file(
    'ppt/slides/_rels/slide2.xml.rels',
    rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']]),
  );
  return zip.generateAsync({ type: 'uint8array' });
}

describe('pptxToDeck', () => {
  test('makes a kortix-deck with one slide per slide, the file title and the first slide as cover', async () => {
    const result = await pptxToDeck(await deckFile());
    expect(result.title).toBe('Board review');
    expect(result.slideCount).toBe(2);
    expect(isKortixDeck(result.html)).toBe(true);
    const deck = parseDeck(result.html);
    const slides = deck.slides();
    expect(slides).toHaveLength(2);
    expect(deck.thumbnailId).toBe(slides[0].id);
    expect(slides[0].name).toBe('Revenue & growth');
    expect(slides[0].notes).toBe('Open with the number.\nThen the ask.');
    expect(slides[1].skip).toBe(true);
    expect(result.skipped).toEqual({ chart: 1 });
  });

  test('scales a 4:3 slide to 1080 px high and centers it', async () => {
    const deck = parseDeck((await pptxToDeck(await deckFile())).html);
    // The master's bar spans the slide width: 9144000 EMU at 1080 / 6858000 px per EMU, offset 240 px.
    const bar = [...deck.slideElements()[0].querySelectorAll('[data-kind="shape"]')]
      .map(inlineBox)
      .find((b) => b && b.y > 1000);
    expect(bar).toEqual({ x: 240, y: 1040, w: 1440, h: 40, rotate: 0 });
  });

  test('a placeholder takes its box from the layout and its style from the master', async () => {
    const deck = parseDeck((await pptxToDeck(await deckFile())).html);
    const title = [...deck.slideElements()[0].querySelectorAll('[data-kind="text"]')].find(
      (el) => el.textContent === 'Revenue & growth',
    )!;
    expect(inlineBox(title)).toEqual({ x: 312, y: 43.3, w: 1296, h: 180, rotate: 0 });
    expect(title.getAttribute('style')).toContain('justify-content:center');
    const p = title.querySelector('p')!;
    expect(p.getAttribute('style')).toContain('text-align:center');
    const span = title.querySelector('span')!.getAttribute('style')!;
    // 44 pt at 1080 / 540 pt = 2 px per pt.
    expect(span).toContain('font-size:88px');
    expect(span).toContain('font-weight:700');
    expect(span).toContain('color:#111111');
    expect(span).toContain('"Outfit", sans-serif');
    expect(elementKind(title)).toBe('text');
  });

  test('a filled shape becomes an editable shape with its text over it, links kept', async () => {
    const deck = parseDeck((await pptxToDeck(await deckFile())).html);
    const slide = deck.slideElements()[0];
    const card = [...slide.querySelectorAll('svg[data-kind="shape"]')].find(
      (s) => s.getAttribute('data-shape') === 'rect' && s.hasAttribute('data-radius'),
    )!;
    expect(card.querySelector('rect')!.getAttribute('style')).toContain('fill:#0b1012');
    const text = [...slide.querySelectorAll('[data-kind="text"]')].find(
      (el) => el.textContent === 'Read more',
    )!;
    expect(inlineBox(text)).toEqual(inlineBox(card));
    expect(text.querySelector('a')!.getAttribute('href')).toBe('https://example.com/q3');
  });

  test('a picture in a group is placed on the slide, cropped, with its file in assets/', async () => {
    const result = await pptxToDeck(await deckFile());
    const deck = parseDeck(result.html);
    const image = deck.slideElements()[0].querySelector('.media[data-kind="image"]')!;
    expect(elementKind(image)).toBe('image');
    // Group: 2000000 EMU wide holding 4000000 of child space, at x 4572000.
    expect(inlineBox(image)).toEqual({ x: 240 + 720, y: 315, w: 315, h: 315, rotate: 0 });
    const img = image.querySelector('img')!;
    expect(img.getAttribute('alt')).toBe('A chart');
    expect(img.getAttribute('style')).toContain('width:125%');
    const src = img.getAttribute('src')!;
    expect(src).toMatch(/^assets\/[0-9a-f]{8}-image1\.png$/);
    expect(result.assets[src]).toEqual(PNG);
  });

  test('a table stays an editable table with its cells and fills', async () => {
    const deck = parseDeck((await pptxToDeck(await deckFile())).html);
    const table = deck.slideElements()[0].querySelector('table.data')!;
    expect(elementKind(table)).toBe('table');
    expect([...table.querySelectorAll('td')].map((td) => td.textContent)).toEqual([
      'Q1',
      'Q2',
      '10',
      '20',
    ]);
    expect(table.querySelector('td')!.getAttribute('style')).toContain('background:#eeeeee');
  });

  test('bulleted paragraphs share one list with their bullet', async () => {
    const deck = parseDeck((await pptxToDeck(await deckFile())).html);
    const list = deck.slideElements()[1].querySelector('ul')!;
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'First',
      'Second',
    ]);
    expect(list.getAttribute('style')).toContain('list-style:"– " outside');
  });

  test('a file that is not a presentation is refused', async () => {
    const zip = new JSZip();
    zip.file('word/document.xml', '<w:document/>');
    await expect(
      pptxToDeck(await zip.generateAsync({ type: 'uint8array' })),
    ).rejects.toBeInstanceOf(NotAPresentationError);
    await expect(pptxToDeck(new TextEncoder().encode('hello'))).rejects.toBeInstanceOf(
      NotAPresentationError,
    );
  });
});
