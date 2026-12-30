import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";

const pixel =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC";

createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(404).end();
  const requestBody = JSON.parse(await buffer(req));
  const { pathname } = new URL(req.url, "http://image-provider");
  const prompt = "Draw a blue square.";
  if (
    pathname === "/v1beta/models/gemini-nano-banana-2.1:generateContent" &&
    requestBody.contents?.[0]?.parts?.[0]?.text === prompt
  ) {
    res.setHeader("content-type", "application/json").end(
      JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: pixel } }] } }],
        usageMetadata: {
          promptTokenCount: 5,
          candidatesTokenCount: 1120,
          totalTokenCount: 1125,
          promptTokensDetails: [{ modality: "TEXT", tokenCount: 5 }],
          candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
        },
      }),
    );
  } else if (
    pathname === "/v1/images/generations" &&
    requestBody.model === "gpt-image-2" &&
    requestBody.prompt === prompt
  ) {
    res.setHeader("content-type", "application/json").end(
      JSON.stringify({
        created: 1,
        data: [{ b64_json: pixel }],
        usage: {
          input_tokens: 5,
          input_tokens_details: { text_tokens: 5, image_tokens: 0 },
          output_tokens: 1120,
          output_tokens_details: { text_tokens: 0, image_tokens: 1120 },
          total_tokens: 1125,
        },
      }),
    );
  } else {
    res.writeHead(400, { "content-type": "application/json" }).end(
      JSON.stringify({ error: { message: `Unexpected image provider request at ${pathname}: ${JSON.stringify(requestBody)}` } }),
    );
  }
}).listen(8080);
