import { createRoot } from 'react-dom/client';
import { setLocale, t } from '../../desktop/src/shared/i18n';
import { App } from './App';
import './styles.css';

const container = document.getElementById('root');
if (container === null) throw new Error(t('common.missingRoot'));

// 渲染之前先把主进程解析好的启动语言装上：首屏文案与原生菜单是同一种语言。
setLocale(window.sheetdown.locale);
createRoot(container).render(<App />);
