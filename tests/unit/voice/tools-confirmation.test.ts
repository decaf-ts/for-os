import { PassThrough } from "node:stream";
import {
  createTerminalConfirmation,
  DEFAULT_CONFIRMATION_TIMEOUT_MS,
} from "../../../src/voice/tools-confirmation";

type TtyStream = PassThrough & { isTTY: boolean };

type StreamPair = {
  input: TtyStream;
  output: TtyStream;
  text: () => string;
};

function ttyPair(inputIsTty = true, outputIsTty = true): StreamPair {
  const input = new PassThrough() as TtyStream;
  const output = new PassThrough() as TtyStream;
  input.isTTY = inputIsTty;
  output.isTTY = outputIsTty;
  let text = "";
  output.on("data", (chunk) => {
    text += String(chunk);
  });
  return { input, output, text: () => text };
}

const request = {
  tool: {
    name: "open_program",
    description: "Open an installed application by name.",
  },
};

describe("terminal voice tool confirmation", () => {
  it("uses the documented 15 second default timeout", () => {
    expect(DEFAULT_CONFIRMATION_TIMEOUT_MS).toBe(15_000);
  });

  it("denies without prompting when stdin is not a TTY", async () => {
    const streams = ttyPair(false, true);
    const report = jest.fn();
    const confirm = createTerminalConfirmation({
      input: streams.input,
      output: streams.output,
      report,
    });

    await expect(confirm(request)).resolves.toBe(false);

    expect(report).toHaveBeenCalledWith(expect.stringContaining("no interactive terminal"));
    expect(report).toHaveBeenCalledWith(expect.stringContaining('"open_program"'));
    expect(streams.text()).toBe("");
  });

  it("denies without prompting when stdout is not a TTY", async () => {
    const streams = ttyPair(true, false);
    const report = jest.fn();
    const confirm = createTerminalConfirmation({
      input: streams.input,
      output: streams.output,
      report,
    });

    await expect(confirm(request)).resolves.toBe(false);

    expect(report).toHaveBeenCalledWith(expect.stringContaining("no interactive terminal"));
    expect(streams.text()).toBe("");
  });

  it("denies after the confirmation timeout", async () => {
    const streams = ttyPair();
    const report = jest.fn();
    const confirm = createTerminalConfirmation({
      timeoutMs: 25,
      input: streams.input,
      output: streams.output,
      report,
    });

    const started = Date.now();
    await expect(confirm(request)).resolves.toBe(false);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(15);
    expect(elapsed).toBeLessThan(2_000);
    expect(streams.text()).toContain('Run consequential voice tool "open_program"');
    expect(streams.text()).toContain("No answer within 1s");
    expect(streams.text()).toContain('denying "open_program"');
    expect(report).not.toHaveBeenCalled();
  });

  it("denies when the 15 second default timeout elapses", async () => {
    jest.useFakeTimers();
    try {
      const streams = ttyPair();
      const confirm = createTerminalConfirmation({
        input: streams.input,
        output: streams.output,
        report: jest.fn(),
      });

      const pending = confirm(request);
      jest.advanceTimersByTime(14_999);
      expect(streams.text()).not.toContain("No answer within");
      jest.advanceTimersByTime(1);

      await expect(pending).resolves.toBe(false);
      expect(streams.text()).toContain('No answer within 15s; denying "open_program"');
    } finally {
      jest.useRealTimers();
    }
  });

  it("denies when the input stream reaches EOF", async () => {
    const streams = ttyPair();
    const confirm = createTerminalConfirmation({
      timeoutMs: 5_000,
      input: streams.input,
      output: streams.output,
      report: jest.fn(),
    });

    const started = Date.now();
    const pending = confirm(request);
    setImmediate(() => streams.input.end());
    await expect(pending).resolves.toBe(false);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1_000);
    expect(streams.text()).toContain('Run consequential voice tool "open_program"');
  });

  it("accepts an explicit yes answer", async () => {
    const streams = ttyPair();
    const confirm = createTerminalConfirmation({
      timeoutMs: 5_000,
      input: streams.input,
      output: streams.output,
      report: jest.fn(),
    });

    const pending = confirm(request);
    setImmediate(() => streams.input.write("y\n"));

    await expect(pending).resolves.toBe(true);
  });

  it("denies an empty answer (the [y/N] default)", async () => {
    const streams = ttyPair();
    const confirm = createTerminalConfirmation({
      timeoutMs: 5_000,
      input: streams.input,
      output: streams.output,
      report: jest.fn(),
    });

    const pending = confirm(request);
    setImmediate(() => streams.input.write("\n"));

    await expect(pending).resolves.toBe(false);
  });

  it("denies a no answer", async () => {
    const streams = ttyPair();
    const confirm = createTerminalConfirmation({
      timeoutMs: 5_000,
      input: streams.input,
      output: streams.output,
      report: jest.fn(),
    });

    const pending = confirm(request);
    setImmediate(() => streams.input.write("n\n"));

    await expect(pending).resolves.toBe(false);
  });
});
