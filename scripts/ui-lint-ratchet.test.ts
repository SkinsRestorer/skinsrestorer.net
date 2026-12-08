import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Option, Schema } from "effect";

// UI lint exceptions may only shrink. When you remove one, lower its number
// here in the same change. See AGENTS.md, UI lint policy.
const BASELINE: Record<keyof ReturnType<typeof countExceptions>, number> = {
  overrideFiles: 2,
  contractAllowances: 25,
  contractCategories: 3,
  arbitraryValueAllowances: 0,
  rawColorAllowances: 7,
  disableComments: 2,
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
const decodeConfig = Schema.decodeUnknownSync(
  Schema.Struct({
    rules: Rules,
    overrides: Schema.Struct({
      files: Schema.Array(Schema.String),
      rules: Schema.optional(Rules),
    }).pipe(Schema.Array, Schema.optional),
  }),
);
type LintConfig = ReturnType<typeof decodeConfig>;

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

function countExceptions(config: LintConfig, sources: string[]) {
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
        Object.entries(override.rules ?? {}).some(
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
  assert.deepEqual(countExceptions(config, sources), {
    overrideFiles: 2,
    contractAllowances: 2,
    contractCategories: 1,
    arbitraryValueAllowances: 1,
    rawColorAllowances: 0,
    disableComments: 1,
  });
});

test("UI lint exceptions do not grow past the baseline", async () => {
  const config = decodeConfig(
    Bun.JSONC.parse(
      readFileSync(new URL("../.oxlintrc.json", import.meta.url), "utf8"),
    ),
  );
  const sources = await Array.fromAsync(
    new Bun.Glob("src/**/*.{ts,tsx}").scan({
      cwd: new URL("..", import.meta.url).pathname,
      absolute: true,
    }),
    (path) => readFileSync(path, "utf8"),
  );
  const limits = new Map(Object.entries(BASELINE));
  for (const [kind, count] of Object.entries(
    countExceptions(config, sources),
  )) {
    const limit = limits.get(kind) ?? 0;
    assert.ok(
      count <= limit,
      `${kind} grew from ${limit} to ${count}. Fix the code instead of adding an exception.`,
    );
  }
});
