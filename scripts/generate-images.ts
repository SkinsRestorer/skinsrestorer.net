import { Console } from "effect";
import { runTool } from "./lib/runtime";
import { generateStaticImages } from "./lib/static-images";

runTool(
  generateStaticImages({
    publicDirectory: new URL("../public/", import.meta.url),
    metadataFile: new URL("../src/lib/image-metadata.json", import.meta.url),
    preserveSources: [
      "/skinsrestorer-skin.png",
      "/skinsrestorer-character.png",
    ],
  }),
  (result) =>
    Console.log(
      `Generated ${result.variants} static image variants for ${result.images} images.`,
    ),
);
