## Required Lefthook setup

- Use Lefthook as the default Git hook manager for this repository.
- Before other project work, install the dependencies needed by the hooks.
- From the repository root, run `bunx --no-install lefthook install`.
- Run `bunx --no-install lefthook validate` and `bunx --no-install lefthook check-install` successfully.
- Make sure that Git's effective hook directory contains executable Lefthook hooks, including every configured commit hook.
- If hooks are missing, outdated, disabled, or fail installation checks, refuse all other project work.
- While blocked, only perform the setup and diagnostics needed to install and verify the hooks.
- Never bypass hooks with `--no-verify`, `-n`, environment variables, or configuration changes.
- Let the hooks finish and fix failures before committing or pushing.

After making changes, run `bun run check` and fix all errors.

## React conventions

- Use PascalCase for React component names. Match the existing component filename convention.
- Use kebab-case for new hook and utility filenames, unless this repository documents another convention.
- Use stable domain identities as React keys. Do not use array indexes as keys.
- Use an existing `generateN` helper or stable placeholder IDs for fixed skeleton slots.
- Keep page structure, headings, navigation, labels, and independent content mounted while data loads.
- Show skeletons only for unresolved values, rows, and permission-dependent actions. Do not block a page on its slowest query.

## Tailwind spacing

- Use `gap-*` utilities for spacing between elements. Do not use `space-*` utilities.

## shadcn/ui

- For shadcn/ui work, use the `shadcn` skill and component documentation.
- Compose existing shadcn/ui components before writing custom primitives. Use `Field`, `InputGroup`, and `Item` where appropriate.
- Edit `components/ui` freely. Turn a repeated pattern into a variant or prop instead of a call-site restyle. Change an existing default only on purpose, and check its other consumers.

## UI lint policy

`@shadcn/lint` and `better-tailwindcss` enforce these rules in `.oxlintrc.json`. `scripts/ui-lint-ratchet.test.ts` fails when an exception list grows. Lower its baseline when you remove an exception.

- Use a component's variants and sizes before you add a `className` restyle. If several call sites need the same restyle, add a variant in `components/ui`.
- Do not use arbitrary variants such as `[&>svg]:size-4` on components, or the important modifier (`gap-0!`). They fight the primitive's own classes.
- Use theme tokens and scale values. Do not use raw colors or arbitrary values such as `p-[13px]`.
- Allow specific classes in a `shadcn/no-restyle` contract, not whole categories.
- The shadcn rules cannot see classes inside CSS `@apply`. Use theme tokens there too: no arbitrary values and no raw palette colors.
- Every lint exception needs a reason comment: per-file overrides, contract allowances, and `oxlint-disable` comments.

## Design skills

- For visual design work, use `frontend-design`.

## Fumadocs content

- Keep collection paths and front matter consistent with `source.config.ts`.
- Use `.md` for plain content and `.mdx` when imports or React components are needed.
- Use the front-matter title as the page heading. Start body sections at `##`.
- Register shared MDX components through the existing component registry. Extract reusable components instead of long inline JSX.
- Use registered Fumadocs components for callouts, related links, tabs, steps, FAQs, and API tables.
- Give each `Tab` an explicit `value`. Use stable heading anchors when other pages link to them.
- Use descriptive links, language-tagged code fences, and useful image alt text.
- Preview changed pages and check links, code blocks, tables, and images before publishing.
- For YouTube embeds, reuse the existing component when available. Use `/embed/VIDEO_ID` with a clear title.
- Keep video embeds responsive at 16:9. Include a text summary and do not autoplay.

## Effect workflows

Use the installed Effect v4 APIs for fallible application and tooling workflows. Keep pure helpers and framework rendering direct.

- Compose MineSkin operations with the native exports in `src/lib/mineskin.ts`. Keep Promise execution at browser and framework boundaries.
- Use `src/lib/effect-http.ts` for bounded HTTP reads, deadlines, schema decoding, and response cleanup. Never retry an upload automatically.
- Keep credentials out of proxy requests. Cancel superseded reads and suppress their late results through the current request owner.
- Run React effects on `appRuntime` from `src/lib/atom-runtime.ts`. Build `appRuntime.fn` atoms and use them through `useAtomSet` and `useAtomValue`. Use `{ mode: "promise" }` only where a library needs a Promise, `Atom.keepAlive` for actions that must finish after unmount, and `useLatestEffect` for loads and timers that end with their component. Components never run effects themselves.
- Use `SkinImages` for image loading and detection. Release image handlers before the owning component revokes its object URL.
- Use `scripts/lib/runtime.ts` for filesystem operations, temporary directories, and compiler processes. Reap a child process before removing its working directory.
- Preserve the 120-second release cache when changing release reads. Keep documentation output order stable under bounded concurrency.
- Run `bun run test`, `bun run typecheck`, `bun run check`, `bun run docs:java`, and `bun run build` for changes across these workflows.

## Analytics consent

- Ask for consent only for tracking that stores an identifier in the visitor's browser, such as a cookie, local storage, or session storage.
- Load cookieless analytics, such as Ahrefs Web Analytics and Cloudflare Web Analytics, on every page for every visitor. Do not put them behind the consent banner or leave them off some pages.
- Keep tracking that stores an identifier, such as PostHog with persistence, behind consent. When the visitor declines, stop it and delete what it stored.
- Keep the privacy policy, cookie policy, and consent banner text in line with this rule.
