/**
 * Interactive confirmation gate for consequential voice tools: before a
 * routed utterance executes a tool whose manifest sets
 * `"confirmation": "required"`, the operator must answer a `[y/N]` prompt on
 * the voice process's terminal. Anything other than an explicit `y`/`yes`
 * — including a timeout, a closed stream or a non-interactive terminal —
 * denies execution, so the service falls back to pasting the verbatim
 * transcript.
 * @module for-os.voice.tools-confirmation
 */
import { createInterface } from "node:readline";
import type { LoadedTool } from "./tools-runtime";

/** Default time to wait for an operator answer before denying execution (15 seconds). */
export const DEFAULT_CONFIRMATION_TIMEOUT_MS = 15_000;

/**
 * Minimal tool description shown to the operator in the confirmation prompt;
 * only the fields needed to identify the tool are required.
 */
export type ConfirmationRequest = {
  tool: Pick<LoadedTool, "name" | "description">;
};

/**
 * Asynchronous confirmation seam: resolves `true` only when the operator
 * explicitly allows the request, `false` for a denial, a timeout or an
 * uncatchable prompt failure.
 * Signature: `function(request): Promise<boolean>`.
 */
export type ToolConfirmation = (request: ConfirmationRequest) => Promise<boolean>;

/**
 * Seams for {@link createTerminalConfirmation}: every stream, timer and
 * reporting function can be replaced, so unit tests never touch the real
 * terminal.
 */
export type TerminalConfirmationOptions = {
  /** Answer window in milliseconds; defaults to {@link DEFAULT_CONFIRMATION_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Interactive input stream; defaults to `process.stdin`. */
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  /** Interactive output stream; defaults to `process.stdout`. */
  output?: NodeJS.WritableStream & { isTTY?: boolean };
  /** Sink for denial notices; defaults to `console.warn`. */
  report?: (message: string) => void;
};

/**
 * Builds a {@link ToolConfirmation} that asks the operator on the terminal
 * whether to run a consequential tool. The prompt names the tool, shows the
 * remaining time and asks for `y`/`yes`; a non-interactive terminal or a
 * timeout denies the request, and the `close` event of a vanished reader is
 * treated as a denial. Only one answer settles the request.
 * @param {TerminalConfirmationOptions} [options] stream, timeout and reporting seams
 * @return {ToolConfirmation} a confirmation function bound to the supplied streams
 */
export function createTerminalConfirmation(
  options: TerminalConfirmationOptions = {}
): ToolConfirmation {
  return async (request) => {
    const input = options.input ?? process.stdin;
    const output = options.output ?? process.stdout;
    const report = options.report ?? ((message: string) => console.warn(message));
    const timeoutMs = options.timeoutMs ?? DEFAULT_CONFIRMATION_TIMEOUT_MS;

    if (!input.isTTY || !output.isTTY) {
      report(
        `Voice tool "${request.tool.name}" requires confirmation, but the voice process has no interactive terminal; denying execution.`
      );
      return false;
    }

    const seconds = Math.max(1, Math.round(timeoutMs / 1000));
    const prompt = `Run consequential voice tool "${request.tool.name}" (${request.tool.description})? [y/N] (${seconds}s) `;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined = undefined;
      const reader = createInterface({ input, output, terminal: true });

      const finish = (allowed: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reader.close();
        resolve(allowed);
      };

      timer = setTimeout(() => {
        output.write(`\nNo answer within ${seconds}s; denying "${request.tool.name}".\n`);
        finish(false);
      }, timeoutMs);

      reader.on("close", () => finish(false));
      reader.question(prompt, (answer) => finish(/^y(es)?$/i.test(answer.trim())));
    });
  };
}
