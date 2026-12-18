/**
 * e2e 的 fixture workbook：**现造**，不依赖任何真实业务数据。
 *
 * 用仓库里现成的写库工具（`writeWorkbook` + `createFileSystemStorage`）生成，形状是：
 *
 * - `zzz-notes`：`order = 0`，目录名却排在最后 —— 用来证明侧栏按 `order` 而不是按名字排；
 * - `monsters`：`order = 1`，带一条公式 → `checkWorkbook` 会报 `formula/not-verified`（warn）；
 * - `items`：没有 `order`，按目录名参与排序；`freeze_rows = 1` / `freeze_cols = 1`；
 *   B2 = 史莱姆；D 列专门放"看起来一样、类型不一样"的三个格：
 *   `001`（数字）、`1.50`（数字）、`"123"`（文本）。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { numberCell, textCell } from '@sheetdown/model';
import { createFileSystemStorage, writeWorkbook } from '@sheetdown/workbook';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

function row(...values) {
  return values.map((value) =>
    typeof value === 'number' ? numberCell(String(value)) : textCell(value),
  );
}

/** 只写传进来的键；`raw` 决定 `meta.toml` 的真实内容（`saveMeta` 走的是它）。 */
function meta({ order, freezeRows, freezeCols } = {}) {
  const raw = {};
  if (order !== undefined) raw.order = order;
  if (freezeRows !== undefined) raw.freeze_rows = freezeRows;
  if (freezeCols !== undefined) raw.freeze_cols = freezeCols;
  return {
    version: null,
    name: null,
    order: order ?? null,
    freezeRows: freezeRows ?? null,
    freezeCols: freezeCols ?? null,
    raw,
  };
}

