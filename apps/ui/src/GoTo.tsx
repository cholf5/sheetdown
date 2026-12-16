/**
 * `Ctrl/Cmd+G` 定位浮层：输入 A1 地址 / 跨表地址 / 只给表名，Enter 跳过去。
 *
 * 解析是纯函数（`shared/go-to.ts`，复用 `@sheetdown/model` 的 A1 解析器），这里只管输入与报错：
 * 非法输入在框内报错、不关闭；合法才把目标交给调用方。跳转本身只改视图（切表 / 选区 / 滚动），
 * 不产生事务、不改 dirty、不进撤销栈。
 */
import { type JSX, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import {
  type GoToError,
  type GoToSheet,
  type GoToTarget,
  resolveGoTo,
} from '../../desktop/src/shared/go-to';
import { t } from '../../desktop/src/shared/i18n';

export interface GoToProps {
  readonly sheets: readonly GoToSheet[];
  /** 合法地址：切表 / 选中并滚到可见（由 App 落成视图状态） */
  readonly onJump: (target: GoToTarget) => void;
  /** 关浮层；调用方负责把焦点还给网格 */
  readonly onClose: () => void;
}

function errorMessage(error: GoToError): string {
  switch (error.code) {
    case 'empty':
      return t('goTo.empty');
    case 'invalid':
      return t('goTo.invalid', { input: error.input });
    case 'outOfRange':
      return t('goTo.outOfRange', { input: error.input });
    case 'sheetMissing':
      return t('goTo.sheetMissing', { sheet: error.sheet });
  }
}

export function GoTo({ sheets, onJump, onClose }: GoToProps): JSX.Element {
  const [value, setValue] = useState('');
  const [error, setError] = useState<GoToError | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = (): void => {
    const result = resolveGoTo(value, sheets);
    if (!result.ok) {
      setError(result.error);
      inputRef.current?.focus();
      return;
    }
    setError(null);
    onJump(result.target);
    onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  };

  return (
    <div className="modal quick-open-modal" data-testid="go-to">
      <div className="quick-open go-to" role="dialog" aria-modal="true" aria-label={t('goTo.aria')}>
        <input
          ref={inputRef}
          className="quick-open-input"
          data-testid="go-to-input"
          aria-label={t('goTo.aria')}
          aria-invalid={error !== null ? 'true' : undefined}
          placeholder={t('goTo.placeholder')}
          value={value}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
          onKeyDown={onKeyDown}
        />
        {error !== null && (
          <p className="quick-open-error" data-testid="go-to-error" role="alert">
            {errorMessage(error)}
          </p>
        )}
        <div className="quick-open-footer">
          <span className="quick-open-hint" data-testid="go-to-hint">
            {t('goTo.hint')}
          </span>
        </div>
      </div>
    </div>
  );
}
