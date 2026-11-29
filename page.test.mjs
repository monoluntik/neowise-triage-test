import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { createApp } from "./app.mjs";

// Страница проверяется без браузера: скрипт из index.html запускается
// с подменённым DOM и обращается к настоящему приложению с выданным имитатором.
const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
const pageScript = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];

const DRAFT = "Спасибо за обращение. Уточним детали заявки.";
const CLEARED = { topic: "", draft: "", resultHidden: true };

// Предупреждения о ручном разборе не должны засорять вывод тестов.
mock.method(console, "warn", () => {});

let server;
let baseUrl;

before(async () => {
  server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const realFetch = (path, options) => fetch(baseUrl + path, options);

function openPage(pageFetch = realFetch) {
  const element = (extra) => ({ textContent: "", value: "", hidden: false, disabled: false, ...extra });
  const button = element();
  let onSubmit;
  const elements = {
    form: element({
      querySelector: () => button,
      addEventListener: (_type, handler) => {
        onSubmit = handler;
      },
    }),
    "#message": element(),
    "#notice": element(),
    "#result": element({ hidden: true }),
    "#topic": element(),
    "#draft": element(),
  };
  vm.runInNewContext(pageScript, {
    document: { querySelector: (selector) => elements[selector] },
    fetch: pageFetch,
    AbortSignal,
  });
  return {
    // Отправляет форму и возвращает то, что после ответа видит менеджер.
    async submit(text) {
      elements["#message"].value = text;
      await onSubmit({ preventDefault() {} });
      assert.equal(button.disabled, false);
      return {
        notice: elements["#notice"].textContent,
        topic: elements["#topic"].textContent,
        draft: elements["#draft"].textContent,
        resultHidden: elements["#result"].hidden,
      };
    },
  };
}

async function openPageWithDraft(pageFetch) {
  const page = openPage(pageFetch);
  assert.deepEqual(await page.submit("Когда будет доставка?"), {
    notice: "Черновик готов. Проверьте его перед отправкой клиенту.",
    topic: "Доставка",
    draft: DRAFT,
    resultHidden: false,
  });
  return page;
}

test("успех: страница показывает тему и черновик", async () => {
  await openPageWithDraft();
});

for (const label of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`сбой ${label} после успеха: сообщение менеджеру, прошлые тема и черновик убраны`, async () => {
    const page = await openPageWithDraft();
    assert.deepEqual(await page.submit(`Когда будет доставка? ${label}`), {
      notice: "Автоматический разбор не удался. Разберите заявку вручную.",
      ...CLEARED,
    });
  });
}

test("пустой ввод после успеха: просьба ввести текст, прошлый черновик убран", async () => {
  const page = await openPageWithDraft();
  assert.deepEqual(await page.submit("   "), { notice: "Введите текст заявки.", ...CLEARED });
});

test("сервер недоступен после успеха: сообщение менеджеру, прошлый черновик убран", async () => {
  let online = true;
  const page = await openPageWithDraft((path, options) =>
    online ? realFetch(path, options) : Promise.reject(new TypeError("fetch failed")),
  );
  online = false;
  assert.deepEqual(await page.submit("Когда будет доставка?"), {
    notice: "Сервис разбора недоступен. Разберите заявку вручную.",
    ...CLEARED,
  });
});
