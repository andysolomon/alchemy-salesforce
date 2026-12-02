import { Buffer } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";

export interface ApiResult {
  readonly status: number;
  readonly body?: unknown;
}

export const readBuffer = (request: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });

export const readBody = (request: IncomingMessage): Promise<string> =>
  readBuffer(request).then((body) => body.toString("utf8"));

export const send = (response: ServerResponse, status: number, body?: unknown): void => {
  if (body === undefined) {
    response.writeHead(status);
    response.end();
    return;
  }
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

export const writeResult = (response: ServerResponse, result: ApiResult): void => {
  send(response, result.status, result.body);
};

/** Salesforce REST error list: `[{ message, errorCode }]`. */
export const apiError = (status: number, errorCode: string, message: string): ApiResult => ({
  status,
  body: [{ message, errorCode }],
});
