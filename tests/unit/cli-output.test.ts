// tests/unit/cli-output.test.ts
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Output, canPrompt, createOutput, printText, setGlobalOutput } from '../../src/cli/output.js';
import { ExitCode } from '../../src/cli/exit-codes.js';

describe('cli/output', () => {
  let consoleLogSpy: MockInstance<typeof console.log>;
  let consoleErrorSpy: MockInstance<typeof console.error>;

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  describe('JSON mode', () => {
    it('emits progress as JSONL', () => {
      const output = createOutput({ json: true, noColor: false });
      output.progress('refresh', 'Refreshing manifests');

      expect(consoleLogSpy).toHaveBeenCalledWith(
        JSON.stringify({ type: 'progress', phase: 'refresh', message: 'Refreshing manifests' })
      );
    });

    it('emits error as JSONL to stdout', () => {
      const output = createOutput({ json: true, noColor: false });
      output.error('E_NETWORK', 'Connection failed');

      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringContaining('"type":"error"')
      );
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('emits change events with all fields', () => {
      const output = createOutput({ json: true, noColor: false });
      output.change('push', 'skill', 'my-skill', { before: 'abc', after: 'def' });

      const call = consoleLogSpy.mock.calls[0][0];
      const event = JSON.parse(call);
      expect(event).toEqual({
        type: 'change',
        op: 'push',
        entity: 'skill',
        name: 'my-skill',
        before: 'abc',
        after: 'def',
      });
    });

    it('emits result event', () => {
      const output = createOutput({ json: true, noColor: false });
      output.setCommand('push');
      output.result(true, { pushed: 3, skipped: 0 });

      const call = consoleLogSpy.mock.calls[0][0];
      const event = JSON.parse(call);
      expect(event).toEqual({
        type: 'result',
        command: 'push',
        ok: true,
        data_schema_version: 1,
        summary: { pushed: 3, skipped: 0 },
      });
    });
  });

  describe('human text', () => {
    afterEach(() => {
      setGlobalOutput(createOutput({ json: false, noColor: false }));
    });

    it('is printed as given in text mode and kept off stdout in JSON mode', () => {
      printText('a\u001b[1mb');
      expect(consoleLogSpy.mock.calls).toEqual([['a\u001b[1mb']]);
      consoleLogSpy.mockClear();
      setGlobalOutput(createOutput({ json: true, noColor: false }));
      printText('table row');
      printText('diagnostic', 'error');
      expect(consoleLogSpy).not.toHaveBeenCalled();
      expect(consoleErrorSpy.mock.calls).toEqual([['diagnostic']]);
    });

    it('an error with its own text prints only that in text mode and stays out of the event', () => {
      createOutput({ json: false, noColor: false }).error('E_X', 'message', { hint: 'hint', text: 'Failed: message' });
      expect(consoleErrorSpy.mock.calls).toEqual([['Failed: message']]);
      createOutput({ json: true, noColor: false }).error('E_X', 'message', { hint: 'hint', text: 'Failed: message' });
      expect(JSON.parse(consoleLogSpy.mock.calls[0]![0] as string)).toEqual({ type: 'error', code: 'E_X', message: 'message', hint: 'hint' });
    });

    it('finish emits exactly one result even when the command set no summary', () => {
      const output = createOutput({ json: true, noColor: false });
      output.setCommand('x');
      output.finish(0);
      output.finish(0);
      expect(consoleLogSpy.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
        { type: 'result', command: 'x', ok: true, data_schema_version: 1, summary: {} }
      ]);
    });

    it('no prompt is allowed under --json, even on a terminal', () => {
      const tty = [process.stdin, process.stdout].map((stream) => ({ stream, value: Object.getOwnPropertyDescriptor(stream, 'isTTY') }));
      for (const { stream } of tty) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
      try {
        expect(canPrompt()).toBe(true);
        setGlobalOutput(createOutput({ json: true, noColor: false }));
        expect(canPrompt()).toBe(false);
      } finally {
        for (const { stream, value } of tty) {
          if (value) Object.defineProperty(stream, 'isTTY', value);
          else delete (stream as { isTTY?: boolean }).isTTY;
        }
      }
    });

    it('nothing in src/ writes to the console except Output', () => {
      const src = fileURLToPath(new URL('../../src/', import.meta.url));
      const writers = readdirSync(src, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.ts') && file !== join('cli', 'output.ts'))
        .flatMap((file) => readFileSync(join(src, file), 'utf8').split('\n')
          .filter((line) => /\bconsole\s*[.[]|process\.std(out|err)\.write/.test(line))
          .map((line) => `${file}: ${line.trim()}`));
      // The one left is inside the script transport.ts sends to the remote's node.
      expect(writers).toEqual([`${join('core', 'transport.ts')}: console.error(error.message);`]);
    });
  });

  describe('prompt events', () => {
    it('emits prompt as JSONL in JSON mode', () => {
      const output = createOutput({ json: true, noColor: false });
      output.prompt('P_SKILL_SELECT', 'Select skills to install', ['skill-a', 'skill-b'], 'skill-a');

      const call = consoleLogSpy.mock.calls[0][0];
      const event = JSON.parse(call);
      expect(event).toEqual({
        type: 'prompt',
        code: 'P_SKILL_SELECT',
        question: 'Select skills to install',
        options: ['skill-a', 'skill-b'],
        default: 'skill-a',
      });
    });

    it('emits prompt to stdout in text mode', () => {
      const output = createOutput({ json: false, noColor: false });
      output.prompt('P_CONFIRM', 'Continue?', ['yes', 'no']);

      expect(consoleLogSpy).toHaveBeenCalledWith('? Continue?');
    });
  });

  describe('Text mode', () => {
    it('emits progress as plain text', () => {
      const output = createOutput({ json: false, noColor: false });
      output.progress('refresh', 'Refreshing manifests');

      expect(consoleLogSpy).toHaveBeenCalledWith('Refreshing manifests');
    });

    it('emits error to stderr', () => {
      const output = createOutput({ json: false, noColor: false });
      output.error('E_NETWORK', 'Connection failed');

      expect(consoleErrorSpy).toHaveBeenCalledWith('✗ Connection failed');
    });

    it('emits warning to stderr with hint', () => {
      const output = createOutput({ json: false, noColor: false });
      output.warning('W_DIRTY', 'Source is dirty', { hint: 'Use --force' });

      expect(consoleErrorSpy).toHaveBeenCalledWith('⚠ Source is dirty');
      expect(consoleErrorSpy).toHaveBeenCalledWith('  Hint: Use --force');
    });

    it('formats change events with symbols', () => {
      const output = createOutput({ json: false, noColor: false });
      output.change('push', 'skill', 'my-skill');

      expect(consoleLogSpy).toHaveBeenCalledWith('↑ my-skill');
    });

    it('formats link changes with target', () => {
      const output = createOutput({ json: false, noColor: false });
      output.change('link', 'skill', 'my-skill', { target: 'claude' });

      expect(consoleLogSpy).toHaveBeenCalledWith('→ my-skill → claude');
    });
  });

  describe('error returns exit code', () => {
    it('returns NEEDS_INPUT for E_NEEDS_INPUT', () => {
      const output = createOutput({ json: true, noColor: false });
      const exitCode = output.error('E_NEEDS_INPUT', 'Interactive input required');
      expect(exitCode).toBe(ExitCode.NEEDS_INPUT);
    });

    it('returns NETWORK_ERROR for E_NETWORK', () => {
      const output = createOutput({ json: true, noColor: false });
      const exitCode = output.error('E_NETWORK', 'SSH failed');
      expect(exitCode).toBe(ExitCode.NETWORK_ERROR);
    });
  });

  describe('getEvents', () => {
    it('returns all emitted events', () => {
      const output = createOutput({ json: true, noColor: false });
      output.progress('init', 'Starting');
      output.info('Ready');
      output.result(true, {});

      const events = output.getEvents();
      expect(events).toHaveLength(3);
      expect(events[0].type).toBe('progress');
      expect(events[1].type).toBe('info');
      expect(events[2].type).toBe('result');
    });
  });
});
