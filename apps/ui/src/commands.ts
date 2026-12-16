/**
 * 命令注册表（渲染层这一半）。
 *
 * `id / titleKey / shortcut / enabled` 来自 `apps/desktop/src/shared/commands.ts`——主进程建菜单、
 * 渲染层注册快捷键，用的是同一份元数据。这里补上 `run`：同一个 id 在一个进程里只注册一份实现，
 * 所以不存在"菜单跑一套、快捷键跑另一套"。
 */
import {
  COMMAND_ID,
  COMMANDS,
  type CommandContext,
  type CommandId,
  type CommandMeta,
  commandById,
} from '../../desktop/src/shared/commands';

export type CommandHandler = (arg?: string) => void | Promise<void>;

/** 快捷键匹配用得到的键事件形状（`KeyboardEvent` 天然满足）。 */
export interface KeyEventLike {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

const IS_MAC = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac');

/** 平台事实只留一处：缩放的键盘处理器（`grid-zoom.ts`）也要判断主修饰键。 */
export { IS_MAC };

function modifiersOf(accelerator: string): { mods: readonly string[]; key: string } {
  const parts = accelerator.split('+').map((part) => part.trim().toLowerCase());
  const key = parts.pop() ?? '';
  return { mods: parts, key };
}

/**
 * 只支持我们用到的加速器写法：`CmdOrCtrl+X` / `CmdOrCtrl+PageDown`。
 * 不引第三方解析器——这里只需要"四个命令能不能被按到"。
 */
export function matchesAccelerator(accelerator: string, event: KeyEventLike): boolean {
  const { mods, key } = modifiersOf(accelerator);
  let wantsCtrl = false;
  let wantsMeta = false;
  let wantsAlt = false;
  let wantsShift = false;

  for (const mod of mods) {
    if (mod === 'cmdorctrl' || mod === 'commandorcontrol') {
      if (IS_MAC) wantsMeta = true;
      else wantsCtrl = true;
    } else if (mod === 'cmd' || mod === 'command' || mod === 'meta') {
      wantsMeta = true;
    } else if (mod === 'ctrl' || mod === 'control') {
      wantsCtrl = true;
    } else if (mod === 'alt' || mod === 'option') {
      wantsAlt = true;
    } else if (mod === 'shift') {
      wantsShift = true;
    } else {
      return false;
    }
  }

  if (event.ctrlKey !== wantsCtrl) return false;
  if (event.metaKey !== wantsMeta) return false;
  if (event.altKey !== wantsAlt) return false;
  if (event.shiftKey !== wantsShift) return false;
  return event.key.toLowerCase() === key.toLowerCase();
}

export class CommandRegistry {
  readonly #context: () => CommandContext;
  readonly #handlers = new Map<CommandId, CommandHandler>();

  constructor(context: () => CommandContext) {
    this.#context = context;
  }

  get commands(): readonly CommandMeta[] {
    return COMMANDS;
  }

  register(id: CommandId, handler: CommandHandler): void {
    this.#handlers.set(id, handler);
  }

  isEnabled(id: CommandId): boolean {
    return commandById(id).isEnabled(this.#context());
  }

  async run(id: CommandId, arg?: string): Promise<void> {
    if (!this.isEnabled(id)) return;
    const handler = this.#handlers.get(id);
    if (handler === undefined) return;
    await handler(arg);
  }

  /**
   * 命中返回命令 id；没命中返回 `null`（让事件继续走）。
   *
   * 清除内容的 `Delete` 与剪切 / 复制 / 粘贴的 `Ctrl+X / C / V` **归引擎所有**：
   * 引擎自己的选区控制器与单元格编辑器要先看到它们。这里的元数据只给右键菜单显示提示；
   * 如果应用层在捕获阶段抢先吞掉，网格里的删除、编辑器里的剪贴板操作就都收不到了。
   */
  matchShortcut(event: KeyEventLike): CommandId | null {
    for (const command of COMMANDS) {
      if (command.shortcut === null) continue;
      if (ENGINE_OWNED_SHORTCUTS.has(command.id)) continue;
      if (!command.isEnabled(this.#context())) continue;
      if (matchesAccelerator(command.shortcut, event)) return command.id;
    }
    return null;
  }
}

/** 这些键位由引擎自己处理（见 `matchShortcut` 的注释）；应用层只登记元数据、不抢键。 */
export const ENGINE_OWNED_SHORTCUTS: ReadonlySet<CommandId> = new Set([
  COMMAND_ID.cut,
  COMMAND_ID.copy,
  COMMAND_ID.paste,
  COMMAND_ID.clear,
]);

export { COMMAND_ID };
