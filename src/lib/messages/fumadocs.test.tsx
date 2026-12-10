import assert from "node:assert/strict";
import { test } from "bun:test";
import { FrameworkProvider } from "fumadocs-core/framework";
import {
  LanguageSelect,
  LanguageSelectText,
} from "fumadocs-ui/layouts/shared/slots/language-select";
import { RootProvider } from "fumadocs-ui/provider/base";
import { renderToStaticMarkup } from "react-dom/server";
import { localeNames, locales } from "../i18n";
import { translate } from ".";
import { fumadocsMessages } from "./fumadocs";

const router = { push: () => {}, refresh: () => {} };

function stripTags(html: string) {
  return html.replaceAll(/<[^>]+>/gu, "");
}

function renderLanguageButton(locale: (typeof locales)[number]) {
  return renderToStaticMarkup(
    <FrameworkProvider
      usePathname={() => "/docs"}
      useParams={() => ({})}
      useRouter={() => router}
    >
      <RootProvider
        search={{ enabled: false }}
        i18n={{
          locale,
          locales: locales.map((code) => ({
            locale: code,
            name: localeNames[code],
          })),
          translations: fumadocsMessages(locale),
        }}
      >
        <LanguageSelect>
          <LanguageSelectText />
        </LanguageSelect>
      </RootProvider>
    </FrameworkProvider>,
  );
}

for (const locale of locales) {
  test(`the ${locale} language button name starts with its visible text`, () => {
    const html = renderLanguageButton(locale);
    const content = /<button[^>]*>(.*?)<\/button>/u.exec(html)?.[1];
    assert.ok(content, "language button not rendered");
    const hidden = /<span class="sr-only">([^<]*)<\/span>/u.exec(content);
    assert.ok(hidden, "language button has no screen reader label");
    const [hiddenHtml, hiddenText = ""] = hidden;
    const visibleText = stripTags(content.replace(hiddenHtml, ""));
    const name = stripTags(content);
    assert.equal(visibleText, localeNames[locale]);
    assert.equal(hiddenText, translate(locale, "common.chooseLanguage"));
    assert.ok(
      name.startsWith(visibleText),
      `"${name}" does not start with "${visibleText}"`,
    );
  });
}
