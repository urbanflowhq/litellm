// Stands in for SigNoz: keeps what LiteLLM sends, and answers GET / with all of it. Protobuf stores text as plain UTF-8,
// so run.sh can search the bytes.
import { createServer } from "node:http";

const received = [];
createServer(async (request, response) => {
  if (request.method === "GET") return response.end(Buffer.concat(received));
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (request.url === "/v1/traces" && request.headers.authorization === "Basic ZTJl") received.push(...chunks);
  response.writeHead(200, { "content-type": "application/x-protobuf" }).end();
}).listen(4318);
