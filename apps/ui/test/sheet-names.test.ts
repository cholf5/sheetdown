import { describe, expect, it } from 'vitest';
import { nextSheetDir } from '../src/sheet-names.js';

describe('nextSheetDir：新表默认名', () => {
  it('从 Sheet1 开始，跳过已经占用的序号', () => {
    expect(nextSheetDir([])).toBe('Sheet1');
    expect(nextSheetDir(['Sheet1'])).toBe('Sheet2');
    expect(nextSheetDir(['Sheet1', 'Sheet3'])).toBe('Sheet2');
    expect(nextSheetDir(['Sheet1', 'Sheet2', 'Sheet3'])).toBe('Sheet4');
  });

  it('比较不分大小写：只差大小写的目录在 Windows / macOS 上会撞成同一个', () => {
    expect(nextSheetDir(['sheet1'])).toBe('Sheet2');
    expect(nextSheetDir(['SHEET2'])).toBe('Sheet1');
  });

  it('非默认名不占序号位（但会被保留在清单里）', () => {
    expect(nextSheetDir(['items', '备注'])).toBe('Sheet1');
    expect(nextSheetDir(['items', 'Sheet2', '备注'])).toBe('Sheet1');
  });

  it('清单里的旧名（删了 / 改名后还没保存）同样要避开', () => {
    expect(nextSheetDir(['Sheet1', 'Sheet2'])).toBe('Sheet3');
  });
});
