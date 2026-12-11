import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync, strFromU8 } from 'fflate';
import { writeMeasurementWorkbook } from '../measurement-workbook.js';

test('exports a filterable worksheet with typed dates, signed numbers and literal device names', () => {
  const timestamp = new Date('2026-12-11T16:15:38Z');
  const dateColumn = { header: 'Data ir laikas (Vilnius)', width: 27 };
  const sensorColumns = (decimals) => [dateColumn, { header: '=Node 1', width: 20, decimals }, { header: 'Node 2', width: 20, decimals }];
  const data = writeMeasurementWorkbook([
    { name: 'Oro temperatūra (°C)', columns: sensorColumns(1), rows: [[timestamp, -3.21, null], [timestamp, 0, 15]] },
    { name: 'Baterijos lygis (%)', columns: sensorColumns(0), rows: [[timestamp, 72, 29]] },
  ]);
  const files = unzipSync(data);
  const sheet = strFromU8(files['xl/worksheets/sheet1.xml']);
  const styles = strFromU8(files['xl/styles.xml']);
  const serial = (timestamp.getTime() - Date.UTC(1899, 11, 30)) / 86400000;
  const workbook = strFromU8(files['xl/workbook.xml']);
  const battery = strFromU8(files['xl/worksheets/sheet2.xml']);
  assert.match(workbook, /name="Oro temperatūra \(°C\)"/);
  assert.match(workbook, /name="Baterijos lygis \(%\)"/);
  assert.match(sheet, /ySplit="1".*state="frozen"/);
  assert.match(sheet, /<autoFilter ref="A1:C3"/);
  assert.match(sheet, /<col min="1" max="1" width="27"/);
  assert.match(styles, /formatCode="yyyy-mm-dd hh:mm:ss"/);
  assert.ok(sheet.includes(`<c r="A2" s="2"><v>${serial}</v></c>`));
  assert.match(sheet, /r="B1" s="1" t="inlineStr"><is><t xml:space="preserve">=Node 1<\/t>/);
  assert.match(sheet, /r="B2" s="4"><v>-3\.21<\/v>/);
  assert.doesNotMatch(sheet, /r="C2"/);
  assert.match(sheet, /r="B3" s="4"><v>0<\/v>/);
  assert.match(styles, /numFmtId="165" formatCode="0"/);
  assert.match(battery, /r="B2" s="3"><v>72<\/v>/);
  assert.match(battery, /r="C2" s="3"><v>29<\/v>/);
});
