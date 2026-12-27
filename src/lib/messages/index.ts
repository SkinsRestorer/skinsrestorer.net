import en from "./en.json" with { type: "json" };
import type { Locale } from "../i18n.ts";
import { Data, Deferred, Effect, Record as Rec, Result, Schema } from "effect";

export type MessageKey = keyof typeof en;
export type MessageValues = Readonly<Record<string, string | number>>;
export type Catalog = Record<MessageKey, string>;

export interface MessageDescriptor {
  readonly key: MessageKey;
  readonly values?: MessageValues | undefined;
}
/** Plain strings are external text, never translation keys. */
export type Message = string | MessageDescriptor;

/**
 * English is the key source and always present. Other catalogs load on
 * demand, so a visitor downloads only the language they read. The server
 * registers every catalog at startup.
 */
const loaded: Partial<Record<Locale, Catalog>> = { en };
const pending = new Map<
  Locale,
  Deferred.Deferred<undefined, MessagesLoadError>
>();
const listeners = new Set<() => void>();

/** A catalog chunk that did not load, for example after a deploy. */
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class MessagesLoadError extends Schema.TaggedError<
  MessagesLoadError,
  { readonly brand: unique symbol }
>()("MessagesLoadError", {
  locale: Schema.String,
  cause: Schema.Unknown,
}) {}

/** Import a catalog chunk and take its default export. */
const loadCatalog = (
  locale: Locale,
  load: () => Promise<{ default: Catalog }>,
): Effect.Effect<Catalog, MessagesLoadError> =>
  Effect.tryPromise({
    try: load,
    catch: (cause) => MessagesLoadError.make({ locale, cause }),
  }).pipe(Effect.map((module) => module.default));

const loaders: Record<
  Exclude<Locale, "en">,
  Effect.Effect<Catalog, MessagesLoadError>
> = {
  ru: loadCatalog("ru", () => import("./ru.json", { with: { type: "json" } })),
  es: loadCatalog("es", () => import("./es.json", { with: { type: "json" } })),
  "pt-BR": loadCatalog(
    "pt-BR",
    () => import("./pt-BR.json", { with: { type: "json" } }),
  ),
};

export function registerMessages(locale: Locale, catalog: Catalog) {
  loaded[locale] = catalog;
  for (const listener of listeners) listener();
}

export function hasMessages(locale: Locale): boolean {
  return loaded[locale] !== undefined;
}

/**
 * Load a catalog once. Succeeds at once when it is already present. Callers
 * that ask while it loads wait for the same load, which finishes even when
 * the caller that started it stops waiting.
 */
export const loadMessages = (
  locale: Locale,
): Effect.Effect<void, MessagesLoadError> =>
  Effect.gen(function* () {
    if (locale === "en" || hasMessages(locale)) return undefined;
    const waiting = pending.get(locale);
    if (waiting) return yield* Deferred.await(waiting);
    const done = yield* Deferred.make<undefined, MessagesLoadError>();
    pending.set(locale, done);
    return yield* loaders[locale].pipe(
      Effect.flatMap((catalog) =>
        Effect.sync(() => {
          registerMessages(locale, catalog);
          return undefined;
        }),
      ),
      // A later navigation may retry, for example after a chunk failure.
      Effect.tapError(() =>
        Effect.sync(() => {
          pending.delete(locale);
        }),
      ),
      Effect.onExit((exit) => Deferred.done(done, exit)),
      Effect.uninterruptible,
    );
  });

export function subscribeMessages(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function message(
  key: MessageKey,
  values?: MessageValues,
): MessageDescriptor {
  return { key, values };
}

export function translate(
  locale: Locale,
  key: MessageKey,
  values: MessageValues = {},
): string {
  // Keep the page usable if an untyped caller passes an invalid key.
  const catalog = loaded[locale] ?? en;
  const text = isMessageKey(key) ? catalog[key] : catalog["errors.unexpected"];
  return text.replaceAll(/\{(\w+)\}/gu, (match, name: string) =>
    Rec.has(values, name) ? String(values[name]) : match,
  );
}

function translateMessage(locale: Locale, value: Message): string {
  return typeof value === "string"
    ? value
    : translate(locale, value.key, value.values);
}

/** Keep readable English errors for logs, plus a key for presentation. */
export function messageFields(key: MessageKey, values?: MessageValues) {
  return {
    message: translate("en", key, values),
    messageKey: key,
    messageValues: values,
  };
}

interface LocalizedErrorFields {
  readonly messageKey?: MessageKey;
  readonly messageValues?: MessageValues;
}

interface MessageErrorFields extends LocalizedErrorFields {
  readonly message: string;
  readonly messageKey: MessageKey;
}

/** The base for UI errors with a translation key. Subclasses keep their identity. */
export class MessageError extends Data.Error<MessageErrorFields> {
  override readonly name: string = "MessageError";
  constructor(key: MessageKey, values?: MessageValues) {
    super({
      message: translate("en", key, values),
      messageKey: key,
      ...(values === undefined ? {} : { messageValues: values }),
    });
  }
}

export function isMessageValues(value: unknown): value is MessageValues {
  return (
    typeof value === "object" &&
    value !== null &&
    Rec.values(value).every(
      (item) => typeof item === "string" || typeof item === "number",
    )
  );
}

export function errorMessage(
  cause: unknown,
  fallback: MessageKey = "errors.unexpected",
): Message {
  if (cause && typeof cause === "object") {
    if ("messageKey" in cause) {
      const key = parseMessageKey(cause.messageKey);
      if (Result.isFailure(key)) return message(fallback);
      return message(
        key.success,
        "messageValues" in cause && isMessageValues(cause.messageValues)
          ? cause.messageValues
          : undefined,
      );
    }
    if ("message" in cause) return String(cause.message);
  }
  return message(fallback);
}

export function errorFields(cause: unknown, fallback: MessageKey) {
  const detail = errorMessage(cause, fallback);
  return typeof detail === "string"
    ? { message: detail }
    : messageFields(detail.key, detail.values);
}

export function isMessageKey(value: unknown): value is MessageKey {
  return typeof value === "string" && Rec.has<string, string>(en, value);
}

/** Validate keys supplied by plugins and serialized errors before rendering. */
export function parseMessageKey(value: unknown) {
  return isMessageKey(value)
    ? Result.succeed(value)
    : Result.fail({ _tag: "UnknownMessageKey" as const, value });
}

export function createTranslator(locale: Locale) {
  const t = (key: MessageKey, values?: MessageValues) =>
    translate(locale, key, values);
  return Object.assign(t, {
    message: (value: Message) => translateMessage(locale, value),
    error: (cause: unknown, fallback?: MessageKey) =>
      translateMessage(locale, errorMessage(cause, fallback)),
  });
}
export type Translator = ReturnType<typeof createTranslator>;
