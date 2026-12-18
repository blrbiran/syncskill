const UNSAFE_IN_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}/\\]/u;

/**
 * #626: the one rule for a skill name, applied where a name enters SyncSkill (source and managed-store discovery,
 * include lists, config links, remote listings, CLI arguments). A name that fails it is reported once and excluded; it
 * never becomes a path segment. Empty, `.`/`..` and other leading-dot names, path separators, and control or format
 * characters (newline, ESC, NUL, bidi controls) are rejected.
 */
export function isValidSkillName(name: string): boolean {
  return name !== '' && !name.startsWith('.') && !UNSAFE_IN_NAME.test(name);
}
