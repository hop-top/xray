/**
 * `diagram --format text|json`: Mermaid is the artifact. Text (the default)
 * prints it unchanged; json returns one document carrying it (or, with -o,
 * the file written).
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Command } from 'commander';

let tmp: string;
let proj: string;
const saved = { ...process.env };

async function run(args: string[]): Promise<{ stdout: string; error?: unknown }> {
  const { registerDiagramCommand } = require('../../src/commands/diagram');
  const program = new Command();
  program.exitOverride();
  registerDiagramCommand(program);
  const chunks: string[] = [];
  // Diagnostics go to stderr via console; jest routes console through stdout.
  const quiet = (['log', 'info', 'warn', 'error'] as const).map(m => jest.spyOn(console, m).mockImplementation(() => undefined));
  const spy = jest.spyOn(process.stdout, 'write').mockImplementation(((s: string | Uint8Array) => {
    chunks.push(String(s));
    return true;
  }) as typeof process.stdout.write);
  try {
    await program.parseAsync(['node', 'xray', 'diagram', ...args]);
    return { stdout: chunks.join('') };
  } catch (error) {
    return { stdout: chunks.join(''), error };
  } finally {
    spy.mockRestore();
    quiet.forEach(q => q.mockRestore());
  }
}

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xray-diagram-fmt-')));
  proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, 'a.ts'), 'export function a() { return b(); }\nexport function b() { return 1; }\n');
  execFileSync('git', ['init', '-q'], { cwd: proj, stdio: 'pipe' });
  Object.assign(process.env, {
    XDG_CACHE_HOME: path.join(tmp, 'cache'),
    XDG_DATA_HOME: path.join(tmp, 'data'),
    XDG_STATE_HOME: path.join(tmp, 'state'),
    XDG_CONFIG_HOME: path.join(tmp, 'config'),
    XRAY_NO_TELEMETRY: '1',
  });
});

afterAll(() => {
  process.env = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('diagram --format', () => {
  it('declares --format', () => {
    const { registerDiagramCommand } = require('../../src/commands/diagram');
    const cmd = registerDiagramCommand(new Command());
    expect(cmd.options.some((o: { long?: string }) => o.long === '--format')).toBe(true);
  });

  it('default prints plain Mermaid on stdout', async () => {
    const r = await run([proj]);
    expect(r.error).toBeUndefined();
    expect(r.stdout).toMatch(/^\s*(%%[^\n]*\n)*flowchart /);
    expect(() => JSON.parse(r.stdout)).toThrow();
  });

  it('--format text is the same bytes as the default', async () => {
    const plain = await run([proj]);
    const text = await run([proj, '--format', 'text']);
    expect(text.stdout).toBe(plain.stdout);
  });

  it('--format json prints one document carrying the Mermaid text', async () => {
    const plain = await run([proj]);
    const r = await run([proj, '--format', 'json']);
    expect(r.error).toBeUndefined();
    const doc = JSON.parse(r.stdout);
    expect(doc).toEqual({ format: 'mermaid', view: 'architecture', diagram: plain.stdout });
  });

  it('--format json with -o writes the file and names it; stdout carries no diagram', async () => {
    const plain = await run([proj]);
    const file = path.join(tmp, 'out', 'd.mmd');
    const r = await run([proj, '--format', 'json', '-o', file]);
    expect(r.error).toBeUndefined();
    expect(fs.readFileSync(file, 'utf-8')).toBe(plain.stdout);
    expect(JSON.parse(r.stdout)).toEqual({ format: 'mermaid', view: 'architecture', path: file });
  });

  it('an unknown --format is a usage error', async () => {
    const r = await run([proj, '--format', 'yaml']);
    expect(String((r.error as Error)?.message)).toMatch(/invalid --format/);
  });
});
