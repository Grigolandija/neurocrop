import { strToU8, zipSync } from 'fflate';

const sheetNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const fileRelationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const xmlStart = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const excelEpoch = Date.UTC(1899, 11, 30);
const numberFormats = ['0', '0.0##', '0.00#', '0.000'];

function xmlText(value) {
  return String(value).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, ' ')
    .replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]);
}

function columnName(index) {
  let name = '';
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + (n - 1) % 26) + name;
  }
  return name;
}

function rowXml(values, row, columns) {
  const cells = values.map((value, index) => {
    const ref = columnName(index) + row;
    if (value === null || value === undefined || value === '') return '';
    if (value instanceof Date) return `<c r="${ref}" s="2"><v>${(value.getTime() - excelEpoch) / 86400000}</v></c>`;
    if (typeof value === 'number' && Number.isFinite(value)) {
      const style = columns[index].decimals === undefined ? 0 : 3 + columns[index].decimals;
      return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
    }
    return `<c r="${ref}" s="${row === 1 ? 1 : 0}" t="inlineStr"><is><t xml:space="preserve">${xmlText(value)}</t></is></c>`;
  });
  return `<row r="${row}"${row === 1 ? ' ht="24" customHeight="1"' : ''}>${cells.join('')}</row>`;
}

function sheetXml(columns, rows, freezeFirstColumn) {
  const topLeft = freezeFirstColumn ? 'B2' : 'A2';
  const pane = freezeFirstColumn ? 'bottomRight' : 'bottomLeft';
  const sheetRows = [rowXml(columns.map(column => column.header), 1, columns)];
  for (const values of rows) sheetRows.push(rowXml(values, sheetRows.length + 1, columns));
  const tableRef = `A1:${columnName(columns.length - 1)}${sheetRows.length}`;
  return `<worksheet xmlns="${sheetNamespace}"><dimension ref="${tableRef}"/>
    <sheetViews><sheetView workbookViewId="0"><pane ${freezeFirstColumn ? 'xSplit="1" ' : ''}ySplit="1" topLeftCell="${topLeft}" activePane="${pane}" state="frozen"/><selection pane="${pane}" activeCell="${topLeft}" sqref="${topLeft}"/></sheetView></sheetViews>
    <cols>${columns.map(({ width }, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('')}</cols>
    <sheetData>${sheetRows.join('')}</sheetData><autoFilter ref="${tableRef}"/></worksheet>`;
}

export function writeMeasurementWorkbook(sheets) {
  const sheetIds = sheets.map((_, index) => index + 1);
  const sheetNames = new Set();
  const names = sheets.map(({ name }) => {
    const base = name.replace(/[\\/?*\[\]:]/g, ' ').trim().replace(/^'+|'+$/g, '') || 'Measurements';
    let unique = base.slice(0, 31);
    for (let suffix = 2; sheetNames.has(unique.toLowerCase()); suffix++) {
      const ending = ` (${suffix})`;
      unique = base.slice(0, 31 - ending.length) + ending;
    }
    sheetNames.add(unique.toLowerCase());
    return unique;
  });
  const parts = {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheetIds.map(id => `<Override PartName="/xl/worksheets/sheet${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${fileRelationship}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${sheetNamespace}" xmlns:r="${fileRelationship}"><bookViews><workbookView/></bookViews><sheets>${sheetIds.map(id => `<sheet name="${xmlText(names[id - 1])}" sheetId="${id}" r:id="rId${id}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${relationships}">${sheetIds.map(id => `<Relationship Id="rId${id}" Type="${fileRelationship}/worksheet" Target="worksheets/sheet${id}.xml"/>`).join('')}<Relationship Id="rId${sheetIds.length + 1}" Type="${fileRelationship}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `<styleSheet xmlns="${sheetNamespace}">
      <numFmts count="${1 + numberFormats.length}"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/>${numberFormats.map((format, index) => `<numFmt numFmtId="${165 + index}" formatCode="${format}"/>`).join('')}</numFmts>
      <fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
      <fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF294438"/><bgColor indexed="64"/></patternFill></fill></fills>
      <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
      <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
      <cellXfs count="${3 + numberFormats.length}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>${numberFormats.map((_, index) => `<xf numFmtId="${165 + index}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join('')}</cellXfs>
      <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
    </styleSheet>`,
  };
  const files = Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xmlStart + xml)]));
  sheets.forEach(({ columns, rows, freezeFirstColumn = true }, index) => {
    files[`xl/worksheets/sheet${index + 1}.xml`] = strToU8(xmlStart + sheetXml(columns, rows, freezeFirstColumn));
  });
  return Buffer.from(zipSync(files, { level: 3 }));
}
