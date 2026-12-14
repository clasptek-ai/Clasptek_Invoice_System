/**
 * lib/utils/legacy-api-bridge.ts
 *
 * Thin Node.js runtime bridge allowing Next.js App Router Route Handlers (next dev / next start)
 * to execute authoritative CommonJS handlers in /api/*.js without duplicating OAuth, RBAC,
 * anti-replay state, or intake logic, and without colliding with static Vercel function paths.
 */

import path from 'path';
import { createRequire } from 'module';
import { NextRequest, NextResponse } from 'next/server';

type LegacyNodeHandler = (req: Record<string, unknown>, res: Record<string, unknown>) => Promise<unknown> | unknown;

export interface LegacyBridgeOptions {
  fixedAction?: string;
}

export async function invokeLegacyNodeApiHandler(
  request: NextRequest,
  handlerRelPathUnderApi: string,
  options: LegacyBridgeOptions = {}
): Promise<NextResponse> {
  const rootPkgPath = path.join(process.cwd(), 'package.json');
  const nodeRequire = createRequire(rootPkgPath);
  const absHandlerPath = path.join(process.cwd(), 'api', handlerRelPathUnderApi);
  const handler = nodeRequire(absHandlerPath) as LegacyNodeHandler;

  const parsedUrl = new URL(request.url);
  if (options.fixedAction && !parsedUrl.searchParams.has('action')) {
    parsedUrl.searchParams.set('action', options.fixedAction);
  }

  const headersObj: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headersObj[key.toLowerCase()] = value;
  });

  const queryObj: Record<string, string> = {};
  parsedUrl.searchParams.forEach((value, key) => {
    queryObj[key] = value;
  });

  let rawBody: string | undefined = undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') {
    rawBody = await request.text();
  }

  const nodeReq: Record<string, unknown> = {
    method: request.method,
    url: `${parsedUrl.pathname}${parsedUrl.search}`,
    headers: headersObj,
    query: queryObj,
    body: rawBody,
    on: (_event: string, cb: (...args: unknown[]) => void) => {
      if (_event === 'end') cb();
      return nodeReq;
    },
  };

  let statusCode = 200;
  const responseHeaders = new Headers();
  const chunks: Buffer[] = [];

  await new Promise<void>((resolve, reject) => {
    let finished = false;
    const finish = () => {
      if (!finished) {
        finished = true;
        resolve();
      }
    };

    const nodeRes: Record<string, unknown> = {
      get statusCode() {
        return statusCode;
      },
      set statusCode(val: number) {
        statusCode = val;
      },
      setHeader(name: string, value: string | string[]) {
        if (Array.isArray(value)) {
          responseHeaders.delete(name);
          for (const v of value) responseHeaders.append(name, String(v));
        } else {
          responseHeaders.set(name, String(value));
        }
      },
      getHeader(name: string) {
        if (name.toLowerCase() === 'set-cookie' && typeof responseHeaders.getSetCookie === 'function') {
          const cookies = responseHeaders.getSetCookie();
          return cookies.length > 0 ? cookies : undefined;
        }
        return responseHeaders.get(name) ?? undefined;
      },
      writeHead(code: number, hdrs?: Record<string, string | string[]>) {
        statusCode = code;
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) {
            if (Array.isArray(v)) {
              responseHeaders.delete(k);
              for (const item of v) responseHeaders.append(k, String(item));
            } else if (v !== undefined) {
              responseHeaders.set(k, String(v));
            }
          }
        }
        return nodeRes;
      },
      write(chunk: string | Buffer | Uint8Array) {
        if (chunk !== undefined && chunk !== null) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return true;
      },
      end(chunk?: string | Buffer | Uint8Array) {
        if (chunk !== undefined && chunk !== null) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        finish();
        return nodeRes;
      },
      status(code: number) {
        statusCode = code;
        return nodeRes;
      },
      json(payload: unknown) {
        if (!responseHeaders.has('Content-Type')) {
          responseHeaders.set('Content-Type', 'application/json');
        }
        chunks.push(Buffer.from(JSON.stringify(payload), 'utf8'));
        finish();
        return nodeRes;
      },
    };

    Promise.resolve(handler(nodeReq, nodeRes))
      .then(() => {
        finish();
      })
      .catch(reject);
  });

  const bodyBuffer = chunks.length > 0 ? Buffer.concat(chunks) : null;

  // HTTP 204 / 304 must not include a body; HTTP 301/302/303/307/308 preserve Location header & optional HTML fallback
  if (statusCode === 204 || statusCode === 304) {
    return new NextResponse(null, { status: statusCode, headers: responseHeaders });
  }

  return new NextResponse(bodyBuffer, {
    status: statusCode,
    headers: responseHeaders,
  });
}
