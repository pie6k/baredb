// The app's own modules the snippets import but don't show (auth, UI components, helpers), and packages this
// repository doesn't install, are left untyped. Everything else must resolve.
declare module "@/lib/*";
declare module "@/components/*";
declare module "zod";
declare module "better-auth";
declare module "@prisma/internals";

declare module "hono" {
  export class Hono {
    all(path: string, handler: (context: { req: { raw: Request } }) => Response | Promise<Response>): this;
    fetch: (request: Request) => Response | Promise<Response>;
  }
}

declare module "@hono/node-server" {
  export function serve(options: { fetch: (request: Request) => Response | Promise<Response>; port: number }): import("node:http").Server;
}
