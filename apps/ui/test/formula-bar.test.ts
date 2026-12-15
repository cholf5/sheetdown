import { describe, expect, it } from 'vitest';
import {
  beginEdit,
  cancelEdit,
  changeDraft,
  commitEdit,
  FORMULA_BAR_DISPLAY,
  type FormulaBarCell,
  formulaBarCell,
  formulaBarInputText,
  formulaBarText,
  insertReference,
  isUnchangedCommit,
} from '../src/formula-bar';

const B2: FormulaBarCell = { sheet: 'calc', row: 1, col: 1 };

/** 一次「点进公式栏开始编辑」：目标 B2，显示 `100`。 */
function editingB2(draft = '100') {
  return beginEdit(FORMULA_BAR_DISPLAY, B2, draft);
}

describe('formulaBarCell', () => {
  it('矩形选区取左上格，并带上 sheet 身份', () => {
    expect(formulaBarCell('calc', { kind: 'cells', row: 1, col: 1 })).toEqual(B2);
  });

  it('多格矩形仍是 cells：取左上格（与这一轮之前的显示口径一致）', () => {
    expect(formulaBarCell('calc', { kind: 'cells', row: 2, col: 3 })).toEqual({
      sheet: 'calc',
      row: 2,
      col: 3,
    });
  });

  it('整行 / 整列 / 整表 / 没有选区 / 没有表 → 没有目标', () => {
    expect(formulaBarCell('calc', { kind: 'rows', row: 1, col: 0 })).toBeNull();
    expect(formulaBarCell('calc', { kind: 'columns', row: 0, col: 1 })).toBeNull();
    expect(formulaBarCell('calc', { kind: 'all', row: 0, col: 0 })).toBeNull();
    expect(formulaBarCell('calc', null)).toBeNull();
    expect(formulaBarCell(null, { kind: 'cells', row: 0, col: 0 })).toBeNull();
  });
});

describe('显示文本', () => {
  it('有公式源就显示源，否则显示值', () => {
    expect(formulaBarText('=A2*2', '200')).toBe('=A2*2');
    expect(formulaBarText(null, '100')).toBe('100');
    expect(formulaBarText(null, '')).toBe('');
  });

  it('编辑中永远显示草稿：轮询 / 快照把显示值改了也不覆盖正在敲的字', () => {
    const editing = editingB2('hello');
    expect(formulaBarInputText(editing, '100')).toBe('hello');
    // 同一格的新快照（例如重算把值改了）到达：草稿仍在。
    expect(formulaBarInputText(editing, '999')).toBe('hello');
    expect(formulaBarInputText(FORMULA_BAR_DISPLAY, '999')).toBe('999');
  });
});

describe('编辑状态机', () => {
  it('没有目标格（整行 / 整表）不能进入编辑', () => {
    expect(beginEdit(FORMULA_BAR_DISPLAY, null, 'x')).toBe(FORMULA_BAR_DISPLAY);
    expect(changeDraft(FORMULA_BAR_DISPLAY, 'x')).toBe(FORMULA_BAR_DISPLAY);
    expect(commitEdit(FORMULA_BAR_DISPLAY)).toBeNull();
  });

  it('点进栏 → 以当前显示文本为草稿；改草稿不动目标', () => {
    const editing = editingB2('100');
    expect(editing.target).toEqual(B2);
    const typed = changeDraft(editing, 'hello');
    expect(typed).toEqual({ target: B2, draft: 'hello' });
    expect(editing.draft).toBe('100');
  });

  it('Esc 取消：回到显示，没有任何提交', () => {
    expect(cancelEdit()).toBe(FORMULA_BAR_DISPLAY);
  });

  it('提交只把原文交出去：不判值 / 公式、不剥前导引号、不构造 ops', () => {
    const commit = commitEdit(editingB2("'=A2*2"));
    expect(commit).toEqual({ sheet: 'calc', row: 1, col: 1, text: "'=A2*2" });
    expect(Object.keys(commit ?? {}).sort()).toEqual(['col', 'row', 'sheet', 'text']);
    // 公式与文本原样交出去——判定在引擎的格内提交路径上（set-range-values → 闸门）。
    expect(commitEdit(editingB2('=A2*2'))?.text).toBe('=A2*2');
    expect(commitEdit(editingB2("'123"))?.text).toBe("'123");
    expect(commitEdit(editingB2('123'))?.text).toBe('123');
  });

  it('空回车（草稿 == 显示文本）识别出来：不能交给引擎重新解析', () => {
    // 文本 `'abc` 被引擎的输入解析剥成 `abc`、文本 `=A2*2` 会被当成公式算成 200。
    expect(isUnchangedCommit(editingB2("'abc"), "'abc")).toBe(true);
    expect(isUnchangedCommit(editingB2('=A2*2'), '=A2*2')).toBe(true);
    expect(isUnchangedCommit(editingB2('hello'), 'keep')).toBe(false);
    expect(isUnchangedCommit(FORMULA_BAR_DISPLAY, '')).toBe(false);
  });
});

describe('插入引用（点选）', () => {
  it('在光标处插入，光标停在引用后面', () => {
    expect(insertReference('=SUM()', 5, 5, 'A2:B3')).toEqual({ text: '=SUM(A2:B3)', caret: 10 });
    expect(insertReference('=', 1, 1, 'A2')).toEqual({ text: '=A2', caret: 3 });
    expect(insertReference('+A2', 0, 0, 'B1')).toEqual({ text: 'B1+A2', caret: 2 });
  });

  it('选中一段文本时替换它（与输入框的普通插入一致）', () => {
    expect(insertReference('=A2*2', 1, 3, 'B2')).toEqual({ text: '=B2*2', caret: 3 });
  });

  it('只拼接引用串：草稿的其它部分一个字不改（提交时仍由引擎解释）', () => {
    const draft = "=SUM('My Sheet'!A1, ";
    const result = insertReference(draft, draft.length, draft.length, 'Sheet2!B2:C3');
    expect(result.text).toBe("=SUM('My Sheet'!A1, Sheet2!B2:C3");
    // 不是 AST 重写：其它引用、空白、标点原样保留。
    expect(result.text.startsWith("=SUM('My Sheet'!A1, ")).toBe(true);
  });

  it('越界的 caret 夹到草稿范围内（输入框失焦后可能读到旧位置）', () => {
    expect(insertReference('=A', 99, 99, 'B2')).toEqual({ text: '=AB2', caret: 4 });
    // 起止都越界 = 整段替换（输入框里的选区本来就是这个范围）。
    expect(insertReference('=A', -3, 99, 'B2')).toEqual({ text: 'B2', caret: 2 });
    expect(insertReference('', 0, 0, 'A2')).toEqual({ text: 'A2', caret: 2 });
  });
});
