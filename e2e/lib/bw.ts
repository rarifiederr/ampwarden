// Drives the official Bitwarden CLI (`@bitwarden/cli`, installed in e2e/ by
// `npm ci --prefix e2e`) for the end-to-end suite (#10). Each Bw instance has its
// own data directory, so it behaves like a separate device.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const bwPath = (): string =>
  process.env.AMPWARDEN_E2E_BW ??
  fileURLToPath(new URL('../node_modules/.bin/bw', import.meta.url));

export class BwError extends Error {}

export class Bw {
  private session: string | undefined;

  private constructor(readonly dataDir: string) {}

  static async create(): Promise<Bw> {
    if (!existsSync(bwPath())) {
      throw new BwError(`Bitwarden CLI not found at ${bwPath()}. Run \`npm ci --prefix e2e\`.`);
    }
    return new Bw(await mkdtemp(join(tmpdir(), 'ampwarden-bw-')));
  }

  /**
   * Runs `bw` and returns stdout. The password, when given, goes through an
   * environment variable rather than the command line. Failures report the
   * command and exit status, and the CLI's stderr, which carries its error
   * message but no vault data.
   */
  run(args: string[], options: { password?: string; input?: string } = {}): Promise<string> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BITWARDENCLI_APPDATA_DIR: this.dataDir,
      BW_NOINTERACTION: 'true',
    };
    delete env.BW_PASSWORD;
    delete env.BW_SESSION;
    if (options.password !== undefined) env.BW_PASSWORD = options.password;
    if (this.session !== undefined) env.BW_SESSION = this.session;
    return new Promise((resolve, reject) => {
      const child = execFile(
        bwPath(),
        [...args, '--nointeraction'],
        // Below Vitest's 300 s test timeout, so a hung CLI is reported as such.
        { env, timeout: 240_000, maxBuffer: 256 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            const message = stderr.trim().split('\n').slice(-3).join(' | ');
            const status = error.killed ? 'timed out' : (error.code ?? error.signal);
            reject(new BwError(`bw ${args[0]} failed (${status}): ${message}`));
          } else {
            resolve(stdout.trim());
          }
        },
      );
      if (options.input !== undefined) child.stdin?.end(options.input);
    });
  }

  /** Runs a command that prints JSON and parses it. */
  async json<T = unknown>(args: string[]): Promise<T> {
    return JSON.parse(await this.run(args)) as T;
  }

  /** `bw encode`: the CLI takes create/edit payloads as base64 JSON. */
  async encode(value: unknown): Promise<string> {
    return this.run(['encode'], { input: JSON.stringify(value) });
  }

  async configServer(url: string): Promise<void> {
    await this.run(['config', 'server', url]);
  }

  async login(email: string, password: string): Promise<void> {
    this.session = await this.run(['login', email, '--passwordenv', 'BW_PASSWORD', '--raw'], {
      password,
    });
  }

  async unlock(password: string): Promise<void> {
    this.session = await this.run(['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'], {
      password,
    });
  }

  async lock(): Promise<void> {
    await this.run(['lock']);
    this.session = undefined;
  }

  async dispose(): Promise<void> {
    await this.run(['logout']).catch(() => undefined);
    await rm(this.dataDir, { recursive: true, force: true });
  }
}
