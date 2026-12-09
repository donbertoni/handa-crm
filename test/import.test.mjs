import test from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import { autoMap, duplicateIds, importFields, importPayload, parseCsv, readImport } from '../src/import.mjs';
import { locales, translate } from '../public/i18n.mjs';
import { csvText } from '../src/domain.mjs';

test('the localized B2B template headers round-trip in all three CRM languages', () => {
  const keys = ['name', 'segment', 'business_type', 'roster_size', 'distribution_markets', 'catalog_release_count'];
  for (const locale of locales) {
    const headers = keys.map(key => translate(locale, importFields[key][0]));
    const [header, row] = parseCsv(Buffer.from(csvText([headers, ['Fixture', 'B2B', translate(locale, 'Gravadora'), 50, 2, 100]], locale)));
    const mapping = autoMap(header);
    assert.deepEqual(mapping, Object.fromEntries(keys.map((key, i) => [key, i])), locale);
    assert.deepEqual(importPayload(row, mapping, {}, [], locale), {
      name: 'Fixture', segment: 'b2b', business_type: 'label', roster_size: '50', distribution_markets: '2', catalog_release_count: '100',
    }, locale);
  }
});

test('import parses BOM, both CSV delimiters, multiline cells and trilingual headers', () => {
  assert.deepEqual(parseCsv(Buffer.from('\uFEFFArtista;Correo electrónico;Notes\r\nBanda;a@example.test;"linha\n""duas"""')),
    [['Artista', 'Correo electrónico', 'Notes'], ['Banda', 'a@example.test', 'linha\n"duas"']]);
  assert.deepEqual(parseCsv(Buffer.from('Artist,Phone\n"Banda, duo",123')), [['Artist', 'Phone'], ['Banda, duo', '123']]);
  assert.deepEqual(autoMap(['Artista', 'Correo electrónico', 'Nome completo', 'Notes']), { artist: 0, email: 1, name: 2, notes: 3 });
  assert.deepEqual(duplicateIds([{ id: 1, artist: 'Água Viva' }, { id: 2, email: 'A@example.test' }],
    { artist: 'agua-viva', email: 'a@example.test' }), [2]);
  assert.deepEqual(importPayload(['TIER B', 'JOSE', 12.5], { tier: 0, rep: 1, estimate: 2 }, {},
    [{ id: 1, name: 'José' }], 'pt-BR'), { tier: 'B', rep: 1, estimate: 1250 });
});

test('CSV limits stop at the first oversized row, column, cell or file', () => {
  assert.equal(parseCsv(Buffer.from('Artist\n' + 'A\n'.repeat(2000))).length, 2001);
  assert.throws(() => parseCsv(Buffer.from('Artist\n' + 'A\n'.repeat(2000) + '"')), /2.000 leads/);
  assert.throws(() => parseCsv(Buffer.from('A,'.repeat(60) + '"')), /60 colunas/);
  assert.throws(() => parseCsv(Buffer.from('Artist\n"' + 'a'.repeat(5001))), /5.000 caracteres/);
  assert.throws(() => parseCsv(Buffer.alloc(5 * 1024 * 1024 + 1)), { status: 413 });
});

test('duplicate names match across legal and stage name columns in either direction', () => {
  const leads = [{ id: 1, name: 'Luísa Melo', artist: 'The River' }, { id: 2, name: 'Rita Ramos', artist: 'A Névoa' }];
  assert.deepEqual(duplicateIds([{ id: 1, name: 'Luísa Melo' }, ...leads.slice(1)],
    { name: 'a nevoa', artist: 'luisa-melo' }), [1]);
  assert.deepEqual(duplicateIds(leads, { name: 'the river' }), [1]);
  assert.deepEqual(duplicateIds(leads, { artist: 'a nevoa' }), [2]);
  assert.deepEqual(duplicateIds(leads, { name: '--', artist: '' }), []);
});

test('distinct stage names or emails prevent duplicate updates even when names overlap', () => {
  const leads = [{ id: 1, name: 'Ana Silva', artist: 'Sun', email: 'sun@example.test' }];
  assert.deepEqual(duplicateIds(leads, { name: 'Ana Silva', artist: 'Moon', email: 'moon@example.test' }), []);
  assert.deepEqual(duplicateIds(leads, { name: 'Ana Silva', artist: 'Moon' }), []);
  assert.deepEqual(duplicateIds(leads, { artist: 'Sun', email: 'moon@example.test' }), []);
  assert.deepEqual(duplicateIds(leads, { artist: 'Moon', email: 'SUN@example.test' }), [1]);
});

function xlsx(rows, otherRows = '<row/>'.repeat(2002) + '<row><c r="BI2"/></row>') {
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const archive = zipSync(Object.fromEntries(Object.entries({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${office}"><sheets><sheet name="Leads" sheetId="9" r:id="rId9"/><sheet name="Archive" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId9" Type="${office}/worksheet" Target="/xl/worksheets/leads.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${main}"><sheetData>${otherRows}</sheetData></worksheet>`,
    'xl/worksheets/leads.xml': `<worksheet xmlns="${main}"><sheetData>${rows}</sheetData></worksheet>`,
  }).map(([key, value]) => [key, strToU8(value)])));
  return readImport({ filename: 'leads.xlsx', file: Buffer.from(archive).toString('base64') });
}

test('import uses workbook order and ignores oversized later worksheets', async () => {
  const sheet = await xlsx('<row r="1"><c r="A1" t="inlineStr"><is><t>Artist</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Água Viva</t></is></c></row>');
  assert.deepEqual(sheet.mapping, { artist: 0 });
  assert.deepEqual(sheet.rows, [{ line: 2, values: ['Água Viva'] }]);
});

test('XLSX preflight bounds row tags and sparse cell coordinates', async () => {
  await assert.rejects(xlsx('<row/>'.repeat(2002)), /2.000 leads/);
  await assert.rejects(xlsx('<row r="2"><c r="A1000000"/></row>'), /2.000 leads/);
  await assert.rejects(xlsx('<row r="2"><c r="BI2"/></row>'), /60 colunas/);
});