export async function createFixtureWorkbook(options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-e2e-'));
  const dir = path.join(root, options.name ?? 'fixture-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'zzz-notes',
        rows: [row('备忘'), row('样式渲染下一轮')],
        meta: meta({ order: 0 }),
      },
      {
        name: 'monsters',
        rows: [row('name', 'atk'), row('史莱姆王', 12), row('哥布林酋长', 20)],
        meta: meta({ order: 1 }),
        // 一条公式就是为了让 check 报一条 warn：`formula/not-verified`。
        // `CellPosition` 是 1 起算（与 A1 记法一致），所以 `{row:2, col:2}` 是 B2。
        formulas: [{ coordinate: { row: 2, col: 2 }, source: '=1+1' }],
      },
      {
        name: 'items',
        rows: [
          row('id', 'name', 'hp', 'literal'),
          [numberCell('1'), textCell('史莱姆'), numberCell('30'), numberCell('001')],
          [numberCell('2'), textCell('哥布林'), numberCell('50'), numberCell('1.50')],
          [numberCell('3'), textCell('哥布林王'), numberCell('70'), textCell('123')],
        ],
        meta: meta({ freezeRows: 1, freezeCols: 1 }),
      },
    ],
  });

  if (options.eol !== undefined || options.bom === true) {
    const file = path.join(dir, 'items', 'data.tsv');
    const text = await readFile(file, 'utf8');
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    const body = lines.join(options.eol ?? '\n');
    await writeFile(file, `${options.bom === true ? '\uFEFF' : ''}${body}`, 'utf8');
  }

  return {
    dir,
    /** `items/data.tsv` 的当前字节（e2e 拿它做字节级比对） */
    async data() {
      return readFile(path.join(dir, 'items', 'data.tsv'));
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 公式 e2e 的夹具：一张 `calc` 表，C2 的**缓存值是过期的**。
 *
 * A2 = 100、B2 = `keep`（非公式格）、C2 的 `data.tsv` 值是 5，而 `formula.tsv` 里写着 `=A2*2`。
 * 打开之后引擎必须算出 200，且只把 C2 吸收成一笔事务；B2 一格都不许动。
 */
export async function createFormulaFixtureWorkbook(name = 'formula-book') {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-formula-e2e-'));
  const dir = path.join(root, name);

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'calc',
        rows: [row('v', 'w', 'doubled'), row(100, 'keep', 5)],
        // `CellPosition` 1 起算：`{row:2, col:3}` = C2
        formulas: [{ coordinate: { row: 2, col: 3 }, source: '=A2*2' }],
      },
    ],
  });

  const dataPath = path.join(dir, 'calc', 'data.tsv');
  const formulaPath = path.join(dir, 'calc', 'formula.tsv');
  return {
    dir,
    async data() {
      return readFile(dataPath);
    },
    async dataText() {
      return readFile(dataPath, 'utf8');
    },
    async formulaText() {
      return readFile(formulaPath, 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 公式编辑 e2e 的夹具：一张 3×3 的 `calc` 表，**留了空格子**给"敲公式"用。
 *
 * 这个仓库的界面还不能"加行"（extent 之外选不中），所以夹具必须自带空位：
 * A1..C3，其中 C2 / C3 是空的。
 *
 * `formulas` 可以直接给（带缓存值），用来做"替换 / 删除已有公式"的用例。
 */
export async function createFormulaEditFixtureWorkbook(options = {}) {
  const formulas = options.formulas ?? [];
  const rows = options.rows ?? [
    ['v', 'w', 'note'],
    [100, 'keep', ''],
    [50, 'other', ''],
  ];
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-formula-edit-e2e-'));
  const dir = path.join(root, options.name ?? 'edit-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'calc',
        rows: rows.map((values) => row(...values)),
        ...(formulas.length > 0 ? { formulas } : {}),
      },
    ],
  });

  const dataPath = path.join(dir, 'calc', 'data.tsv');
  const formulaPath = path.join(dir, 'calc', 'formula.tsv');
  return {
    dir,
    dirName: options.name ?? 'edit-book',
    async dataText() {
      return readFile(dataPath, 'utf8');
    },
    async formulaText() {
      return readFile(formulaPath, 'utf8').catch(() => null);
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 公式点选引用 e2e 夹具：三张表 `calc` / `Sheet2` / `My Sheet`。
 *
 * `calc` 有一行文字与三行数据（A2=100、A3=50、A4=7；B 列文字；C4=9），
 * 另外两张表带简单的文字 / 数字，用来做同表点选、跨表点选（含带引号的表名）与拖选区间。
 * 断言落盘字节时直接把三张表的 `data.tsv` / `formula.tsv` 原始字节读回来比。
 */
export async function createFormulaClickFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-formula-click-e2e-'));
  const dir = path.join(root, 'click-book');
  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'calc',
        rows: [row('a', 'b', 'c'), row(100, 'keep', ''), row(50, 'other', ''), row(7, 8, 9)],
      },
      {
        name: 'Sheet2',
        rows: [row('x', 'y'), row(11, 22), row(33, 44), row(55, 66)],
      },
      {
        name: 'My Sheet',
        rows: [row('m', 'n'), row(5, 6), row(7, 8), row(9, 10)],
      },
    ],
  });
  const file = (sheet, name) => path.join(dir, sheet, name);
  return {
    dir,
    async calcDataBytes() {
      return readFile(file('calc', 'data.tsv'));
    },
    async calcFormulaBytes() {
      return readFile(file('calc', 'formula.tsv')).catch(() => null);
    },
    async sheetBytes(sheet) {
      return {
        data: await readFile(file(sheet, 'data.tsv')),
        formula: await readFile(file(sheet, 'formula.tsv')).catch(() => null),
      };
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 算不出值的夹具：D2 的公式调一个不存在的函数，`data.tsv` 里的缓存值是 7。
 *
 * 口径是“宁可保留磁盘原值，也不静默写一个说不清的值”：打开后 D2 还是 7、不产生脏、
 * 状态栏必须报一句人话。
 */
export async function createBrokenFormulaFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-formula-broken-e2e-'));
  const dir = path.join(root, 'broken-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'calc',
        rows: [row('v', 'broken'), row(100, 7)],
        formulas: [{ coordinate: { row: 2, col: 2 }, source: '=NOSUCHFUNC(1)' }],
      },
    ],
  });

  const dataPath = path.join(dir, 'calc', 'data.tsv');
  return {
    dir,
    async dataText() {
      return readFile(dataPath, 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 样式渲染 e2e 的 fixture：一张 `styled` 表 + 一份 `style.css`。
 *
 * 规则故意互相重叠：矩形给底色 / 字号 / 颜色，B 列取消加粗并改颜色，B2 单格又加回来；
 * C 列隐藏、5 行隐藏、3:5 行高 40、D4 取消背景并左对齐；末尾再放一条非法选择器（`B0`），
 * 证明它只被跳过、不会把整张表画成空白。
 */
const STYLE_FIXTURE_CSS = `A1:D5 { bold; size: 12; color: #112233; bg: #EEEEEE; align: center }
A { width: 130 }
B { width: 120; bold: false; color: #445566 }
B2 { bold; bg: #FFCC00 }
3:5 { italic; height: 40 }
C { hidden }
5 { hidden }
D4 { bg: none; align: left }
B0 { bg: #000000 }
`;

export async function createStyleFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-style-e2e-'));
  const dir = path.join(root, 'style-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'styled',
        rows: [
          row('a', 'b', 'c', 'd'),
          row('1', '2', '3', '4'),
          row('5', '6', '7', '8'),
          row('9', '10', '11', '12'),
          row('13', '14', '15', '16'),
        ],
      },
    ],
  });
  await writeFile(path.join(dir, 'styled', 'style.css'), STYLE_FIXTURE_CSS, 'utf8');

  return {
    dir,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 样式编辑 e2e 的 fixture：一张 `styled` 表 + 一条评论 + 两条干净规则，方便逐字节对比。
 * `B2` 初始没有任何规则提及（只有矩形给的颜色），所以第一次点加粗会新增一条 `B2` 规则。
 */
const STYLE_EDIT_FIXTURE_CSS = `/* 样式编辑夹具 */
A1:C3 { color: #112233 }
B { width: 120 }
`;

export async function createStyleEditFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-style-edit-e2e-'));
  const dir = path.join(root, 'edit-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'styled',
        rows: [row('a', 'b', 'c'), row('1', '2', '3'), row('5', '6', '7')],
      },
    ],
  });
  await writeFile(path.join(dir, 'styled', 'style.css'), STYLE_EDIT_FIXTURE_CSS, 'utf8');

  return {
    dir,
    stylePath: path.join(dir, 'styled', 'style.css'),
    async style() {
      return readFile(path.join(dir, 'styled', 'style.css'), 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 拖拽（列宽 / 行高）e2e 的夹具：一张 `sizes` 表 + 两条宽度规则。
 *
 * A = 100px、B = 120px、第 2 行… 行高都是默认 26px（`toWorkbookData` 里定的），
 * 所以 e2e 算出来的边界坐标是确定的：拖 B 的右边界 = 行头 46 + 100 + 120。
 */
const RESIZE_FIXTURE_CSS = `/* 拖拽夹具 */
A { width: 100 }
B { width: 120 }
`;

export async function createResizeFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-resize-e2e-'));
  const dir = path.join(root, 'resize-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'sizes',
        rows: [row('a', 'b', 'c'), row('1', '2', '3'), row('4', '5', '6'), row('7', '8', '9')],
      },
    ],
  });
  await writeFile(path.join(dir, 'sizes', 'style.css'), RESIZE_FIXTURE_CSS, 'utf8');

  return {
    dir,
    async style() {
      return readFile(path.join(dir, 'sizes', 'style.css'), 'utf8');
    },
    async data() {
      return readFile(path.join(dir, 'sizes', 'data.tsv'), 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 隐藏 / 显示行列 e2e 的夹具：一张 `grid` 表 + 两条干净规则。
 *
 * `B { width: 120 }` 故意用宽容读的单字母写法：隐藏列写出去的是 `B:B { hidden }`，
 * 两条规则各自保留、互不改写——取消隐藏之后仍然是 `B:B { hidden: false }`，而不是整条规则消失。
 */
const VISIBILITY_FIXTURE_CSS = `/* 隐藏行列夹具 */
A1:C4 { color: #112233 }
B { width: 120 }
`;

export async function createVisibilityFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-visibility-e2e-'));
  const dir = path.join(root, 'visibility-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'grid',
        rows: [row('a', 'b', 'c'), row('1', '2', '3'), row('4', '5', '6'), row('7', '8', '9')],
      },
    ],
  });
  await writeFile(path.join(dir, 'grid', 'style.css'), VISIBILITY_FIXTURE_CSS, 'utf8');

  return {
    dir,
    /** `grid/style.css` 的当前字节（e2e 拿它做字节级比对） */
    async style() {
      return readFile(path.join(dir, 'grid', 'style.css'), 'utf8');
    },
    /** `grid/data.tsv` 的当前字节 */
    async data() {
      return readFile(path.join(dir, 'grid', 'data.tsv'), 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 导入 / 导出 e2e 的 xlsx 夹具：**现造**，不在仓库里放二进制。
 *
 * 形状：`orders` 两张行 + 一处合并单元格（`A1:B1`）+ 两格公式；`people` 一张普通表。
 * 合并单元格故意留着——它是"丢弃报告"里最容易被漏报的一类。
 */
export async function createXlsxFixture(name = 'fixture-orders') {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-xlsx-e2e-'));
  const file = path.join(root, `${name}.xlsx`);

  const workbook = new ExcelJS.Workbook();
  const orders = workbook.addWorksheet('orders');
  orders.getCell('A1').value = 'id';
  orders.mergeCells('A1:B1');
  orders.getCell('A2').value = 1;
  orders.getCell('B2').value = 10;
  orders.getCell('C2').value = { formula: 'A2*10', result: 10 };
  orders.getCell('A3').value = 2;
  orders.getCell('B3').value = 20;
  orders.getCell('C3').value = { formula: 'A3*10', result: 20 };

  const people = workbook.addWorksheet('people');
  people.getCell('A1').value = 'name';
  people.getCell('B1').value = 'role';
  people.getCell('A2').value = 'Ann';
  people.getCell('B2').value = 'CEO';

  await writeFile(file, Buffer.from(await workbook.xlsx.writeBuffer()));
  return {
    root,
    file,
    name,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function replaceXlsxCell(xml, address, replacement) {
  const pattern = new RegExp(`<c r="${address}"(?:\\s[^>]*)?(?:/>|>[\\s\\S]*?</c>)`, 'u');
  if (!pattern.test(xml)) throw new Error(`xlsx 夹具里找不到单元格 ${address}`);
  return xml.replace(pattern, () => replacement);
}

/**
 * 共享公式 e2e 的 xlsx 夹具：主格 `C1` + 从属格 `C2:C5`（公式含 `$A$1` 与 `$A$1:B1` 区间），
 * 外加一个数组公式 `E1:E5`（用来核对丢弃报告里的条数与位置）。
 */
export async function createSharedFormulaXlsxFixture(name = 'fixture-shared') {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-shared-xlsx-e2e-'));
  const file = path.join(root, `${name}.xlsx`);
  const rows = [
    [1, 10, 22, 2],
    [2, 20, 74, 4],
    [3, 30, 157, 6],
    [4, 40, 271, 8],
    [5, 50, 416, 10],
  ];
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Calc');
  for (const row of rows) sheet.addRow(row);

  const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
  const sheetFile = zip.file('xl/worksheets/sheet1.xml');
  if (sheetFile === null) throw new Error('xlsx 夹具里没有 sheet1.xml');
  let xml = await sheetFile.async('string');
  xml = replaceXlsxCell(
    xml,
    'C1',
    `<c r="C1"><f t="shared" ref="C1:C5" si="0">A1*B1+$A$1+SUM($A$1:B1)</f><v>22</v></c>`,
  );
  for (let row = 2; row <= 5; row += 1) {
    xml = replaceXlsxCell(
      xml,
      `C${row}`,
      `<c r="C${row}"><f t="shared" si="0"/><v>${rows[row - 1][2]}</v></c>`,
    );
  }
  xml = replaceXlsxCell(xml, 'D1', `<c r="D1"><f t="array" ref="D1:D5">A1:A5*2</f><v>2</v></c>`);
  zip.file('xl/worksheets/sheet1.xml', xml);
  await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));

  return {
    root,
    file,
    name,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * sheet 管理 e2e 的夹具：`items` + `calc` 两张表，`calc` 的 B2 公式**提到了 `items`**。
 *
 * 这样改名时 `sheet.rename` 会报一条 warning（"旧名仍被公式引用"），e2e 能断言它真的显示出来、
 * 而且保存之后 `formula.tsv` 一个字都没被改。`items/data.tsv` 的字节已知，用来做逐字节比对。
 */
export async function createSheetManageFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-sheet-manage-e2e-'));
  const dir = path.join(root, 'manage-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'items',
        rows: [row('id', 'name', 'hp'), row(1, '史莱姆', 30), row(2, '哥布林', 50)],
      },
      {
        name: 'calc',
        rows: [row('marker', 'link'), row(7, 8)],
        formulas: [{ coordinate: { row: 2, col: 2 }, source: '=items!A2' }],
      },
    ],
  });

  const dataPath = path.join(dir, 'items', 'data.tsv');
  return {
    dir,
    dataPath,
    async data() {
      return readFile(dataPath);
    },
    async dataText() {
      return readFile(dataPath, 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 末尾扩展 e2e 的夹具：一张 **3 行 × 2 列** 的 `grid` 表，字节已知、没有样式与公式。
 *
 * 3×2 是故意的：加 3 行之后第 4/5/6 行原本不存在，加 2 列之后 C/D 列原本不存在。
 * `data.tsv` 的原始字节是 `a\tb\n1\t2\n3\t4\n` —— e2e 拿它做逐字节比对。
 */
export async function createExtentFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-extent-e2e-'));
  const dir = path.join(root, 'extent-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'grid',
        rows: [row('a', 'b'), row(1, 2), row(3, 4)],
      },
    ],
  });

  const dataPath = path.join(dir, 'grid', 'data.tsv');
  return {
    dir,
    async data() {
      return readFile(dataPath);
    },
    async dataText() {
      return readFile(dataPath, 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 保存冲突 e2e 的夹具：一张 **4 行 × 3 列** 的 `items` 表，没有样式 / 公式（少一点噪音）。
 *
 * ```
 * id  name      hp
 * 1   史莱姆     30
 * 2   哥布林     50
 * 3   哥布林王   70
 * ```
 *
 * e2e 在应用打开之后**直接改磁盘上的 `items/data.tsv`**（改一行 / 删一行），
 * 于是"外部改动"是真的外部改动，不是桩的。
 */
export async function createConflictFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-conflict-e2e-'));
  const dir = path.join(root, 'conflict-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'items',
        rows: [
          row('id', 'name', 'hp'),
          row(1, '史莱姆', 30),
          row(2, '哥布林', 50),
          row(3, '哥布林王', 70),
        ],
      },
    ],
  });

  const dataPath = path.join(dir, 'items', 'data.tsv');
  return {
    dir,
    dataPath,
    /** `items/data.tsv` 的当前字节（e2e 拿它做字节级比对） */
    async data() {
      return readFile(dataPath);
    },
    async dataText() {
      return readFile(dataPath, 'utf8');
    },
    /** 外部改动：整份重写 data.tsv（删行 / 改行都在这里发生） */
    async writeDataText(text) {
      await writeFile(dataPath, text, 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 外部改动主动检测 e2e 的夹具：一张 `items` 表，表头 + 9 行数据（10 个物理行）。
 *
 * 行数够多是为了验"变更块上下各 3 行上下文"：改第 6 个物理行（第 5 行数据）时，
 * 上下文应包含它上面 3 行（slime-2..4）与下面 3 行（slime-6..8），首行与末行不出现。
 */
export async function createExternalWatchFixtureWorkbook(options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-external-watch-e2e-'));
  const dir = path.join(root, options.name ?? 'external-book');
  const rows = [row('id', 'name', 'hp')];
  for (let id = 1; id <= 9; id += 1) rows.push(row(id, `slime-${id}`, 10 + id));

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [{ name: 'items', rows }],
  });

  const dataPath = path.join(dir, 'items', 'data.tsv');
  return {
    dir,
    dataPath,
    async data() {
      return readFile(dataPath);
    },
    async dataText() {
      return readFile(dataPath, 'utf8');
    },
    async writeDataText(text) {
      await writeFile(dataPath, text, 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 行插入 / 删除 e2e 的夹具：一张 4 行 × 4 列（最后一行才有 D 列值）的 `items` 表，
 * 带 style.css（列宽 / 行高 / 单元格 / 矩形 / 隐藏）与 formula.tsv（自引用、随行移动、跨行引用）。
 *
 * D4 的公式 `=A2*10` 特意引用第 2 行：删除第 2 行时必须拒绝整条命令，
 * 而删除中间的第三行（第 3 行）不碰它，可以正常上移。
 */
const ROW_EDIT_CSS = `${[
  'A:A { width: 120 }',
  '2:4 { height: 30 }',
  'B2 { bold }',
  'B4 { italic }',
  'A1:D4 { bg: #FFFFFF }',
].join('\n')}\n`;

const ROW_EDIT_FORMULA = `${['C2\t=A2*10', 'C3\t=A3*10', 'C4\t=A4*10', 'D4\t=A2*10'].join('\n')}\n`;

export async function createRowEditFixtureWorkbook(options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-row-edit-e2e-'));
  const dir = path.join(root, 'row-book');
  const rangeFormula = options.rangeFormula === true;

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'items',
        rows: [
          row('id', 'name', 'val'),
          rangeFormula
            ? [numberCell('1'), textCell('史莱姆'), numberCell('10'), numberCell('3')]
            : row(1, '史莱姆', 10),
          row(2, '哥布林', 20),
          [numberCell('3'), textCell('哥布林王'), numberCell('30'), numberCell('10')],
        ],
        formulas: [
          { coordinate: { row: 2, col: 3 }, source: '=A2*10' },
          ...(rangeFormula ? [{ coordinate: { row: 2, col: 4 }, source: '=COUNTA(A1:A3)' }] : []),
          { coordinate: { row: 3, col: 3 }, source: '=A3*10' },
          { coordinate: { row: 4, col: 3 }, source: '=A4*10' },
          { coordinate: { row: 4, col: 4 }, source: '=A2*10' },
        ],
      },
    ],
  });
  const sheetDir = path.join(dir, 'items');
  await writeFile(path.join(sheetDir, 'style.css'), ROW_EDIT_CSS, 'utf8');
  await writeFile(
    path.join(sheetDir, 'formula.tsv'),
    rangeFormula
      ? ['C2\t=A2*10', 'D2\t=COUNTA(A1:A3)', 'C3\t=A3*10', 'C4\t=A4*10', 'D4\t=A2*10'].join('\n') +
          '\n'
      : ROW_EDIT_FORMULA,
    'utf8',
  );

  const file = (name) => path.join(sheetDir, name);
  return {
    dir,
    async dataText() {
      return readFile(file('data.tsv'), 'utf8');
    },
    async styleText() {
      return readFile(file('style.css'), 'utf8');
    },
    async formulaText() {
      return readFile(file('formula.tsv'), 'utf8');
    },
    async bytes() {
      return {
        data: await readFile(file('data.tsv')),
        style: await readFile(file('style.css')),
        formula: await readFile(file('formula.tsv')),
      };
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 按列排序 e2e 的夹具：一张 4 行 × 3 列的 `items` 表（`blanks` 时换成含空白值的表）。
 *
 * - 默认不带公式：数据 / 样式 / 撤销用例要断言 `data.tsv` 的**行序**，不能被引擎重算搅进来；
 * - `withFormulas: true` 加三条随行走的公式（缓存值与打开时一致，不制造额外重算）；
 * - `outsideReference: true` 另开一张 `other` 表，`A1 =items!A2` 在排序范围之外引用被排序的行——
 *   确认框用例靠它。
 * - 默认 `style.css`：列宽 / 行高 / 跨两行的单元格规则 / 全数据范围矩形 / 隐藏行。
 */
export async function createSortFixtureWorkbook(options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-sort-e2e-'));
  const dir = path.join(root, 'sort-book');
  const blanks = options.blanks === true;
  const withFormulas = options.withFormulas === true;
  const outsideReference = options.outsideReference === true;

  const rows = blanks
    ? [
        row('id', 'name'),
        row('b', 'B'),
        row('', ''),
        row('10', 'Ten'),
        row('a', 'A'),
        row('2', 'Two'),
      ]
    : [row('id', 'name', 'val'), row(3, 'C', 30), row(1, 'A', 10), row(2, 'B', 20)];

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'items',
        rows,
        formulas: withFormulas
          ? [
              { coordinate: { row: 2, col: 3 }, source: '=A2*10' },
              { coordinate: { row: 3, col: 3 }, source: '=A3*10' },
              { coordinate: { row: 4, col: 3 }, source: '=A4*10' },
            ]
          : [],
        meta: blanks ? meta({ order: 0 }) : meta({ order: 0, freezeRows: 1 }),
      },
      ...(outsideReference
        ? [
            {
              name: 'other',
              rows: [row('x'), row(3)],
              formulas: [{ coordinate: { row: 1, col: 1 }, source: '=items!A2' }],
              meta: meta({ order: 1 }),
            },
          ]
        : []),
    ],
  });
  const sheetDir = path.join(dir, 'items');
  const style = blanks
    ? ''
    : `${[
        'A:A { width: 120 }',
        '2:2 { height: 30 }',
        'B2:B3 { italic }',
        'A2:C4 { bg: #FFFFFF }',
        '3:3 { hidden }',
      ].join('\n')}\n`;
  if (style !== '') await writeFile(path.join(sheetDir, 'style.css'), style, 'utf8');
  const formulas = withFormulas ? ['C2\t=A2*10', 'C3\t=A3*10', 'C4\t=A4*10'] : [];
  if (formulas.length > 0) {
    await writeFile(path.join(sheetDir, 'formula.tsv'), `${formulas.join('\n')}\n`, 'utf8');
  }

  const file = (name) => path.join(sheetDir, name);
  return {
    dir,
    async dataText() {
      return readFile(file('data.tsv'), 'utf8');
    },
    async styleText() {
      return readFile(file('style.css'), 'utf8');
    },
    async formulaText() {
      return readFile(file('formula.tsv'), 'utf8');
    },
    async bytes() {
      return {
        data: await readFile(file('data.tsv')),
        style: await readFile(file('style.css')),
        ...(withFormulas ? { formula: await readFile(file('formula.tsv')) } : {}),
      };
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 列插入 / 删除 e2e 的夹具：一张 4 行 × 4 列的 `items` 表，带 style.css（列宽 / 行高 /
 * 单元格 / 矩形）与 formula.tsv（单元格引用 + 跨列引用）。
 *
 * `referencingColB: true` 时把 D4 换成引用 B1:B4 的公式，用来测"删除被公式引用的列"被拒。
 */
const COLUMN_EDIT_CSS = `${[
  'A:A { width: 120 }',
  'B:C { width: 90 }',
  '2:4 { height: 30 }',
  'B2 { italic }',
  'C2 { bold }',
  'A1:D4 { bg: #FFFFFF }',
].join('\n')}\n`;

export async function createColumnEditFixtureWorkbook(options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-col-edit-e2e-'));
  const dir = path.join(root, 'col-book');
  const referencingColB = options.referencingColB === true;
  const rangeFormula = options.rangeFormula === true;
  const formulas = referencingColB
    ? ['C2\t=A2*10', 'D2\t=C2*2', 'C3\t=A3*10', 'C4\t=A4*10', 'D4\t=COUNTA(B1:B4)']
    : rangeFormula
      ? ['C2\t=A2*10', 'D2\t=C2*2', 'C3\t=A3*10', 'D3\t=COUNTA(A1:B1)', 'C4\t=A4*10']
      : ['C2\t=A2*10', 'D2\t=C2*2', 'C3\t=A3*10', 'C4\t=A4*10'];

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'items',
        rows: [
          row('id', 'name', 'val', 'double'),
          [numberCell('1'), textCell('史莱姆'), numberCell('10'), numberCell('20')],
          [
            numberCell('2'),
            textCell('哥布林'),
            numberCell('20'),
            numberCell(rangeFormula ? '2' : '40'),
          ],
          [
            numberCell('3'),
            textCell('哥布林王'),
            numberCell('30'),
            numberCell(referencingColB ? '4' : '60'),
          ],
        ],
        formulas: [
          { coordinate: { row: 2, col: 3 }, source: '=A2*10' },
          { coordinate: { row: 2, col: 4 }, source: '=C2*2' },
          { coordinate: { row: 3, col: 3 }, source: '=A3*10' },
          { coordinate: { row: 4, col: 3 }, source: '=A4*10' },
          ...(referencingColB
            ? [{ coordinate: { row: 4, col: 4 }, source: '=COUNTA(B1:B4)' }]
            : rangeFormula
              ? [{ coordinate: { row: 3, col: 4 }, source: '=COUNTA(A1:B1)' }]
              : []),
        ],
      },
    ],
  });
  const sheetDir = path.join(dir, 'items');
  await writeFile(path.join(sheetDir, 'style.css'), COLUMN_EDIT_CSS, 'utf8');
  await writeFile(path.join(sheetDir, 'formula.tsv'), `${formulas.join('\n')}\n`, 'utf8');

  const file = (name) => path.join(sheetDir, name);
  return {
    dir,
    async dataText() {
      return readFile(file('data.tsv'), 'utf8');
    },
    async styleText() {
      return readFile(file('style.css'), 'utf8');
    },
    async formulaText() {
      return readFile(file('formula.tsv'), 'utf8');
    },
    async bytes() {
      return {
        data: await readFile(file('data.tsv')),
        style: await readFile(file('style.css')),
        formula: await readFile(file('formula.tsv')),
      };
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 公式拖拽填充 e2e 的夹具：一张 5 行的 `fill` 表 + 一份 `style.css`。
 *
 * ```
 *     A   B   C              D
 * 1   v   5   double         scaled
 * 2   10  2   =A2*2          =$B$1*A2   （缓存值 20 / 50）
 * 3   20  3
 * 4   30  4
 * 5   40  5
 * ```
 * C 列 / D 列的公式各自带相对与绝对引用；style.css 用来做撤销后的三件套字节比对。
 */
export async function createFillFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-fill-e2e-'));
  const dir = path.join(root, 'fill-book');
  const style = '/* 填充夹具 */\nA1:D1 { bold }\n';

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'fill',
        rows: [
          row('v', 5, 'double', 'scaled'),
          [numberCell('10'), numberCell('2'), numberCell('20'), numberCell('50')],
          [numberCell('20'), numberCell('3')],
          [numberCell('30'), numberCell('4')],
          [numberCell('40'), numberCell('5')],
        ],
        formulas: [
          { coordinate: { row: 2, col: 3 }, source: '=A2*2' },
          { coordinate: { row: 2, col: 4 }, source: '=$B$1*A2' },
        ],
      },
    ],
  });
  await writeFile(path.join(dir, 'fill', 'style.css'), style, 'utf8');

  const files = {
    data: path.join(dir, 'fill', 'data.tsv'),
    style: path.join(dir, 'fill', 'style.css'),
    formula: path.join(dir, 'fill', 'formula.tsv'),
  };
  return {
    dir,
    files,
    async dataBytes() {
      return readFile(files.data);
    },
    async styleBytes() {
      return readFile(files.style);
    },
    async formulaBytes() {
      return readFile(files.formula);
    },
    async dataText() {
      return readFile(files.data, 'utf8');
    },
    async formulaText() {
      return readFile(files.formula, 'utf8').catch(() => null);
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 冻结窗格 e2e 的夹具：两张表 `grid`（4×4，带一份 `version = 2` 的 meta.toml、初始不冻结）
 * 与 `other`（3×3，没有 meta.toml）。两张表各自有自己的 meta.toml 状态，用来验证切表不串值。
 */
export async function createFreezeFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-freeze-e2e-'));
  const dir = path.join(root, 'freeze-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'grid',
        rows: [row('a', 'b', 'c', 'd'), row(1, 2, 3, 4), row(5, 6, 7, 8), row(9, 10, 11, 12)],
      },
      {
        name: 'other',
        rows: [row('x', 'y', 'z'), row(1, 2, 3), row(4, 5, 6)],
      },
    ],
  });
  await writeFile(path.join(dir, 'grid', 'meta.toml'), 'version = 2\n', 'utf8');

  const gridMeta = path.join(dir, 'grid', 'meta.toml');
  const otherMeta = path.join(dir, 'other', 'meta.toml');
  return {
    dir,
    gridMeta,
    otherMeta,
    async gridMetaBytes() {
      return readFile(gridMeta);
    },
    async gridMetaText() {
      return readFile(gridMeta, 'utf8');
    },
    async otherMetaText() {
      return readFile(otherMeta, 'utf8').catch(() => null);
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 公式引用校验 e2e 夹具 A：`calc!B2` 引用不存在的 `Sheet9!A1`。
 * 诊断应点名公式与坐标；因为目标表不存在，点击不该跳转，只在状态栏说清楚。
 */
export async function createMissingSheetRefFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-ref-missing-e2e-'));
  const dir = path.join(root, 'missing-ref-book');
  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'calc',
        rows: [row('a', 'b'), row(1, 2), row(3, 4)],
        formulas: [{ coordinate: { row: 2, col: 2 }, source: '=Sheet9!A1' }],
      },
    ],
  });
  return {
    dir,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 公式引用校验 e2e 夹具 B：`A1 = =A1` 自引用；`B1 = =C1` / `C1 = =B1` 两格循环。
 * 诊断面板应同时出现 ref-self 与 ref-cycle 两条；点击分别跳到 A1 / C1。
 */
export async function createFormulaRefCycleFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-ref-cycle-e2e-'));
  const dir = path.join(root, 'cycle-ref-book');
  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'calc',
        rows: [row('a', 'b', 'c'), row(1, 2, 3), row(4, 5, 6)],
        formulas: [
          { coordinate: { row: 1, col: 1 }, source: '=A1' },
          { coordinate: { row: 1, col: 2 }, source: '=C1' },
          { coordinate: { row: 1, col: 3 }, source: '=B1' },
        ],
      },
    ],
  });
  return {
    dir,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 公式引用校验 e2e 夹具 C：跨表两格环 `calc!A1 → items!B2 → calc!A1`。
 * 点击循环诊断应切到被引用的 `items` 表并选中 B2。
 */
export async function createCrossSheetCycleFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-ref-cross-e2e-'));
  const dir = path.join(root, 'cross-ref-book');
  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'calc',
        rows: [row('a', 'b'), row(1, 2)],
        formulas: [{ coordinate: { row: 1, col: 1 }, source: '=items!B2' }],
      },
      {
        name: 'items',
        rows: [row('x', 'y'), row(3, 4)],
        formulas: [{ coordinate: { row: 2, col: 2 }, source: '=calc!A1' }],
      },
    ],
  });
  return {
    dir,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 公式引用校验 e2e 夹具 D：一切正常的工作簿（防误报回归）。
 * `calc` 的公式只引用本表普通格与合法区间（含 `$`、区间、跨行），另一张 `My Sheet` 存在但不被引用；
 * 缓存值与算出来的值一致，打开时不产生重算改动。
 */
export async function createCleanFormulaRefsFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-ref-clean-e2e-'));
  const dir = path.join(root, 'clean-ref-book');
  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'calc',
        rows: [row('h1', 'h2', 'h3'), row(1, 2, 3), row(4, 5, 8)],
        formulas: [
          { coordinate: { row: 2, col: 3 }, source: '=SUM($A$2:B2)' },
          { coordinate: { row: 3, col: 2 }, source: '=SUM(A2:A3)' },
          { coordinate: { row: 3, col: 3 }, source: '=A3*2' },
        ],
      },
      {
        name: 'My Sheet',
        rows: [row('x'), row(2)],
      },
    ],
  });
  return {
    dir,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * schema adapter e2e 夹具：`items` 表带一份合法的 `schema.toml`，数据故意种满每类违规；
 * 另一张 `broken` 表种表头三码（重复列名 / 空表头 / 行比表头宽）。
 *
 * `withSchema: false` 时不写 `schema.toml`（用来验证删掉 schema 后零 schema 诊断）。
 */
export async function createSchemaFixtureWorkbook(options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-schema-e2e-'));
  const dir = path.join(root, options.name ?? 'schema-book');

  const schemaText = `version = 1

[sheets.items]
id = { type = "int", required = true }
name = { type = "string", required = true }
rarity = { type = "enum", values = ["common", "rare", "epic"], required = true }
hp = { type = "int", min = 0, max = 100 }
drop_rate = { type = "float", min = 0, max = 1 }
boss = { type = "bool" }
ghost = { type = "string" }
`;

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'items',
        rows: [
          row('id', 'name', 'rarity', 'hp', 'drop_rate', 'boss'),
          row('x', '史莱姆', 'legendary', 120, 0.5, 'true'),
          row(2, '', 'rare', 50, 1.5, 'maybe'),
          row(3, '哥布林', 'epic', 10, 0.25, 'false'),
        ],
      },
      {
        name: 'broken',
        rows: [row('id', '', 'id'), row(1, 'a', 'b', 'c')],
      },
    ],
  });

  const schemaPath = path.join(dir, 'schema.toml');
  if (options.withSchema !== false) await writeFile(schemaPath, schemaText, 'utf8');

  return {
    dir,
    schemaPath,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * schema 修复回路夹具：只有两个违规格（A2 类型不对、B2 越界），方便在桌面端逐个修好。
 */
export async function createSchemaFixFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-schema-fix-e2e-'));
  const dir = path.join(root, 'schema-fix');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'items',
        rows: [row('id', 'hp'), row('x', -5)],
      },
    ],
  });
  await writeFile(
    path.join(dir, 'schema.toml'),
    'version = 1\n[sheets.items]\nid = { type = "int", required = true }\nhp = { type = "int", min = 0 }\n',
    'utf8',
  );

  return {
    dir,
    async data() {
      return readFile(path.join(dir, 'items', 'data.tsv'));
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 查找 / 替换 e2e 的夹具：一张 `find` 表，5 行 × 3 列。
 *
 * 搜索词 "cat"（不区分大小写）命中 6 格：A2 / B2 / C2 / A4 / B4 / B5；区分大小写命中 3 格：
 * B2 / A4 / B5。C2 是公式格（`=UPPER("CAT")`，缓存值 `CAT`），独立于其它格，
 * 用来验证「命中公式格可以跳过去看，但替换时跳过并计数，formula.tsv 不动」。
 */
export async function createFindReplaceFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-find-replace-e2e-'));
  const dir = path.join(root, 'find-book');
  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'find',
        rows: [
          row('word', 'note', 'copy'),
          row('Cat', 'cat food', 'CAT'),
          row('Dog', 'hotdog', 'DOG'),
          row('cat', 'Catalog', 42),
          row('bird', 'cat', 7),
        ],
        formulas: [{ coordinate: { row: 2, col: 3 }, source: '=UPPER("CAT")' }],
      },
    ],
  });
  const dataPath = path.join(dir, 'find', 'data.tsv');
  const formulaPath = path.join(dir, 'find', 'formula.tsv');
  return {
    dir,
    async dataBytes() {
      return readFile(dataPath);
    },
    async dataText() {
      return readFile(dataPath, 'utf8');
    },
    async formulaBytes() {
      return readFile(formulaPath);
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 实时诊断 e2e 的夹具：**一开始完全合规**的书。
 *
 * - `items`：schema 要求 `id` 是 int 必填、`hp` 是 int 且 ≥ 0；A2 = 1、B2 = 30，没有违规；
 * - `calc`：B2 有一条合法跨表公式 `=items!B2`，用来在编辑期改成不存在的表。
 *
 * 用例会在**不保存**的情况下把 A2 改成文本 / 把公式改成 `=Missing!A1`，直读磁盘核对"还没写"。
 */
export async function createLiveDiagnosticsFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-live-e2e-'));
  const dir = path.join(root, 'live-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'items',
        rows: [row('id', 'hp'), row(1, 30), row(2, 50)],
      },
      {
        name: 'calc',
        rows: [row('label', 'value'), row('total', 30)],
        formulas: [{ coordinate: { row: 2, col: 2 }, source: '=items!B2' }],
      },
    ],
  });
  await writeFile(
    path.join(dir, 'schema.toml'),
    'version = 1\n[sheets.items]\nid = { type = "int", required = true }\nhp = { type = "int", min = 0 }\n',
    'utf8',
  );

  return {
    dir,
    async itemsData() {
      return readFile(path.join(dir, 'items', 'data.tsv'), 'utf8');
    },
    async calcFormula() {
      return readFile(path.join(dir, 'calc', 'formula.tsv'), 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 筛选 e2e 的夹具：两张表 `grid`（5 行 × 3 列，带一条干净规则）与 `other`（3 行 × 2 列）。
 *
 * `grid` 的 B 列有三个不同的值（史莱姆 / 哥布林 / 哥布林王），用来做"按列值筛"；
 * 第 0 行是表头（`id/kind/hp`）——筛选按**字面值**作用于每一行，表头行同样参与匹配。
 * `other` 用来验证"每张表自己的筛选状态，不串"。两张表的字节都拿来逐字节比对。
 */
const FILTER_FIXTURE_CSS = `/* 筛选夹具 */
A1:C5 { color: #112233 }
`;

export async function createFilterFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-filter-e2e-'));
  const dir = path.join(root, 'filter-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'grid',
        rows: [
          row('id', 'kind', 'hp'),
          row(1, '史莱姆', 30),
          row(2, '哥布林', 50),
          row(3, '史莱姆', 70),
          row(4, '哥布林王', 90),
        ],
      },
      {
        name: 'other',
        rows: [row('id', 'kind'), row(1, '史莱姆'), row(2, '哥布林')],
      },
    ],
  });
  await writeFile(path.join(dir, 'grid', 'style.css'), FILTER_FIXTURE_CSS, 'utf8');

  const file = (sheet, name) => path.join(dir, sheet, name);
  return {
    dir,
    async gridData() {
      return readFile(file('grid', 'data.tsv'));
    },
    async gridDataText() {
      return readFile(file('grid', 'data.tsv'), 'utf8');
    },
    async gridStyle() {
      return readFile(file('grid', 'style.css'), 'utf8');
    },
    async otherData() {
      return readFile(file('other', 'data.tsv'), 'utf8');
    },
    async otherStyle() {
      return readFile(file('other', 'style.css'), 'utf8').catch(() => null);
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 右键菜单 e2e 的夹具：`calc` 三行数据（id 列故意是 1 / 3 / 2）+ `other!A2 =calc!A2`。
 *
 * 公式引用了被排序的行，所以排序（无论从工具栏还是右键菜单）都会先弹引用确认框——
 * 两个入口的最终字节可以直接对照。行 / 列、清除、插入删除也都在这张表上做。
 */
export async function createContextMenuFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-context-menu-e2e-'));
  const dir = path.join(root, 'menu-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'calc',
        rows: [
          row('id', 'name', 'val'),
          [numberCell('1'), textCell('alpha'), numberCell('10')],
          [numberCell('3'), textCell('gamma'), numberCell('30')],
          [numberCell('2'), textCell('beta'), numberCell('20')],
        ],
      },
      {
        name: 'other',
        rows: [row('ref', 'v'), row(1, 'placeholder')],
        // 1 起算：`{row:2, col:1}` = A2；它引用了 `calc` 的第 2 行（被排序范围之外）。
        formulas: [{ coordinate: { row: 2, col: 1 }, source: '=calc!A2' }],
      },
    ],
  });

  const file = (sheet, name) => path.join(dir, sheet, name);
  return {
    dir,
    async data(sheet = 'calc') {
      return readFile(file(sheet, 'data.tsv'), 'utf8');
    },
    async formula(sheet = 'other') {
      return readFile(file(sheet, 'formula.tsv'), 'utf8').catch(() => null);
    },
    async bytes() {
      return {
        data: await readFile(file('calc', 'data.tsv')),
        formula: await readFile(file('calc', 'formula.tsv')).catch(() => null),
      };
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 视图缩放 e2e 的夹具：两张表 `grid`（4×5，C2 一条公式，用来在缩放后拖填充柄）
 * 与 `other`（3×3，用来验证切表之后缩放还在）。
 *
 * 缩放是纯视图状态：夹具只提供"能证明磁盘没动"的三件套字节。
 */
export async function createZoomFixtureWorkbook(name = 'zoom-book') {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-zoom-e2e-'));
  const dir = path.join(root, name);

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'grid',
        rows: [
          row('a', 'b', 'double', 'x'),
          [numberCell('10'), numberCell('2'), numberCell('20')],
          [numberCell('20'), numberCell('3')],
          [numberCell('30'), numberCell('4')],
          [numberCell('40'), numberCell('5')],
          // 够长才滚得动：e2e 在 150% 下滚一次滚轮，证明缩放之后照样能滚。
          ...Array.from({ length: 25 }, (_, index) => [
            numberCell(String((index + 5) * 10)),
            numberCell(String(index + 6)),
          ]),
        ],
        formulas: [{ coordinate: { row: 2, col: 3 }, source: '=A2*2' }],
      },
      {
        name: 'other',
        rows: [row('x', 'y', 'z'), row(1, 2, 3), row(4, 5, 6)],
      },
    ],
  });
  await writeFile(path.join(dir, 'grid', 'style.css'), 'A1:D1 { bold }\n', 'utf8');

  const files = {
    data: path.join(dir, 'grid', 'data.tsv'),
    style: path.join(dir, 'grid', 'style.css'),
    formula: path.join(dir, 'grid', 'formula.tsv'),
  };
  return {
    dir,
    files,
    async bytes() {
      return {
        data: await readFile(files.data),
        style: await readFile(files.style),
        formula: await readFile(files.formula).catch(() => null),
      };
    },
    async formulaText() {
      return readFile(files.formula, 'utf8').catch(() => null);
    },
    async dataText() {
      return readFile(files.data, 'utf8');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 工作区目录树 e2e 的夹具：一棵有多层目录、多个 workbook、还要被跳过项的项目树。
 *
 * ```
 * project/
 *   alpha/            workbook（sheet: alpha-data）
 *   plain/            普通目录（空）
 *   nested/
 *     beta/           workbook（sheet: beta-data）
 *     deep/
 *       gamma/        workbook（sheet: gamma-data）—— 展开两层才看得到
 *   notes.txt         普通文件（不应出现在树里）
 *   .git/fake-book/   workbook，但整个 .git 要跳过
 *   node_modules/…    同上
 *   .trash/…          同上
 *   .hidden/…         同上
 * ```
 */
export async function createWorkspaceFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-workspace-e2e-'));
  const workspace = path.join(root, 'project');
  const storage = createFileSystemStorage();

  const writeBook = (dir, sheet, value) =>
    writeWorkbook(storage, path.join(workspace, dir), {
      sheets: [{ name: sheet, rows: [row('kind', 'value'), row('fixture', value)] }],
    });

  await mkdir(workspace, { recursive: true });
  await writeBook('alpha', 'alpha-data', 'alpha');
  await mkdir(path.join(workspace, 'plain'), { recursive: true });
  await mkdir(path.join(workspace, 'nested', 'deep'), { recursive: true });
  await writeBook('nested/beta', 'beta-data', 'beta');
  await writeBook('nested/deep/gamma', 'gamma-data', 'gamma');
  await writeFile(path.join(workspace, 'notes.txt'), 'not a workbook\n', 'utf8');

  for (const skipped of ['.git', 'node_modules', '.trash', '.hidden']) {
    await writeBook(path.join(skipped, 'fake-book'), 'fake-data', skipped);
  }

  return {
    root,
    workspace,
    async createBook(name, sheet, value) {
      await writeBook(name, sheet, value);
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 工作区根目录**自己就是 workbook** 的夹具：临时目录下的 `showcase/` 带 `index.sd`，
 * 里面只有 sheet 子目录（`items/data.tsv`），没有嵌套 workbook。
 *
 * 用来验证树只显示根 workbook 叶子（不列 sheet 子目录）、快速打开 / 内容搜索都能命中它。
 */
export async function createRootWorkbookWorkspaceFixture(name = 'showcase') {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-root-workbook-e2e-'));
  const workspace = path.join(root, name);

  await writeWorkbook(createFileSystemStorage(), workspace, {
    sheets: [
      {
        name: 'items',
        rows: [row('id', 'label'), row(1, 'needle in root'), row(2, 'plain')],
      },
    ],
  });

  return {
    root,
    workspace,
    name,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 跨 workbook 内容搜索 e2e 的夹具：两个 workbook 都含 "needle"。
 *
 * - `alpha!B2` = `Needle in alpha`（大写 N）
 * - `nested/beta!B2` = `needle in beta`、`B3` = `second needle`（小写）
 *
 * 不区分大小写命中 3 格；区分大小写只剩 beta 的 2 格。排序按 workbook 相对路径，
 * 所以命中顺序是 alpha B2 → beta B2 → beta B3，点击用例直接按这个顺序断言。
 */
export async function createWorkspaceSearchFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-workspace-search-e2e-'));
  const workspace = path.join(root, 'project');
  const storage = createFileSystemStorage();

  await writeWorkbook(storage, path.join(workspace, 'alpha'), {
    sheets: [
      {
        name: 'alpha-data',
        rows: [row('id', 'label'), row(1, 'Needle in alpha'), row(2, 'plain')],
      },
    ],
  });
  await writeWorkbook(storage, path.join(workspace, 'nested', 'beta'), {
    sheets: [
      {
        name: 'beta-data',
        rows: [row('id', 'label'), row(1, 'needle in beta'), row(2, 'second needle')],
      },
    ],
  });

  return {
    root,
    workspace,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 搜索截断 e2e 的夹具：一张 521 行（含表头）的表，520 格都含 `bulk`。
 * 结果上限 500，第 501 条一出现就截断。
 */
export async function createWorkspaceSearchBulkFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-workspace-search-bulk-e2e-'));
  const workspace = path.join(root, 'project');
  const rows = [row('id', 'label')];
  for (let index = 1; index <= 520; index += 1) {
    rows.push(row(index, `bulk ${index}`));
  }

  await writeWorkbook(createFileSystemStorage(), path.join(workspace, 'bulk'), {
    sheets: [{ name: 'bulk-data', rows }],
  });

  return {
    root,
    workspace,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * `Ctrl+G` 定位 e2e 的夹具：一张够长的 `items` 表（80 行），用来证明跳转会把目标格滚进视口。
 */
export async function createGoToFixtureWorkbook(name = 'go-to-book') {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-go-to-e2e-'));
  const dir = path.join(root, name);
  const rows = [row('id', 'name', 'hp', 'note')];
  for (let index = 1; index <= 80; index += 1) {
    rows.push(row(index, `name-${index}`, index * 10, `note-${index}`));
  }
  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [{ name: 'items', rows }],
  });
  return {
    dir,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}
