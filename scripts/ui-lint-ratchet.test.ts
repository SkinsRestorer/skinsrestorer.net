import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Effect, Option, Record as Rec, Schema } from "effect";
import { ToolFiles, toolFilesLayer } from "./lib/runtime";
import { effectTest } from "@/tests/effect-test";

// UI lint exceptions may only shrink. When you remove one, lower its number
// here in the same change. See AGENTS.md, UI lint policy.
const BASELINE: Record<keyof ReturnType<typeof countExceptions>, number> = {
  overrideFiles: 2,
  contractAllowances: 3,
  contractCategories: 0,
  arbitraryValueAllowances: 0,
  rawColorAllowances: 7,
  disableComments: 2,
  applyArbitraryValues: 0,
  applyRawColors: 0,
};

const UI_RULE = /^(?:shadcn\/|better-tailwindcss\/no-restricted-classes$)/u;
const CATEGORIES = new Set([
  "color",
  "typography",
  "spacing",
  "shape",
  "effects",
  "motion",
]);
const DISABLE_COMMENT =
  /oxlint-disable(?:-next-line|-line)?\s+[^\n]*?(?:shadcn\/|better-tailwindcss\/no-restricted-classes)/gu;

const Rules = Schema.Record(Schema.String, Schema.Unknown);
const lintConfigSchema = Schema.Struct({
  rules: Rules,
  overrides: Schema.Struct({
    files: Schema.Array(Schema.String),
    rules: Schema.optional(Rules),
  }).pipe(Schema.Array, Schema.optional),
});
type LintConfig = typeof lintConfigSchema.Type;

const Allow = Schema.String.pipe(Schema.Array, Schema.optional);
const decodeRuleOptions = Schema.decodeUnknownOption(
  Schema.Tuple([
    Schema.String,
    Schema.Struct({
      allow: Allow,
      contracts: Schema.Struct({ pattern: Schema.String, allow: Allow }).pipe(
        Schema.Array,
        Schema.optional,
      ),
    }),
  ]),
);

function ruleOptions(config: LintConfig, rule: string) {
  return Option.getOrUndefined(decodeRuleOptions(config.rules[rule]))?.[1];
}

const palette =
  "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const rawColor = new RegExp(
  `^[a-z-]+-(?:(?:${palette})-\\d{2,3}|black|white|\\[#[^\\]]*\\])(?:/\\S+)?$`,
  "u",
);

/** Counts arbitrary values and raw palette colors in CSS `@apply` rules. */
function countApplyViolations(css: string) {
  const counts = { arbitrary: 0, rawColors: 0 };
  for (const [, list = ""] of css.matchAll(/@apply\s+([^;}]+)/gu)) {
    for (const token of list.trim().split(/\s+/u)) {
      if (token.includes("[")) counts.arbitrary += 1;
      // Drop variants such as `hover:` but keep colons inside brackets.
      const utility = token
        .replace(/^(?:[^[\]:]*(?:\[[^\]]*\])?[^[\]:]*:)+/u, "")
        .replaceAll(/^!|!$/gu, "");
      if (rawColor.test(utility)) counts.rawColors += 1;
    }
  }
  return counts;
}

function countExceptions(
  config: LintConfig,
  sources: string[],
  styles: string[] = [],
) {
  // The shadcn rules cannot see classes inside CSS `@apply`.
  const applied = styles.map((style) => countApplyViolations(style));
  const allowances = (ruleOptions(config, "shadcn/no-restyle")?.contracts ?? [])
    .flatMap((contract) => contract.allow ?? [])
    .filter((entry) => entry !== "layout");
  const extraAllows = (rule: string) =>
    (ruleOptions(config, rule)?.allow ?? []).filter(
      (entry) => entry !== "layout",
    ).length;
  return {
    overrideFiles: (config.overrides ?? [])
      .filter((override) =>
        Rec.toEntries(override.rules ?? {}).some(
          ([rule, level]) => UI_RULE.test(rule) && level === "off",
        ),
      )
      .reduce((sum, override) => sum + override.files.length, 0),
    contractAllowances: allowances.length,
    contractCategories: allowances.filter((entry) => CATEGORIES.has(entry))
      .length,
    arbitraryValueAllowances: extraAllows("shadcn/no-arbitrary-values"),
    rawColorAllowances: extraAllows("shadcn/no-raw-colors"),
    disableComments: sources.reduce(
      (sum, source) => sum + (source.match(DISABLE_COMMENT)?.length ?? 0),
      0,
    ),
    applyArbitraryValues: applied.reduce((sum, c) => sum + c.arbitrary, 0),
    applyRawColors: applied.reduce((sum, c) => sum + c.rawColors, 0),
  };
}

test("counts each kind of UI lint exception", () => {
  const config: LintConfig = {
    rules: {
      "shadcn/no-restyle": [
        "error",
        {
          allow: ["layout"],
          contracts: [
            { pattern: "^Card$", allow: ["layout", "spacing", "shadow-lg"] },
          ],
        },
      ],
      "shadcn/no-arbitrary-values": ["error", { allow: ["layout", "w-*"] }],
      "shadcn/no-raw-colors": "error",
    },
    overrides: [
      { files: ["a.tsx", "b/**"], rules: { "shadcn/no-restyle": "off" } },
      { files: ["c.tsx"], rules: { "eslint/no-console": "off" } },
    ],
  };
  const sources = [
    "// oxlint-disable-next-line shadcn/no-inline-styles -- reason\n",
    "// oxlint-disable-next-line eslint/no-console -- reason\n",
  ];
  const styles = [
    "body { @apply bg-background text-foreground hover:text-primary/80; }",
    "a { @apply hover:text-gray-500 p-[3px] bg-[#fff]; }",
  ];
  assert.deepEqual(countExceptions(config, sources, styles), {
    overrideFiles: 2,
    contractAllowances: 2,
    contractCategories: 1,
    arbitraryValueAllowances: 1,
    rawColorAllowances: 0,
    disableComments: 1,
    applyArbitraryValues: 2,
    applyRawColors: 2,
  });
});

/** The text of each source file under `src` that matches `pattern`. */
const readSources = (pattern: string) =>
  Effect.gen(function* () {
    const files = yield* ToolFiles;
    const paths = yield* Effect.promise(() =>
      Array.fromAsync(
        new Bun.Glob(pattern).scan({
          cwd: new URL("..", import.meta.url).pathname,
          absolute: true,
        }),
      ),
    );
    return yield* Effect.forEach(paths, files.readText, { concurrency: 16 });
  });

effectTest(
  "UI lint exceptions do not grow past the baseline",
  () =>
    Effect.gen(function* () {
      const files = yield* ToolFiles;
      const text = yield* files.readText(
        fileURLToPath(new URL("../.oxlintrc.json", import.meta.url)),
      );
      const config = yield* Schema.decodeUnknownEffect(lintConfigSchema)(
        Bun.JSONC.parse(text),
      );
      const sources = yield* readSources("src/**/*.{ts,tsx}");
      const styles = yield* readSources("src/**/*.css");
      const limits = new Map(Rec.toEntries(BASELINE));
      for (const [kind, count] of Rec.toEntries(
        countExceptions(config, sources, styles),
      )) {
        const limit = limits.get(kind) ?? 0;
        assert.ok(
          count <= limit,
          `${kind} grew from ${limit} to ${count}. Fix the code instead of adding an exception.`,
        );
      }
    }),
  { layer: toolFilesLayer },
);
