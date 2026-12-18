const TERMINAL_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]/u;
const TERMINAL_CONTROLS = new RegExp(TERMINAL_CONTROL.source, 'gu');

export function hasTerminalControl(value: string): boolean {
  return TERMINAL_CONTROL.test(value);
}

/**
 * Human text only: each Cc/Zl/Zp/Cf UTF-16 code unit becomes a visible `\uXXXX`. With `keepLayout`, newline and tab
 * pass through so a multi-line message keeps its shape; every other control (ESC, CR, backspace, bidi) is still escaped.
 */
export function escapeTerminalText(value: string, { keepLayout = false }: { keepLayout?: boolean } = {}): string {
  return value.replace(TERMINAL_CONTROLS, (char) => keepLayout && (char === '\n' || char === '\t')
    ? char
    : char.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
}
