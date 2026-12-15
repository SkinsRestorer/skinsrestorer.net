import { Effect, Result, Schema } from "effect";
import { readTestBody, effectTest } from "@/tests/effect-test";
import assert from "node:assert/strict";
import { decodePng, encodePng, encodePngSync, readPngSize } from "./png";

const any = () => Effect.void;

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class SizeRejected extends Schema.TaggedError<
  SizeRejected,
  { readonly brand: unique symbol }
>()("SizeRejected", { width: Schema.Finite, height: Schema.Finite }) {}

effectTest("encoded PNGs decode to the same straight RGBA bytes", () =>
  Effect.gen(function* () {
    const pixels = new Uint8ClampedArray(64 * 64 * 4);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 37 + 11) % 256;
    // Color under zero alpha and partial alpha are both kept.
    pixels.set([200, 100, 50, 0], 0);
    pixels.set([13, 77, 201, 1], 4);
    const png = yield* encodePng(pixels, 64, 64);
    const decoded = yield* decodePng(png, any);
    assert.equal(decoded.width, 64);
    assert.equal(decoded.height, 64);
    assert.deepEqual(decoded.pixels, pixels);
  }),
);

effectTest(
  "uncompressed PNGs, including multi-block data, decode to the same bytes",
  () =>
    Effect.gen(function* () {
      for (const [width, height] of [
        [64, 64],
        [128, 160],
      ] as const) {
        const pixels = new Uint8ClampedArray(width * height * 4);
        for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 13) % 251;
        const png = yield* Effect.fromResult(
          encodePngSync(pixels, width, height),
        );
        const decoded = yield* decodePng(png, any);
        assert.deepEqual(decoded.pixels, pixels);
      }
    }),
);

effectTest("the size check runs before image data is inflated", () =>
  Effect.gen(function* () {
    const png = yield* encodePng(
      new Uint8ClampedArray(128 * 128 * 4),
      128,
      128,
    );
    const rejected = yield* Effect.flip(
      decodePng(png, (width, height) =>
        Effect.fail(SizeRejected.make({ width, height })),
      ),
    );
    assert.ok(Schema.is(SizeRejected)(rejected));
    const { _tag, width, height } = rejected;
    assert.deepEqual(
      { _tag, width, height },
      { _tag: "SizeRejected", width: 128, height: 128 },
    );
  }),
);

effectTest("damaged and non-PNG input is rejected", () =>
  Effect.gen(function* () {
    const png = yield* encodePng(new Uint8ClampedArray(4 * 4 * 4), 4, 4);
    const broken = png.slice();
    broken[40] = (broken[40] ?? 0) ^ 0xff;
    const error = yield* Effect.flip(decodePng(broken, any));
    assert.match(String(error), /damaged/u);
    const error2 = yield* Effect.flip(
      decodePng(new Uint8Array([1, 2, 3]), any),
    );
    assert.match(String(error2), /not a PNG/u);
    const error3 = yield* Effect.flip(decodePng(png.slice(0, 30), any));
    assert.match(String(error3), /incomplete/u);
  }),
);

// Build other PNG color types to check the decoder against known pixels.
const table = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc(bytes: Uint8Array) {
  let c = 0xff_ff_ff_ff;
  for (const b of bytes) c = (table[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xff_ff_ff_ff) >>> 0;
}
function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
  return out;
}
function build(
  width: number,
  height: number,
  depth: number,
  colorType: number,
  raw: number[],
  extra: Uint8Array[] = [],
  interlace = 0,
) {
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, width);
  new DataView(header.buffer).setUint32(4, height);
  header[8] = depth;
  header[9] = colorType;
  header[12] = interlace;
  return readTestBody(() =>
    new Response(
      new Blob([new Uint8Array(raw)])
        .stream()
        .pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer(),
  ).pipe(
    Effect.map((deflated) => {
      const parts = [
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk("IHDR", header),
        ...extra,
        chunk("IDAT", new Uint8Array(deflated)),
        chunk("IEND", new Uint8Array()),
      ];
      return new Uint8Array(parts.flatMap((p) => Array.from(p)));
    }),
  );
}

effectTest("palette images with transparency decode to RGBA", () =>
  Effect.gen(function* () {
    const palette = chunk("PLTE", new Uint8Array([255, 0, 0, 0, 255, 0]));
    const alpha = chunk("tRNS", new Uint8Array([0]));
    // 2-bit indexes: row 0 = [1, 0], row 1 = [0, 1].
    const png = yield* build(
      2,
      2,
      2,
      3,
      [0, 0b0100_0000, 0, 0b0001_0000],
      [palette, alpha],
    );
    const { pixels } = yield* decodePng(png, any);
    assert.deepEqual(
      [...pixels],
      [0, 255, 0, 255, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0, 255],
    );
  }),
);

// 2×4 RGB image. Every row decodes to [10,20,30] and [40,50,60].
const average = (left: number, up: number, value: number) =>
  value - ((left + up) >> 1);

effectTest(
  "RGB rows with Sub, Up, Average and Paeth filters decode exactly",
  () =>
    Effect.gen(function* () {
      const raw = [
        [1, 10, 20, 30, 30, 30, 30], // Sub: second pixel adds the left pixel
        [2, 0, 0, 0, 0, 0, 0], // Up: copies the row above
        [
          3,
          average(0, 10, 10),
          average(0, 20, 20),
          average(0, 30, 30),
          average(10, 40, 40),
          average(20, 50, 50),
          average(30, 60, 60),
        ],
        [4, 0, 0, 0, 0, 0, 0], // Paeth: predicts the pixel above here
      ].flat();
      const png = yield* build(2, 4, 8, 2, raw);
      const { pixels } = yield* decodePng(png, any);
      for (let y = 0; y < 4; y++)
        assert.deepEqual(
          [...pixels.subarray(y * 8, y * 8 + 8)],
          [10, 20, 30, 255, 40, 50, 60, 255],
          `row ${y}`,
        );
    }),
);

