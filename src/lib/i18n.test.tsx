import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelSelector } from "@/components/model-selector";
import { SkinIssueAlerts } from "@/components/editor/skin-issue-alerts";
import {
  docFileInfo,
  hasLocalizedPages,
  isLocale,
  localizeHref,
  localizePath,
  locales,
  splitLocalePath,
} from "./i18n";
import { HttpError, runHttpEffect } from "./effect-http";
import { LocaleProvider } from "./locale-provider";
import { catalogs } from "./messages/catalogs";
import {
  translate,
  createTranslator,
  MessageError,
  isMessageKey,
  parseMessageKey,
  messageFields,
  type Message,
} from "./messages";
import { getPageHead } from "./seo";
import { StudioGeneration } from "./studio-generation";
import { Array as Arr, Effect, Order, Record, Result } from "effect";
import { effectTest } from "@/tests/effect-test";

const noop = () => {};

test("locale URLs preserve English permalinks, skin, texture and section references", () => {
  assert.equal(
    localizePath("/upload?skin=abc#result", "ru"),
    "/ru/upload?skin=abc#result",
  );
  assert.equal(
    localizePath("/ru/editor?texture=abc", "pt-BR"),
    "/pt-BR/editor?texture=abc",
  );
  assert.equal(
    localizePath("/pt-BR/docs/installation#before-you-start", "en"),
    "/docs/installation#before-you-start",
  );
  assert.equal(localizePath("/", "es"), "/es");
  assert.deepEqual(splitLocalePath("/pt-BR/docs/installation/"), {
    locale: "pt-BR",
    path: "/docs/installation",
  });
  assert.equal(isLocale("pt"), false);
  assert.equal(isLocale("pt-BR"), true);
  assert.equal(localizeHref("/api/search", "es"), "/api/search");
  assert.equal(localizeHref("/privacy-policy", "ru"), "/privacy-policy");
  assert.equal(
    localizeHref("https://example.com/docs", "ru"),
    "https://example.com/docs",
  );
  assert.equal(
    localizeHref("//example.com/editor", "es"),
    "//example.com/editor",
  );
});

test("only pages with translations have localized URLs for the language switcher", () => {
  assert.equal(hasLocalizedPages("/ru/studio?skin=abc"), true);
  assert.equal(hasLocalizedPages("/docs/installation#setup"), true);
  assert.equal(hasLocalizedPages("/es"), true);
  assert.equal(hasLocalizedPages("/privacy-policy"), false);
  assert.equal(hasLocalizedPages("/cookie-policy?x=1"), false);
  assert.equal(hasLocalizedPages("/documentation"), false);
});

test("Fumadocs filenames map locale suffixes and index files to stable slugs", () => {
  assert.deepEqual(docFileInfo("installation/index.ru.mdx"), {
    locale: "ru",
    path: "/docs/installation",
    slugs: ["installation"],
  });
  assert.deepEqual(docFileInfo("features/skin-editor.pt-BR.mdx"), {
    locale: "pt-BR",
    path: "/docs/features/skin-editor",
    slugs: ["features", "skin-editor"],
  });
  assert.deepEqual(docFileInfo("index.mdx"), {
    locale: "en",
    path: "/docs",
    slugs: [],
  });
});

test("every tool translation is self-canonical with reciprocal hreflang and an English x-default", () => {
  for (const locale of locales) {
    const head = getPageHead("/studio?texture=private#workspace", {
      locale,
      titleKey: "studio.title",
    });
    const canonical = head.links.filter((link) => link.rel === "canonical");
    assert.deepEqual(canonical, [
      {
        rel: "canonical",
        href: `https://skinsrestorer.net${localizePath("/studio", locale)}`,
      },
    ]);
    assert.equal(
      head.links.filter((link) => link.rel === "alternate").length,
      5,
    );
    assert.ok(
      head.links.some(
        (link) =>
          "hrefLang" in link &&
          link.hrefLang === "x-default" &&
          link.href === "https://skinsrestorer.net/studio",
      ),
    );
    for (const other of locales)
      assert.ok(
        head.links.some(
          (link) =>
            "hrefLang" in link &&
            link.hrefLang === other &&
            link.href ===
              `https://skinsrestorer.net${localizePath("/studio", other)}`,
        ),
      );
    assert.ok(
      head.meta.some(
        (tag) =>
          "title" in tag &&
          tag.title === `${translate(locale, "studio.title")} - SkinsRestorer`,
      ),
    );
    assert.ok(
      head.meta.some(
        (tag) =>
          "property" in tag &&
          tag.property === "og:url" &&
          tag.content === canonical[0]?.href,
      ),
    );
  }
});

