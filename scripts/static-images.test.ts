import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { Effect, Layer, Record, Schema } from "effect";
import { Digest } from "effect/crypto";
import sharp from "sharp";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toolFilesLayer } from "./lib/runtime";
import { generateStaticImages } from "./lib/static-images";
import { effectTest } from "@/tests/effect-test";
import {
  createStaticImageTransformer,
  getStaticImage,
  getStaticImageWidths,
  type StaticImageManifest,
} from "../src/lib/static-images";
import { Image } from "../src/components/image";
import { required } from "../src/lib/utils";
import imageMetadata from "../src/lib/image-metadata.json" with { type: "json" };

const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        width: Schema.Finite,
        height: Schema.Finite,
        background: Schema.optional(Schema.String),
        variants: Schema.Struct({
          width: Schema.Finite,
          src: Schema.String,
        }).pipe(Schema.Array, Schema.mutable, Schema.optional),
      }),
    ),
  ),
);

effectTest(
  "generate static variants, reserve oriented dimensions, and preserve special images",
  () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "static-images-"))),
        (path) =>
          Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const publicDirectory = join(directory, "public");
      const metadataFile = join(directory, "images.json");
      yield* Effect.promise(() => mkdir(publicDirectory));
      const opaque = yield* Effect.promise(() =>
        sharp({
          create: {
            width: 120,
            height: 80,
            channels: 3,
            background: "#286db8",
          },
        })
          .png()
          .toBuffer(),
      );
      const transparent = yield* Effect.promise(() =>
        sharp({
          create: {
            width: 64,
            height: 32,
            channels: 4,
            background: { r: 20, g: 60, b: 90, alpha: 0.5 },
          },
        })
          .png()
          .toBuffer(),
      );
      const rotated = yield* Effect.promise(() =>
        sharp(opaque).jpeg().withMetadata({ orientation: 6 }).toBuffer(),
      );
      const frames = Buffer.concat([
        Buffer.alloc(8 * 8 * 3, 0),
        Buffer.alloc(8 * 8 * 3, 255),
      ]);
      const animated = yield* Effect.promise(() =>
        sharp(frames, {
          raw: { width: 8, height: 16, channels: 3, pageHeight: 8 },
        })
          .webp({ loop: 0, delay: [100, 100] })
          .toBuffer(),
      );
      const metadata2 = yield* Effect.promise(() => sharp(animated).metadata());
      assert.equal(metadata2.pages, 2);
      yield* Effect.promise(() =>
        Promise.all([
          writeFile(join(publicDirectory, "photo sample.png"), opaque),
          writeFile(join(publicDirectory, "transparent.png"), transparent),
          writeFile(join(publicDirectory, "rotated.jpg"), rotated),
          writeFile(join(publicDirectory, "skin.png"), opaque),
          writeFile(join(publicDirectory, "animated.webp"), animated),
          writeFile(
            join(publicDirectory, "vector.svg"),
            '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"/>',
          ),
        ]),
      );
      const run = () =>
        generateStaticImages({
          publicDirectory: pathToFileURL(`${publicDirectory}/`),
          metadataFile: pathToFileURL(metadataFile),
          preserveSources: ["/skin.png"],
        });
      yield* run();
      const contents = yield* Effect.promise(() =>
        readFile(metadataFile, "utf8"),
      );
      const manifest = decodeManifest(contents);
      const photo = required(manifest["/photo sample.png"], "photo metadata");
      assert.match(photo.background ?? "", /^data:image\/bmp;base64,/u);
      assert.equal(manifest["/transparent.png"]?.background, undefined);
      const alphaVariant = manifest["/transparent.png"]?.variants?.[0];
      assert.ok(alphaVariant);
      const stats = yield* Effect.promise(() =>
        sharp(join(publicDirectory, alphaVariant.src)).stats(),
      );
      assert.equal(stats.isOpaque, false);
      assert.deepEqual(
        [manifest["/rotated.jpg"]?.width, manifest["/rotated.jpg"]?.height],
        [80, 120],
      );
      for (const src of ["/vector.svg", "/animated.webp", "/skin.png"]) {
        assert.equal(manifest[src]?.variants, undefined, src);
        assert.equal(manifest[src]?.background, undefined, src);
      }
      for (const metadata of Record.values(manifest)) {
        for (const variant of metadata.variants ?? []) {
          const actual = yield* Effect.promise(() =>
            sharp(join(publicDirectory, variant.src)).metadata(),
          );
          assert.equal(actual.width, variant.width);
          assert.ok(variant.width <= metadata.width);
          assert.ok(
            Math.abs(
              actual.height / variant.width - metadata.height / metadata.width,
            ) <=
              1 / variant.width,
          );
        }
      }
      const transform = createStaticImageTransformer(manifest);
      const selectedWidths = getStaticImageWidths(photo, [32, 48, 64, 2000]);
      assert.deepEqual(selectedWidths, [48, 96, 120]);
      for (const width of selectedWidths) {
        const actual = yield* Effect.promise(() =>
          sharp(
            join(publicDirectory, transform("/photo sample.png", { width })),
          ).metadata(),
        );
        assert.equal(actual.width, width);
      }
      const firstManifest = yield* Effect.promise(() =>
        readFile(metadataFile, "utf8"),
      );
      yield* Effect.promise(() =>
        writeFile(join(publicDirectory, "_images", "obsolete.webp"), opaque),
      );
      yield* run();
      const contents2 = yield* Effect.promise(() =>
        readFile(metadataFile, "utf8"),
      );
      assert.equal(contents2, firstManifest);
      const entries = yield* Effect.promise(() =>
        readdir(join(publicDirectory, "_images")),
      );
      assert.ok(!entries.includes("obsolete.webp"));
      yield* Effect.promise(() =>
        writeFile(join(publicDirectory, "photo sample.png"), transparent),
      );
      yield* run();
      const contents3 = yield* Effect.promise(() =>
        readFile(metadataFile, "utf8"),
      );
      const changed = decodeManifest(contents3);
      assert.notEqual(
        changed["/photo sample.png"]?.variants?.[0]?.src,
        photo.variants?.[0]?.src,
      );
      const entries2 = yield* Effect.promise(() =>
        readdir(join(publicDirectory, "_images")),
      );
      assert.ok(
        !entries2.includes(
          required(
            photo.variants?.[0]?.src.split("/").pop(),
            "photo variant file name",
          ),
        ),
      );
      for (const src of [
        "https://example.com/photo.png",
        "//example.com/photo.png",
        "blob:local-photo",
        "/missing.png",
        "/photo sample.png?version=1",
      ]) {
        assert.equal(getStaticImage(manifest, src), undefined);
        assert.equal(transform(src, { width: 48 }), src);
      }
    }),
  { layer: Layer.mergeAll(Digest.layerWebCrypto, toolFilesLayer) },
);

void test("render static placeholders and responsive URLs while preserving remote and opt-out sources", () => {
  const images: StaticImageManifest = imageMetadata;
  const entry = Record.toEntries(images).find(
    ([, image]) => image.background && image.variants?.length,
  );
  assert.ok(entry, "an opaque static asset has generated metadata");
  const [src, image] = entry;
  const html = renderToStaticMarkup(
    createElement(Image, { src, alt: "Static sample", width: 96 }),
  );
  assert.match(html, /srcSet="\/_images\//u);
  assert.match(html, /background-image:url\(/u);
  assert.match(html, /aspect-ratio:/u);
  assert.ok(!html.includes("/cdn-cgi/image/"));
  for (const [source, extra] of [
    [src, { unoptimized: true }],
    [src, { className: "[image-rendering:pixelated]" }],
    ["https://example.com/avatar.png", {}],
  ] as const) {
    const markup = renderToStaticMarkup(
      createElement(Image, {
        src: source,
        alt: "Original",
        width: 48,
        height: 48,
        ...extra,
      }),
    );
    assert.ok(markup.includes(`src="${source}"`));
    assert.ok(!markup.includes("srcSet="));
    assert.ok(!markup.includes("background-image:"));
  }
  assert.ok(image.width > 0);
});