const rgba = <E>(png: Effect.Effect<Uint8Array, E>) =>
  png.pipe(
    Effect.flatMap((bytes) => decodePng(bytes, any)),
    Effect.map(({ pixels }) => [...pixels]),
  );

effectTest("1-bit grayscale scales each sample to the full byte range", () =>
  Effect.gen(function* () {
    // Row 0 = [1, 0, 1].
    const pixels = yield* rgba(build(3, 1, 1, 0, [0, 0b1010_0000]));
    assert.deepEqual(
      pixels,
      [255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255],
    );
  }),
);

effectTest(
  "16-bit grayscale keeps the high byte and matches tRNS on all 16 bits",
  () =>
    Effect.gen(function* () {
      const transparent = chunk("tRNS", new Uint8Array([0x12, 0x34]));
      const png = build(
        3,
        1,
        16,
        0,
        [0, 0x12, 0x34, 0x12, 0xff, 0xab, 0xcd],
        [transparent],
      );
      const pixels = yield* rgba(png);
      assert.deepEqual(
        pixels,
        [0x12, 0x12, 0x12, 0, 0x12, 0x12, 0x12, 255, 0xab, 0xab, 0xab, 255],
      );
    }),
);

effectTest(
  "16-bit gray with alpha and 16-bit RGB with tRNS decode to 8-bit RGBA",
  () =>
    Effect.gen(function* () {
      const pixels = yield* rgba(
        build(1, 1, 16, 4, [0, 0x80, 0x01, 0x40, 0x02]),
      );
      assert.deepEqual(pixels, [0x80, 0x80, 0x80, 0x40]);
      const transparent = chunk(
        "tRNS",
        new Uint8Array([0x00, 0x10, 0x00, 0x20, 0x00, 0x30]),
      );
      const png = build(
        2,
        1,
        16,
        2,
        [
          0, 0x00, 0x10, 0x00, 0x20, 0x00, 0x30, 0x00, 0x10, 0x00, 0x20, 0x00,
          0x31,
        ],
        [transparent],
      );
      const pixels2 = yield* rgba(png);
      assert.deepEqual(pixels2, [0, 0, 0, 0, 0, 0, 0, 255]);
    }),
);

effectTest("8-bit RGB with tRNS makes only the matching color clear", () =>
  Effect.gen(function* () {
    const transparent = chunk("tRNS", new Uint8Array([0, 1, 0, 2, 0, 3]));
    const png = build(2, 1, 8, 2, [0, 1, 2, 3, 1, 2, 4], [transparent]);
    const pixels = yield* rgba(png);
    assert.deepEqual(pixels, [1, 2, 3, 0, 1, 2, 4, 255]);
  }),
);

// 3×3 grayscale where pixel (x, y) has the value 10 * (y * 3 + x).
const v = (x: number, y: number) => 10 * (y * 3 + x);

effectTest("Adam7 interlaced images place every pass at its pixels", () =>
  Effect.gen(function* () {
    const raw = [
      [0, v(0, 0)], // pass 1
      [0, v(2, 0)], // pass 4; passes 2 and 3 are empty
      [0, v(0, 2), v(2, 2)], // pass 5
      [0, v(1, 0)], // pass 6, two rows
      [0, v(1, 2)],
      [0, v(0, 1), v(1, 1), v(2, 1)], // pass 7
    ].flat();
    const pixels = yield* rgba(build(3, 3, 8, 0, raw, [], 1));
    for (let y = 0; y < 3; y++)
      for (let x = 0; x < 3; x++) {
        const at = (y * 3 + x) * 4;
        assert.deepEqual(
          pixels.slice(at, at + 4),
          [v(x, y), v(x, y), v(x, y), 255],
          `pixel ${x},${y}`,
        );
      }
  }),
);

effectTest("short image data and unknown row filters are rejected", () =>
  Effect.gen(function* () {
    const png = yield* build(2, 2, 8, 0, [0, 1, 2]);
    const error = yield* Effect.flip(decodePng(png, any));
    assert.equal(error.name, "PngError");
    const png2 = yield* build(1, 1, 8, 0, [5, 1]);
    const error2 = yield* Effect.flip(decodePng(png2, any));
    assert.equal(error2.name, "PngError");
    const png3 = yield* build(1, 1, 8, 3, [0, 0]);
    const error3 = yield* Effect.flip(decodePng(png3, any));
    assert.match(String(error3), /palette/iu);
  }),
);

effectTest("size reads and sync encoding report bad input as PngError", () =>
  Effect.gen(function* () {
    const png = yield* encodePng(new Uint8ClampedArray(64 * 32 * 4), 64, 32);
    assert.deepEqual(
      readPngSize(png),
      Result.succeed({ width: 64, height: 32 }),
    );
    const notPng = readPngSize(new Uint8Array(40));
    assert.ok(Result.isFailure(notPng));
    assert.equal(notPng.failure.messageKey, "png.notPng");
    const short = encodePngSync(new Uint8ClampedArray(3), 1, 1);
    assert.ok(Result.isFailure(short));
    assert.equal(short.failure.messageKey, "png.bufferSize");
  }),
);
