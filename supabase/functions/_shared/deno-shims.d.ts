/** Tipos para comprobar las Edge Functions (Deno) con tsc sin la extensión de Deno. */

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Response | Promise<Response>): unknown;
};
