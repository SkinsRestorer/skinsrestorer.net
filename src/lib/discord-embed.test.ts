import { strict as assert } from "node:assert";
import { Effect, Schema } from "effect";
import { effectTest } from "@/tests/effect-test";
import { createDiscordEmbed, serializeDiscordEmbed } from "./discord-embed";

// The parts of the Discord component payload these tests read.
const decodePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      component: Schema.Struct({
        components: Schema.Array(
          Schema.Struct({
            content: Schema.optional(Schema.String),
            components: Schema.Struct({
              url: Schema.optional(Schema.String),
            }).pipe(Schema.Array, Schema.optional),
          }),
        ),
      }),
    }),
  ),
);

effectTest(
  "serializes page content and navigation as safe, bounded Discord JSON",
  () =>
    Effect.gen(function* () {
      const embed = createDiscordEmbed({
        title: "</script> New guide",
        description: "Read the latest guide",
        url: "https://example.com/guide",
        links: [{ label: "Installation", url: "https://example.com/install" }],
        images: ["https://example.com/image.png"],
      });
      assert.ok(embed);
      const json = serializeDiscordEmbed(embed);
      assert.ok(json);
      assert.ok(!json.includes("<"));
      const payload = yield* decodePayload(json);
      assert.match(
        payload.component.components[0]?.content ?? "",
        /New guide/u,
      );
      assert.equal(
        payload.component.components.at(-1)?.components?.[1]?.url,
        "https://example.com/install",
      );
      const card = createDiscordEmbed({
        title: "🌍".repeat(200),
        description: "🌍</script>".repeat(1000),
        url: "https://example.com",
        images: [`https://example.com/${"x".repeat(1900)}`],
      });
      assert.ok(card);
      const large = serializeDiscordEmbed(card);
      assert.ok(large);
      assert.ok(new TextEncoder().encode(large).byteLength <= 3000);
    }),
);

effectTest("omits unsupported URLs instead of creating unsafe buttons", () =>
  Effect.gen(function* () {
    assert.equal(
      // oxlint-disable-next-line eslint/no-script-url -- Verify that embeds reject script URLs.
      createDiscordEmbed({ title: "Bad", url: "javascript:alert(1)" }),
      undefined,
    );
    const embed = createDiscordEmbed({
      title: "Good",
      url: "https://example.com",
      links: [{ label: "Bad", url: "file:///tmp/data" }],
    });
    assert.ok(embed);
    const payload = yield* decodePayload(serializeDiscordEmbed(embed));
    assert.equal(payload.component.components.at(-1)?.components?.length, 1);
  }),
);

effectTest("keeps the title link whole when the page URL has parentheses", () =>
  Effect.gen(function* () {
    const card = createDiscordEmbed({
      title: "Guide",
      url: "https://example.com/docs/skin_(slim)",
    });
    assert.ok(card);
    const payload = yield* decodePayload(serializeDiscordEmbed(card));
    assert.equal(
      payload.component.components[0]?.content,
      "## [Guide](https://example.com/docs/skin_%28slim%29)",
    );
  }),
);
