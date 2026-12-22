import { spawn } from 'dynamo-db-local';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import type { TestProject } from 'vitest/node';

// Starts one in-memory DynamoDB Local for the whole test run (ADR 2: repository tests run
// against DynamoDB Local). The `dynamo-db-local` package bundles the DynamoDB Local jar, so
// this needs Java 17 or newer on the PATH and no network or Docker. Set DYNAMODB_ENDPOINT to
// use a DynamoDB Local you started yourself instead. Not real DynamoDB: some tests read a GSI
// right after writing, which only DynamoDB Local makes consistent.

declare module 'vitest' {
  export interface ProvidedContext {
    dynamodbEndpoint: string;
  }
}

const STARTUP_TIMEOUT_MS = 60_000;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('could not pick a port for DynamoDB Local'));
      });
    });
  });
}

/** Resolves once DynamoDB Local answers ListTables. */
async function waitUntilReady(endpoint: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let exited: string | undefined;
  // Keep the end of stderr, so a failed start (old Java, port taken) says why.
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-2000);
  });
  child.once('exit', (code, signal) => {
    exited = `exited with ${signal ?? code}${stderr ? `:\n${stderr.trim()}` : ''}`;
  });
  child.once('error', (error) => {
    exited =
      (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'needs Java 17 or newer on the PATH (or set DYNAMODB_ENDPOINT)'
        : error.message;
  });
  while (Date.now() < deadline) {
    if (exited) throw new Error(`DynamoDB Local ${exited}`);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-amz-json-1.0',
          'x-amz-target': 'DynamoDB_20120810.ListTables',
          // DynamoDB Local wants a signature-shaped header but does not check it.
          authorization:
            'AWS4-HMAC-SHA256 Credential=local/20260101/us-west-2/dynamodb/aws4_request, SignedHeaders=host, Signature=local',
        },
        body: '{}',
      });
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`DynamoDB Local did not start within ${STARTUP_TIMEOUT_MS / 1000} s`);
}

export default async function setup(project: TestProject) {
  const external = process.env.DYNAMODB_ENDPOINT;
  if (external) {
    project.provide('dynamodbEndpoint', external);
    return;
  }

  // DynamoDB Local otherwise reports usage telemetry to AWS.
  process.env.DDB_LOCAL_TELEMETRY = '0';
  const port = await freePort();
  const child = spawn({ port, stdio: 'pipe' });
  child.stdout?.resume();
  const endpoint = `http://127.0.0.1:${port}`;
  try {
    await waitUntilReady(endpoint, child);
  } catch (error) {
    child.kill();
    throw error;
  }
  project.provide('dynamodbEndpoint', endpoint);

  return () => {
    child.kill();
  };
}
