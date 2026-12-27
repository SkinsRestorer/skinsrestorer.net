# skinsrestorer.net
The SkinsRestorer website and documentation use TanStack Start, Vite, and Fumadocs.

## Development

Use the Bun version in `package.json` and Node.js 22.18 or later.
Run `bun install --frozen-lockfile`, then `bun run dev`.
Run `bun run build` to build the site for Cloudflare Workers.
Run `bun run preview` to serve the production build locally.
With the preview running, run `bun run test:site` to test production routes and endpoints.

File routes live in `src/routes`. TanStack generates `src/routeTree.gen.ts`.
`src/lib/docs-collection.ts` defines the docs collection with the Fumadocs MDX macro API, so it needs no generated files.
`bun install` generates the route tree. Run `bun run typecheck` to regenerate it and check the types with `tsrs`.

## Checks and tests

- `bun run check` runs oxlint, Knip, the formatter check, and the translation and documentation checks.
  Oxlint uses type-aware rules with `typeCheck`, so it also reports TypeScript errors.
  It needs the Worker types from `bun run cf-typegen`.
- `bun run test` runs the Bun unit tests. Tests run without a DOM by default.
  A `.dom.test.tsx` file calls `registerDom()` from `src/test/dom.ts` to get happy-dom globals.
  Read [the contribution guide](CONTRIBUTING.md#test-focus-and-interaction) for details.
- `bun run docs:java` compiles the documented plugin with Maven. Check that `mvn -version` reports JDK 25 or newer. The plugin targets Java 21, but the compiler must read the Java 25 classes in the SkinsRestorer API.

GitHub Actions runs the tests, Worker type generation, `check`, `docs:java`, the build, the deployment dry run, and the production-route tests.
CI does not run `bun run typecheck`, because lint already reports compiler errors.
Lefthook runs lint and format on commit, and the checks and tests on push.

Public configuration uses the `VITE_` variables in `.env`.
Cloudflare build overrides must use the same names. These values are included in browser code.
Keep private keys in variables without the `VITE_` prefix.

## Deployment

The project uses the Cloudflare Vite plugin and `cf` CLI.
`cloudflare.config.ts` defines the `skinsrestorer-website` Worker, Node.js compatibility, logs, and traces.
Builds write the deployable Worker and static assets to `.cloudflare/output/v1`.

Cloudflare serves matching static assets before invoking the Worker.
Prerendered pages keep their complete HTML, while server functions and public endpoints remain available through the Worker.
`public/_headers` supplies security headers for static files. Worker middleware supplies them for dynamic responses and redirects.

Run `bun run build`, then `bun run deploy:check` to validate deployment without uploading anything.
Run `bunx cf auth login` to sign in and `bun run deploy` to build and deploy the Worker.
The configuration selects the existing SkinsRestorer Cloudflare account.
Set `CLOUDFLARE_ACCOUNT_ID` to override it for another account.
The Worker serves `skinsrestorer.net` and `www.skinsrestorer.net` as custom domains.

GitHub Actions deploys pushes to `main` after the build, checks, and production-route tests pass.
It uses `bunx cf deploy --prebuilt --mode production`, then tests the public site.
The `CLOUDFLARE_API_TOKEN` repository secret grants Worker deployment access in the SkinsRestorer account and route access for this zone.
Cloudflare's GitHub app is not connected to this organization, so deployments run in GitHub Actions instead of Workers Builds.

`bun run cf-typegen` generates Worker types in `.cloudflare/types/index.d.ts`.
The typecheck command runs this step automatically.

## Source map uploads

Production builds upload source maps to SkinsRestorer's EU PostHog project (`101544`).
Use a separate personal API key with error tracking write and organization read access.
Set the `POSTHOG_PERSONAL_API_KEY` GitHub Actions secret to upload maps from builds on `main`.
The PostHog Rollup plugin uploads browser source maps and removes uploaded maps.
It uses GitHub's `GITHUB_SHA` or the current Git commit as the release version.
The private key stays in the build environment. Do not use a `VITE_` prefix for it.
Local and pull-request builds skip uploads when the key is absent.

## Analytics coverage

Keep automatic click capture and page exit events off. The site samples Web Vitals and library selections on 10% of page loads. Those events carry `sample_rate: 0.1`. Use the other actions for upload, generation, copy and download counts. A selection count cannot serve as the denominator for those actions.

Check the PostHog usage period and the project time zone before comparing days. Compare daily `$pageview` counts with page requests in Cloudflare. A gap in PostHog while the site still serves requests means coverage is incomplete. Exclude that day and check ingestion before drawing conclusions about a change.

To forecast the next period, count the events from seven complete days. Divide by seven and multiply by the number of days in the next period. Include headroom for traffic spikes. After a reset, check a consented test upload from page view through generation and result copy.

## Recover a Studio upload

If a provider accepts a job, use **Check status** to retrieve it. **Upload again** starts a separate job. **Retry without cape** keeps the original selection and creates a plain command. The status check uses the route of the accepted upload. The proxy never receives a visitor’s API key.

The fixture in `src/test/fixtures/job-timeout.json` matches `tests/fixtures/job-timeout.json` in Axolotl. Keep both tests in sync when changing the contract. The browser keeps the provider job ID in memory only.

For `skin_command_generated`, compare `requested_cape` with `cape` and group by `route`, `operation`, `outcome` and `failure_kind`. Count a requested cape followed by a plain command as a fallback. Join `skin_result_copy_completed` on `request_id` to measure successful copies. This random ID belongs to one design and changes on a new submission with different inputs. Never send provider IDs or messages in these events.

## Skin editor privacy

Studio, Upload, and Generator share a local skin library and editor. The retired `/editor` route redirects to Studio. Gallery browsing reads the official catalog from `cool-skins.skinsrestorer.net` and images from `textures.minecraft.net`; it does not save gallery entries until the user chooses to keep or edit a copy. Kept skins and editor drafts live in the `skinsrestorer-skins` IndexedDB database (`src/lib/skin-library.ts`). The editor work surface, the skin lists, and skin names carry the `ph-no-capture` class, so PostHog autocapture and session replay skip them. Library events record only the action kind. `src/lib/analytics.ts` also removes `texture` and `handoff` values from event URLs.
Keep canvas recording off in the PostHog replay configuration. A project owner can turn it on without a code change, and the editor privacy text would then be wrong.

## Documentation

Read [the documentation maintenance guide](documentation/README.md) for the source
inventory, writing conventions, release workflow, and validation commands.

## Contributing and support

Read [the contribution guide](CONTRIBUTING.md) for development and review.
Use [the support guide](SUPPORT.md) for questions and issue routing.

## Translations

English uses the existing URLs. Russian, Spanish, and Brazilian Portuguese use `/ru`, `/es`, and `/pt-BR` prefixes.
The URL sets the language on the server and in the browser. The language control keeps the current page, query parameters, and section.
Legal pages remain in English.

Shared UI messages live in `src/lib/messages`. Use stable keys such as `studio.title`, with English text in `en.json`.
Add each key to `ru.json`, `es.json`, and `pt-BR.json`. Keep the interpolation parameters the same in every catalog.
Use `t("studio.title")` in components and `translate(locale, "studio.title")` outside React. Keep keys unchanged when wording changes.
Use `message(key, values)` for stored status messages and `messageFields(key, values)` for application errors.
Render external error details with `t.error(error)`. Render status descriptors with `t.message(value)`. Plain strings in these paths remain unchanged.
Page metadata uses `titleKey` and `descriptionKey` for translated UI text. Documentation titles and descriptions stay in their content files.
Run `bun run i18n:check` to find missing keys or interpolation parameters.
Translate a documentation page beside its English file, for example `skin-upload.ru.mdx`. Keep command syntax, configuration keys, and section anchors unchanged.
Fumadocs uses English when a translation is missing. The page marks English content with `lang="en"` and points its canonical URL to the English page.
Only actual translations enter the sitemap and language alternatives. Each group includes the English URL as `x-default`.

Run `bun run check`, `bun run typecheck`, and `bun run build` after adding translations. With the production preview running, run `bun run test:site`.
