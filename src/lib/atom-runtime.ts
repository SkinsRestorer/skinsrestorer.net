import { Layer } from "effect";
import type { HttpClient } from "effect/http";
import { Atom } from "effect/reactivity";
import { httpClientLayer } from "./effect-http";
import { type SkinImages, skinImagesLayer } from "./skin";

/**
 * The shared Effect runtime for React code and browser stores. Atoms built
 * with `appRuntime.fn` or `appRuntime.atom` run their effects here, with the
 * page's `HttpClient` and `SkinImages`, so components never run effects
 * themselves. Tests replace the layer with
 * `initialValues: [[appRuntime.layer, layer]]`.
 */
export const appRuntime = Atom.runtime(
  Layer.mergeAll(httpClientLayer, skinImagesLayer),
);

/** The services every `appRuntime` effect can use. */
export type AppServices = HttpClient.HttpClient | SkinImages;
