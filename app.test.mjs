import { after, before, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp, triage } from "./app.mjs";

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const INVALID_INPUT = { status: "invalid_input" };
const DRAFT = "Спасибо за обращение. Уточним детали заявки.";

// Предупреждения о ручном разборе не должны засорять вывод тестов.
mock.method(console, "warn", () => {});

describe("POST /api/triage с выданным имитатором", () => {
  let server;
  let url;

  before(async () => {
    server = createApp().listen(0, "127.0.0.1");
    await once(server, "listening");
    url = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => server.close());

  async function post(rawBody) {
    const reply = await fetch(`${url}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rawBody,
    });
    return { status: reply.status, body: await reply.json() };
  }

  const sendText = (text) => post(JSON.stringify({ text }));

  for (const [text, topic] of [
    ["Когда будет доставка?", "delivery"],
    ["Какая цена у тарифа?", "pricing"],
    ["Здравствуйте!", "other"],
  ]) {
    test(`успех: «${text}» → ready, тема ${topic}`, async () => {
      assert.deepEqual(await sendText(text), {
        status: 200,
        body: { status: "ready", topic, draft: DRAFT },
      });
    });
  }

  for (const label of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    test(`сбой ${label} → 200 manual_review без темы и черновика`, async () => {
      assert.deepEqual(await sendText(`Когда будет доставка? ${label}`), {
        status: 200,
        body: MANUAL_REVIEW,
      });
    });
  }

  test("таймаут: ответ приходит раньше, чем имитатор досчитает свои 1200 мс", async () => {
    const startedAt = performance.now();
    await sendText("Когда будет доставка? [timeout]");
    assert.ok(performance.now() - startedAt < 1000);
  });

  for (const [name, rawBody] of [
    ["пустое тело", ""],
    ["битый JSON", '{"text": "Когда доставка?"'],
    ["JSON null", "null"],
    ["JSON-строка вместо объекта", '"Когда доставка?"'],
    ["нет поля text", "{}"],
    ["пустая строка", '{"text": ""}'],
    ["только пробелы", '{"text": "   "}'],
    ["число", '{"text": 42}'],
    ["null в text", '{"text": null}'],
    ["массив", '{"text": ["Когда доставка?"]}'],
  ]) {
    test(`некорректный ввод (${name}) → 400 invalid_input`, async () => {
      assert.deepEqual(await post(rawBody), { status: 400, body: INVALID_INPUT });
    });
  }

  test("страница по-прежнему отдаётся с /", async () => {
    const reply = await fetch(url);
    assert.equal(reply.status, 200);
    assert.match(reply.headers.get("content-type"), /text\/html/);
  });
});

describe("triage с подменённой моделью", () => {
  const withModel = (classify, timeoutMs = 20) => triage("Когда доставка?", { classify, timeoutMs });

  test("модель игнорирует сигнал отмены и не отвечает → manual_review по таймауту", async () => {
    let signal;
    const hangingModel = (_text, options) => {
      signal = options.signal;
      return new Promise(() => {});
    };
    assert.deepEqual(await withModel(hangingModel), MANUAL_REVIEW);
    assert.equal(signal.aborted, true);
  });

  test("модель бросает исключение синхронно → manual_review", async () => {
    const brokenModel = () => {
      throw new Error("нет соединения");
    };
    assert.deepEqual(await withModel(brokenModel), MANUAL_REVIEW);
  });

  for (const [name, answer] of [
    ["null", "null"],
    ["массив", "[]"],
    ["строка", '"delivery"'],
    ["нет черновика", '{"topic": "delivery"}'],
    ["черновик не строка", '{"topic": "delivery", "draft": 42}'],
    ["тема не строка", '{"topic": ["delivery"], "draft": "Ок"}'],
    ["объект вместо JSON-строки", { topic: "delivery", draft: "Ок" }],
    ["undefined", undefined],
  ]) {
    test(`неподходящий ответ модели (${name}) → manual_review`, async () => {
      assert.deepEqual(await withModel(async () => answer), MANUAL_REVIEW);
    });
  }

  test("в ответ попадают только тема и черновик, лишние поля модели отбрасываются", async () => {
    const answer = JSON.stringify({ topic: "other", draft: " Ок ", note: "служебное" });
    assert.deepEqual(await withModel(async () => answer), {
      status: "ready",
      topic: "other",
      draft: "Ок",
    });
  });
});