test("untranslated docs use the English canonical and never claim a missing translation", () => {
  const head = getPageHead("/ru/docs/development", {
    locale: "ru",
    contentLocale: "en",
    alternatives: ["en"],
    title: "Development",
  });
  assert.equal(
    head.links[0]?.href,
    "https://skinsrestorer.net/docs/development",
  );
  assert.ok(
    !head.links.some((link) => "hrefLang" in link && link.hrefLang === "ru"),
  );
  assert.ok(
    head.meta.some(
      (tag) =>
        "property" in tag &&
        tag.property === "og:locale" &&
        tag.content === "en_US",
    ),
  );
});

const placeholders = (text: string) =>
  Arr.sort(
    [...text.matchAll(/\{(\w+)\}/gu)].map(([, name = ""]) => name),
    Order.String,
  );

test("translation catalogs keep every message and interpolation parameter in each locale", () => {
  const keys = Arr.sort(Record.keys(catalogs.en), Order.String);
  for (const catalog of Record.values(catalogs)) {
    assert.deepEqual(Arr.sort(Record.keys(catalog), Order.String), keys);
    for (const [message, value] of Record.toEntries(catalog)) {
      assert.ok(value.trim(), message);
      assert.ok(isMessageKey(message), message);
      assert.deepEqual(
        placeholders(value),
        placeholders(catalogs.en[message]),
        message,
      );
    }
  }
  assert.equal(
    translate("es", "studio.editingName", { name: "{private skin}" }),
    "Editando {private skin}",
  );
  assert.equal(
    createTranslator("ru").error(new Error("Unrecognized service error")),
    "Unrecognized service error",
  );
});

test("translated model controls retain identities and accessible arm-width labels", () => {
  const html = renderToStaticMarkup(
    <LocaleProvider locale="es">
      <ModelSelector value="slim" onValueChange={noop} />
    </LocaleProvider>,
  );
  assert.ok(
    html.includes("Clásica, 4 píxeles") ||
      html.includes("Clásica, brazos de 4 píxeles"),
  );
  assert.ok(html.includes("Delgada"));
  const slim = [...html.matchAll(/<button\b[^>]*>/gu)].find((match) =>
    match[0].includes('aria-label="Delgada,'),
  );
  assert.ok(slim?.[0].includes('aria-pressed="true"'));
});

test("a clean localized editor renders no issue alert or empty space", () => {
  const html = renderToStaticMarkup(
    <LocaleProvider locale="ru">
      <SkinIssueAlerts
        issues={[]}
        highlighted={null}
        onHighlight={noop}
        onRepair={noop}
        onVariant={noop}
      />
    </LocaleProvider>,
  );
  assert.equal(html, "");
});

test("the translator uses stable keys and never interprets external text as keys", () => {
  const t = createTranslator("es");
  assert.equal(t("common.cancel"), "Cancelar");
  assert.equal(t.message("common.cancel"), "common.cancel");
  assert.equal(t.error(new Error("common.cancel")), "common.cancel");
  assert.equal(isMessageKey("Cancel"), false);
  assert.equal(isMessageKey("common.cancel"), true);
  const valid = parseMessageKey("common.cancel");
  assert.ok(Result.isSuccess(valid));
  assert.equal(t(valid.success), "Cancelar");
  for (const key of ["Cancel", "__proto__", null, 42]) {
    const invalid = parseMessageKey(key);
    assert.ok(Result.isFailure(invalid));
    assert.deepEqual(invalid.failure, {
      _tag: "UnknownMessageKey",
      value: key,
    });
    assert.equal(
      t.error({ messageKey: key, message: "private details" }),
      "Se produjo un error.",
    );
  }
  // @ts-expect-error Simulate an untyped caller at the render boundary.
  assert.equal(t("Cancel"), "Se produjo un error.");
  const cause = new MessageError("errors.imageDimensions", {
    width: 20,
    height: 10,
  });
  assert.ok(cause.message.startsWith("This image is 20×10."));
  assert.ok(t.error(cause).startsWith("Esta imagen mide 20×10."));
  assert.equal(
    t("studio.editingName", { name: "common.cancel {name}" }),
    "Editando common.cancel {name}",
  );
});

