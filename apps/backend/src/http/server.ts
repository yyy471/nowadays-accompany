import http from "node:http";
import { Router } from "./router.js";
import type { ApiServices } from "./api-services.js";
import { registerApiRoutes } from "./routes.js";

export interface HttpServerOptions {
  isDraining?: () => boolean;
  hostToken?: string | undefined;
  allowedOrigins?: readonly string[] | undefined;
  version: string;
  services: ApiServices;
}

export function createHttpServer(options: HttpServerOptions): http.Server {
  const router = new Router(options.hostToken, options.allowedOrigins, options.isDraining);
  registerApiRoutes(router, options.services, options.version);
  return http.createServer((request, response) => {
    void router.handle(request, response);
  });
}
