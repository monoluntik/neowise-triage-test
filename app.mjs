import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { classify as mockClassify } from "./mock-ai.mjs";

const TOPICS = ["delivery", "pricing", "other"];
const MODEL_TIMEOUT_MS = 300;

const html = await readFile(new URL("./index.html", import.meta.url));

class ModelTimeoutError extends Error {}

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

// Достаёт текст заявки из тела запроса. null — ввод некорректный.
function parseRequestText(rawBody) {
  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const text = data?.text;
  if (typeof text !== "string" || text.trim() === "") return null;
  return text;
}

// Ждёт ответ модели не дольше timeoutMs. По таймауту просит модель остановиться
// через signal, но не полагается на то, что она послушается.
async function askModel(text, classify, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new ModelTimeoutError());
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([classify(text, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Единственное место, где проверяется ответ модели. null — ответ не подходит.
function parseModelAnswer(raw) {
  if (typeof raw !== "string") return null;
  let answer;
  try {
    answer = JSON.parse(raw);
  } catch {
    return null;
  }
  const topic = answer?.topic;
  const draft = answer?.draft;
  if (!TOPICS.includes(topic)) return null;
  if (typeof draft !== "string" || draft.trim() === "") return null;
  return { topic, draft: draft.trim() };
}

function manualReview(reason) {
  console.warn(`[triage] manual_review: ${reason}`);
  return { status: "manual_review", topic: null, draft: null };
}

// Разбирает заявку. Никогда не бросает исключение: любой сбой модели
// превращается в manual_review.
export async function triage(text, { classify = mockClassify, timeoutMs = MODEL_TIMEOUT_MS } = {}) {
  let raw;
  try {
    raw = await askModel(text, classify, timeoutMs);
  } catch (error) {
    return manualReview(error instanceof ModelTimeoutError ? "timeout" : "model_error");
  }
  const answer = parseModelAnswer(raw);
  if (answer === null) return manualReview("bad_answer");
  return { status: "ready", topic: answer.topic, draft: answer.draft };
}

async function handleTriage(request, response, options) {
  const text = parseRequestText(await readBody(request));
  if (text === null) return json(response, 400, { status: "invalid_input" });
  return json(response, 200, await triage(text, options));
}

// options.classify и options.timeoutMs подменяются в тестах.
export function createApp(options) {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response, options);
    } catch {
      json(response, 500, { status: "server_error" });
    }
  });
}
