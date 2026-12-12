export class ClaudeSessionLimitError extends Error {}
export class ClaudeSessionIncompleteError extends Error {
  constructor(
    message: string,
    readonly location?: { line: number; kind: string },
  ) {
    super(message);
  }
}
export class ClaudeSessionInvalidError extends Error {
  constructor(
    message: string,
    readonly kind: string,
    readonly line?: number,
  ) {
    super(message);
  }
}
