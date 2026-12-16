import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit, Fiber, FiberSet, Latch, Result } from "effect";
import type { HttpClient } from "effect/http";
import { fakeFetchLayer, type HttpFetch, never, withFetch } from "@/test/fakes";
import { readTestBody, toPromise, effectTest } from "@/tests/effect-test";
import { createTemplate, exportSkinPng } from "./skin-document";
import { encodePng } from "./png";
import {
  loadTextureEffect,
  loadTexturePreviewEffect,
  parseTextureReference,
} from "./skin-texture";

const hash = "26c156a5a28ba3647b3de3b5bfec4d399670b1f063d6526ba201c2be01b60df5";

test("texture hashes and Mojang texture URLs are accepted and use HTTPS", () => {
  const expected = `https://textures.minecraft.net/texture/${hash}`;
  const accepted = Result.succeed({ hash, url: expected });
  assert.deepEqual(parseTextureReference(hash), accepted);
  assert.deepEqual(parseTextureReference(` ${hash.toUpperCase()} `), accepted);
  assert.deepEqual(
    parseTextureReference(`http://textures.minecraft.net/texture/${hash}`),
    accepted,
  );
  assert.deepEqual(parseTextureReference(expected), accepted);
});

test("other hosts, ports, credentials, and paths are rejected", () => {
  for (const input of [
    `https://s.namemc.com/i/${hash}.png`,
    `https://textures.minecraft.net.example.com/texture/${hash}`,
    `https://textures.minecraft.net:8443/texture/${hash}`,
    `https://user@textures.minecraft.net/texture/${hash}`,
    `https://textures.minecraft.net/other/${hash}`,
    `https://textures.minecraft.net/texture/${hash}?redirect=1`,
    // oxlint-disable-next-line eslint/no-script-url -- Verify that texture imports reject script URLs.
    `javascript:alert(1)`,
    "steve",
  ]) {
    const result = parseTextureReference(input);
    assert.ok(Result.isFailure(result), input);
    assert.equal(result.failure._tag, "TextureImportError", input);
  }
});

/** Wait for the next timer turn of the event loop. Bun runs a 0 ms timer after 1 ms. */
const nextTask = Effect.sleep(1);

const run = <A, E>(
  program: Effect.Effect<A, E, HttpClient.HttpClient>,
  fetch: HttpFetch,
) => program.pipe(withFetch({ fetch }), Effect.exit);

effectTest(
  "a texture downloads without credentials or redirects and opens locally",
  () =>
    Effect.gen(function* () {
      const png = yield* exportSkinPng(createTemplate("slim").pixels);
      let request: { url: string; init?: RequestInit | undefined } | undefined;
      const exit = yield* run(loadTextureEffect(hash), (url, init) => {
        request = {
          url: url instanceof Request ? url.url : url.toString(),
          init,
        };
        return Promise.resolve(
          new Response(png, {
            headers: { "content-type": "image/png" },
          }),
        );
      });
      assert.ok(Exit.isSuccess(exit));
      assert.equal(exit.value.hash, hash);
      assert.equal(exit.value.document.variant, "slim");
      assert.equal(
        request?.url,
        `https://textures.minecraft.net/texture/${hash}`,
      );
      assert.equal(request.init?.redirect, "error");
      assert.equal(request.init.credentials, "omit");
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "rejected hosts never reach the network and missing textures explain why",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const other = yield* run(
        loadTextureEffect("https://example.com/skin.png"),
        () => {
          calls++;
          return Promise.resolve(new Response());
        },
      );
      assert.ok(Exit.isFailure(other));
      assert.equal(calls, 0);
      const missing = yield* run(loadTextureEffect(hash), () =>
        Promise.resolve(new Response("", { status: 404 })),
      );
      assert.ok(Exit.isFailure(missing));
      assert.match(String(missing.cause), /No texture exists/u);
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "cancelling a texture read aborts the request",
  () =>
    Effect.gen(function* () {
      let signal: AbortSignal | null | undefined;
      const ready = yield* Latch.make();
      const submit = yield* FiberSet.makeRuntime();
      const pending = yield* Effect.forkChild(
        loadTextureEffect(hash).pipe(
          withFetch({
            fetch: (_url, init) => {
              signal = init?.signal;
              submit(ready.open);
              return never();
            },
          }),
        ),
        { startImmediately: true },
      );
      yield* ready.await;
      yield* Fiber.interrupt(pending);
      const exit = yield* Fiber.await(pending);
      assert.ok(Exit.isFailure(exit));
      assert.equal(signal?.aborted, true);
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "previews return the downloaded PNG after a header check",
  () =>
    Effect.gen(function* () {
      const png = yield* exportSkinPng(createTemplate("classic").pixels);
      const exit = yield* run(loadTexturePreviewEffect(hash), () =>
        Promise.resolve(new Response(png)),
      );
      assert.ok(Exit.isSuccess(exit));
      assert.equal(exit.value.type, "image/png");
      const buffer = yield* readTestBody(() => exit.value.arrayBuffer());
      assert.deepEqual(new Uint8Array(buffer), png);
      for (const body of [
        new TextEncoder().encode("<html>not a png</html>"),
        yield* encodePng(new Uint8ClampedArray(16 * 16 * 4), 16, 16),
      ]) {
        const rejected = yield* run(loadTexturePreviewEffect(hash), () =>
          Promise.resolve(new Response(body)),
        );
        assert.ok(Exit.isFailure(rejected));
      }
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "preview downloads run at most six at a time",
  () =>
    Effect.gen(function* () {
      const png = yield* exportSkinPng(createTemplate("classic").pixels);
      let active = 0;
      let peak = 0;
      const release: Latch.Latch[] = [];
      const fetch: HttpFetch = () =>
        toPromise(
          Effect.gen(function* () {
            active++;
            peak = Math.max(peak, active);
            const gate = yield* Latch.make();
            release.push(gate);
            yield* gate.await;
            active--;
            return new Response(png);
          }),
        );
      const pending = yield* Effect.forkChild(
        Effect.all(
          Array.from({ length: 10 }, () =>
            run(loadTexturePreviewEffect(hash), fetch),
          ),
          { concurrency: "unbounded" },
        ),
        { startImmediately: true },
      );
      while (release.length < 6) yield* nextTask;
      yield* Effect.sleep(10);
      assert.equal(peak, 6);
      // A slot can be idle before the next queued request starts.
      for (let index = 0; index < 10; index++) {
        while (release.length <= index) yield* nextTask;
        const gate = release[index];
        assert.ok(gate);
        yield* gate.open;
      }
      const exits = yield* Fiber.join(pending);
      assert.ok(exits.every((exit) => Exit.isSuccess(exit)));
      assert.equal(peak, 6);
    }),
  { layer: fakeFetchLayer },
);
