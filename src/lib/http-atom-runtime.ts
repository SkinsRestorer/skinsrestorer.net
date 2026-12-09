import { Atom } from "effect/reactivity";
import { httpClientLayer } from "./effect-http";

/** Atoms that read over HTTP get their `HttpClient` from this runtime. */
export const httpAtomRuntime = Atom.runtime(httpClientLayer);
