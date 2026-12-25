import { handleParseMoneyMessage, resolveRequestId } from './handler.ts';

interface DenoRuntime {
  env: {
    get(key: string): string | undefined;
  };
  serve(handler: (req: Request) => Promise<Response> | Response): void;
}

const deno = (globalThis as { Deno?: DenoRuntime }).Deno;

if (deno) {
  deno.serve(async (req: Request): Promise<Response> => {
    const requestId = resolveRequestId(req);
    try {
      return await handleParseMoneyMessage(req, {
        env: (key: string) => deno.env.get(key),
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          scope: 'parse-money-message',
          level: 'error',
          stage: 'unhandled_exception',
          requestId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
      return new Response(
        JSON.stringify({
          error: 'Unexpected error while parsing message.',
          code: 'internal_error',
          requestId,
        }),
        {
          status: 500,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Request-Id': requestId,
          },
        },
      );
    }
  });
}