test("raw documentation metadata never resolves as a UI key", () => {
  const head = getPageHead("/docs/example", {
    locale: "es",
    title: "common.cancel",
    description: "studio.title",
  });
  assert.ok(
    head.meta.some(
      (tag) => "title" in tag && tag.title === "common.cancel - SkinsRestorer",
    ),
  );
  assert.ok(
    head.meta.some(
      (tag) =>
        "name" in tag &&
        tag.name === "description" &&
        tag.content === "studio.title",
    ),
  );
});

effectTest(
  "failure messages keep their keys through Effect and async generation state",
  () =>
    Effect.gen(function* () {
      const failure = HttpError.make({
        reason: "response",
        ...messageFields("errors.serviceReturnedInvalidResponse"),
      });
      // runHttpEffect is the application boundary under test, so it runs as a Promise.
      yield* Effect.promise(() =>
        assert.rejects(failure.pipe(Effect.fail, runHttpEffect), (cause) => {
          assert.equal(
            createTranslator("es").error(cause),
            catalogs.es["errors.serviceReturnedInvalidResponse"],
          );
          return true;
        }),
      );
      const generation = new StudioGeneration(() => Effect.fail(failure));
      const file = new File(["png"], "common.cancel.png");
      yield* generation.generate(
        {
          file,
          variant: "slim",
          method: "axolotl",
          purpose: "skin-url",
          name: "",
          capeUuid: "",
        },
        { file, variant: "slim" },
      );
      const state = generation.getSnapshot();
      assert.equal(state.status, "failed");
      assert.equal(
        createTranslator("pt-BR").message(state.message),
        catalogs["pt-BR"]["errors.serviceReturnedInvalidResponse"],
      );
    }),
);

effectTest(
  "skin issue details interpolate counts and localize the selected model",
  () =>
    Effect.gen(function* () {
      const { checkSkin } = yield* Effect.promise(() => import("./skin-check"));
      const { createTemplate, pixelOffset } = yield* Effect.promise(
        () => import("./skin-document"),
      );
      const { pixels, variant } = createTemplate("classic");
      pixels[pixelOffset(0, 0) + 3] = 255;
      const html = renderToStaticMarkup(
        <LocaleProvider locale="es">
          <SkinIssueAlerts
            issues={checkSkin(pixels, variant)}
            highlighted={null}
            onHighlight={noop}
            onRepair={noop}
            onVariant={noop}
          />
        </LocaleProvider>,
      );
      assert.ok(html.includes("Clásica"));
      assert.ok(!html.includes("editor."));
    }),
);

effectTest(
  "blocked painting returns a localizable status without leaking a key",
  () =>
    Effect.gen(function* () {
      const { startTool } = yield* Effect.promise(
        () => import("@/components/editor/editor-types"),
      );
      const { SkinEditorStore } = yield* Effect.promise(
        () => import("./skin-editor-store"),
      );
      const { allPartsVisible, defaultBrush } = yield* Effect.promise(
        () => import("./skin-paint"),
      );
      let status: Message = "";
      const result = startTool(
        {
          store: new SkinEditorStore(),
          tool: "eraser",
          settings: {
            ...defaultBrush,
            layer: "base",
            color: [0, 0, 0, 255],
            visibility: allPartsVisible(),
          },
          interaction: "paint",
          onPick: noop,
          onPainted: noop,
          onStatus: (value) => {
            status = value;
          },
        },
        8,
        8,
      );
      assert.equal(result, "blocked");
      assert.equal(
        createTranslator("es").message(status),
        catalogs.es["editor.javaEditionAlwaysShowsBaseLayerOpaque"],
      );
    }),
);
