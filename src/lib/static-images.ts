import { Record as Rec } from "effect";

export interface StaticImageMetadata {
  width: number;
  height: number;
  background?: string | undefined;
  variants?: { width: number; src: string }[] | undefined;
}

export type StaticImageManifest = Record<string, StaticImageMetadata>;

function selectVariant(
  variants: NonNullable<StaticImageMetadata["variants"]>,
  width: number,
) {
  return variants.find((variant) => variant.width >= width) ?? variants.at(-1);
}

export function getStaticImageWidths(
  image: StaticImageMetadata,
  requested?: number[],
) {
  const variants = image.variants;
  if (!variants?.length) return [];
  return [
    ...new Set(
      (requested ?? variants.map((variant) => variant.width)).flatMap(
        (width) => selectVariant(variants, width)?.width ?? [],
      ),
    ),
  ];
}

export function getStaticImage(
  manifest: StaticImageManifest,
  src: string,
): StaticImageMetadata | undefined {
  if (!src.startsWith("/") || src.startsWith("//") || !Rec.has(manifest, src)) {
    return undefined;
  }
  return manifest[src];
}

export function createStaticImageTransformer(manifest: StaticImageManifest) {
  return (src: string | URL, operations: { width?: number }) => {
    const source = src.toString();
    const image = getStaticImage(manifest, source);
    if (!image?.variants) return source;
    const width = operations.width ?? image.width;
    return selectVariant(image.variants, width)?.src ?? source;
  };
}
