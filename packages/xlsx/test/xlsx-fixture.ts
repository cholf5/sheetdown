/**
 * xlsx 测试夹具：用 exceljs 写一份普通工作簿，再把 sheet1.xml 的公式单元格改写成真实 Excel
 * 产出的 shared / array 公式写法（exceljs 的写库 API 造不出从属格 `<f t="shared" si="0"/>`）。
 *
 * 产物是真正的 .xlsx 字节，不依赖仓库里的二进制文件。
 */
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

function xmlEscape(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function sharedMasterCell(
  address: string,
  ref: string,
  formula: string,
  result: number | string,
  si = 0,
): string {
  return `<c r="${address}"><f t="shared" ref="${ref}" si="${si}">${xmlEscape(formula)}</f><v>${xmlEscape(String(result))}</v></c>`;
}

export function sharedSlaveCell(address: string, result: number | string, si = 0): string {
  return `<c r="${address}"><f t="shared" si="${si}"/><v>${xmlEscape(String(result))}</v></c>`;
}

export function arrayMasterCell(
  address: string,
  ref: string,
  formula: string,
  result: number | string,
): string {
  return `<c r="${address}"><f t="array" ref="${ref}">${xmlEscape(formula)}</f><v>${xmlEscape(String(result))}</v></c>`;
}

export function replaceCell(xml: string, address: string, replacement: string): string {
  const pattern = new RegExp(`<c r="${address}"(?:\\s[^>]*)?(?:/>|>[\\s\\S]*?</c>)`, 'u');
  if (!pattern.test(xml)) throw new Error(`夹具里找不到单元格 ${address}`);
  return xml.replace(pattern, () => replacement);
}

/** 把 exceljs 写出的 sheet1.xml 交给 `rewrite` 改，再压回 xlsx 字节。 */
export async function patchSheet1(
  workbook: ExcelJS.Workbook,
  rewrite: (xml: string) => string,
): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
  const file = zip.file('xl/worksheets/sheet1.xml');
  if (file === null) throw new Error('夹具里没有 xl/worksheets/sheet1.xml');
  const xml = await file.async('string');
  zip.file('xl/worksheets/sheet1.xml', rewrite(xml));
  return zip.generateAsync({ type: 'uint8array' });
}

/**
 * 共享公式夹具：`Calc` 表，A/B 两列是输入，C1 是主格、C2:C5 是 3 个以上从属格。
 *
 * 主格公式 `=A1*B1+$A$1+SUM($A$1:B1)`：有相对格、`$A$1` 绝对引用、以及
 * `$A$1:B1` 这种一端绝对一端相对的区间；缓存值按公式实际结果写。
 */
export async function sharedFormulaXlsx(): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Calc');
  const rows: readonly (readonly [number, number, number])[] = [
    [1, 10, 22],
    [2, 20, 74],
    [3, 30, 157],
    [4, 40, 271],
    [5, 50, 416],
  ];
  for (const row of rows) sheet.addRow([...row]);

  return patchSheet1(workbook, (xml) => {
    const first = rows[0];
    if (first === undefined) throw new Error('共享公式夹具没有数据行');
    let out = replaceCell(
      xml,
      'C1',
      sharedMasterCell('C1', 'C1:C5', 'A1*B1+$A$1+SUM($A$1:B1)', first[2]),
    );
    for (let row = 2; row <= rows.length; row += 1) {
      const entry = rows[row - 1];
      if (entry === undefined) throw new Error(`共享公式夹具缺少第 ${row} 行`);
      out = replaceCell(out, `C${row}`, sharedSlaveCell(`C${row}`, entry[2]));
    }
    return out;
  });
}

/**
 * 数组公式夹具：`Array` 表，B1 是数组公式 `A1:A4*2`（ref `B1:B4`），C1 是一条普通公式。
 */
export async function arrayFormulaXlsx(): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Array');
  sheet.addRow([1, 2, 10]);
  sheet.addRow([2, 4]);
  sheet.addRow([3, 6]);
  sheet.addRow([4, 8]);
  sheet.getCell('C1').value = { formula: 'SUM(A1:A4)', result: 10 };

  return patchSheet1(workbook, (xml) =>
    replaceCell(xml, 'B1', arrayMasterCell('B1', 'B1:B4', 'A1:A4*2', 2)),
  );
}
