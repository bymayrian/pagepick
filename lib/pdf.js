const fs = require('node:fs/promises');

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN_X = 48;
const MARGIN_TOP = 54;
const MARGIN_BOTTOM = 48;

function utf16beHex(text) {
  const bytes = [];
  for (const codePoint of String(text || '')) {
    const code = codePoint.codePointAt(0);
    if (code > 0xffff) {
      const high = Math.floor((code - 0x10000) / 0x400) + 0xd800;
      const low = ((code - 0x10000) % 0x400) + 0xdc00;
      bytes.push(high >> 8, high & 0xff, low >> 8, low & 0xff);
    } else {
      bytes.push(code >> 8, code & 0xff);
    }
  }
  return Buffer.from(bytes).toString('hex').toUpperCase();
}

function charWidth(ch) {
  return /[\u0000-\u00ff]/.test(ch) ? 0.56 : 1;
}

function wrapText(text, fontSize, maxWidth) {
  const lines = [];
  const paragraphs = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const maxUnits = Math.max(12, maxWidth / fontSize);

  for (const paragraph of paragraphs) {
    if (!paragraph.trim()) {
      lines.push('');
      continue;
    }

    let current = '';
    let width = 0;
    for (const ch of paragraph.trim()) {
      const nextWidth = charWidth(ch);
      if (width + nextWidth > maxUnits && current) {
        lines.push(current);
        current = ch;
        width = nextWidth;
      } else {
        current += ch;
        width += nextWidth;
      }
    }
    if (current) lines.push(current);
  }

  return lines;
}

function contentLine(text, y, size) {
  const clean = String(text || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ');
  return `BT /F1 ${size} Tf ${MARGIN_X} ${y.toFixed(2)} Td <${utf16beHex(clean)}> Tj ET`;
}

function paginate(items) {
  const pages = [];
  let page = [];
  let y = PAGE_HEIGHT - MARGIN_TOP;

  for (const item of items) {
    const size = item.size || 11;
    const gapBefore = item.gapBefore || 0;
    const lineHeight = item.lineHeight || Math.round(size * 1.45);
    const lines = wrapText(item.text, size, PAGE_WIDTH - MARGIN_X * 2);

    for (let index = 0; index < lines.length; index += 1) {
      const needed = lineHeight + (index === 0 ? gapBefore : 0);
      if (y - needed < MARGIN_BOTTOM) {
        pages.push(page);
        page = [];
        y = PAGE_HEIGHT - MARGIN_TOP;
      }
      y -= index === 0 ? gapBefore : 0;
      page.push({ text: lines[index], y, size });
      y -= lineHeight;
    }
  }

  if (page.length) pages.push(page);
  return pages.length ? pages : [[{ text: '', y: PAGE_HEIGHT - MARGIN_TOP, size: 11 }]];
}

function objectLine(id, body) {
  return `${id} 0 obj\n${body}\nendobj\n`;
}

function buildPdfBuffer({ title, sections }) {
  const items = [
    { text: title || '视频文本', size: 18, lineHeight: 25 },
    { text: `生成时间：${new Date().toLocaleString('zh-CN')}`, size: 9, lineHeight: 14, gapBefore: 4 }
  ];

  for (const section of sections || []) {
    if (section.title) {
      items.push({ text: section.title, size: 14, lineHeight: 20, gapBefore: 18 });
    }
    if (section.body) {
      items.push({ text: section.body, size: 10.5, lineHeight: 16, gapBefore: 6 });
    }
  }

  const pages = paginate(items);
  const objects = [];
  const pageObjectIds = [];
  const fontObjectId = 4;
  const cidFontObjectId = 5;
  const descriptorObjectId = 6;
  let nextObjectId = 7;

  objects[1] = objectLine(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objects[fontObjectId] = objectLine(
    fontObjectId,
    `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [${cidFontObjectId} 0 R] >>`
  );
  objects[cidFontObjectId] = objectLine(
    cidFontObjectId,
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor ${descriptorObjectId} 0 R >>`
  );
  objects[descriptorObjectId] = objectLine(
    descriptorObjectId,
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>'
  );

  for (const page of pages) {
    const pageObjectId = nextObjectId;
    const contentObjectId = nextObjectId + 1;
    nextObjectId += 2;
    pageObjectIds.push(pageObjectId);

    const stream = `${page.map((line) => contentLine(line.text, line.y, line.size)).join('\n')}\n`;
    objects[contentObjectId] = objectLine(
      contentObjectId,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`
    );
    objects[pageObjectId] = objectLine(
      pageObjectId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 ${fontObjectId} 0 R >> >> /Contents ${contentObjectId} 0 R >>`
    );
  }

  objects[2] = objectLine(
    2,
    `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjectIds.length} >>`
  );

  const orderedObjects = [];
  for (let id = 1; id < nextObjectId; id += 1) {
    if (objects[id]) orderedObjects.push({ id, body: objects[id] });
  }

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of orderedObjects) {
    offsets[object.id] = Buffer.byteLength(pdf);
    pdf += object.body;
  }

  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${nextObjectId}\n`;
  pdf += '0000000000 65535 f \n';
  for (let id = 1; id < nextObjectId; id += 1) {
    const offset = offsets[id] || 0;
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${nextObjectId} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf);
}

async function writeSimplePdf(filePath, payload) {
  await fs.writeFile(filePath, buildPdfBuffer(payload));
}

module.exports = {
  writeSimplePdf
};
