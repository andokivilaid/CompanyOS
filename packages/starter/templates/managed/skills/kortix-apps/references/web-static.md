# Static web Apps

Default every UI to static, including Convex-backed UIs: Kortix serves files;
no machine, cold start or compute bill; instant rollback.

## Select the source

| Source | Deploy |
| --- | --- |
| HTML, CSS, JavaScript | `--type static` |
| Prebuilt Vite or React `dist/` | deploy `$BUILD/dist --type static --spa` |
| Vite or React source | build it in `$BUILD` (`npm run build`), then deploy `$BUILD/dist --type static --spa` |
| Next.js static export | set `output: 'export'`, build in `$BUILD`, then deploy `$BUILD/out --type static --spa` |

`SRC=$(kortix apps source <slug>)` is where you edit. `BUILD=$(kortix apps
stage <slug>)` is where you install and build: the same folder in the
checkout, a copy in a stage folder outside the checkout when the source is in
the project folder (SKILL.md, "Where the code lives"). Run `stage` after each
edit and before the build, never between the build and the deploy. A deploy
of `$BUILD/dist` is a deploy of a path: it records no Drive source.

Inspect `package.json`/lockfile; run the declared `build` with that package manager (npm/Yarn/Bun/pnpm), never assume pnpm.

```bash
BUILD=$(kortix apps stage storefront)
(cd "$BUILD" && npm ci && npm run build)
kortix apps deploy "$BUILD/dist" --slug storefront --name Storefront --type static --spa
kortix apps deploy "$BUILD/dist" --manifest-app storefront   # later deploys: the block in kortix.yaml
```

## Build here, deploy the output

Build here, then deploy the output directory itself as the path
(`kortix apps deploy "$BUILD/dist"`):

- The CLI reads `.gitignore`, `.dockerignore`, and `.kortixignore` only from
  the directory it uploads. A repository `.gitignore` that lists `dist/` does
  not hide `$BUILD/dist` when that directory is the path.
- The CLI never uploads `.env*` files. A build-time value (`VITE_*` or
  `NEXT_PUBLIC_*` in `.env.production`) reaches the App only through a build
  you ran here, before the deploy. An App that uses a Convex backend App needs no
  build-time URL: `kortixBinding` reads its own origin (bindings.md).
- In the checkout, keep `dist/` and `out/` in the repository's `.gitignore`.
  Committed build output bloats the repository every session clones
  (`kortix validate` warns). A build in the stage folder of a project-folder
  App never reaches the project folder.
- A static App holds at most 20,000 files of at most 50 MiB each. A larger
  site fails with `invalid_site`.
- A static publish never serves `.git/`, `.env*` or `.DS_Store`, at any
  depth, even when an SDK or API upload contains them. The `site_published`
  log line counts what it left out.
- A symlink in the upload that resolves outside it fails the deploy
  (`escapes the build context`). Links inside the upload are kept.
- A static App runs no server, so it ignores `env` and `secrets`: a deploy
  that sets them records an `environment_ignored` event.

Package managers now block install scripts by default and Vite then fails on
esbuild: with npm 12 run `npm install-scripts approve esbuild` in each
package directory (it records `allowScripts` in `package.json`); with pnpm 11
add `allowBuilds: { esbuild: true }` to `pnpm-workspace.yaml`.

## Icon

Every person-facing static App ships an icon. Kortix reads it at each
publish and shows it in the App's browser tab, the Kortix sidebar, the Apps
page, the App header and the phone app. An App with none shows a generic
glyph.

1. Draw one SVG for this App, `viewBox="0 0 32 32"`: one simple shape, or one
   or two letters, that says what the App does (a funnel for a sales pipeline,
   a calendar page for bookings). Flat fills only. It must read at 16 px on a
   light and on a dark background: draw it on its own filled square, or use a
   color with contrast on both.
2. Put it at the root of the build output as `favicon.svg`:

   | Source | Where |
   | --- | --- |
   | Vite or React | `public/favicon.svg` (Vite copies `public/` into `dist/`) |
   | Plain HTML | next to `index.html` |
   | Next.js static export | `app/icon.svg` (Next.js writes the link); delete the scaffold's `app/favicon.ico` |

3. Link it in the `<head>` of the root `index.html` (not for Next.js):
   `<link rel="icon" type="image/svg+xml" href="/favicon.svg" />`.
   Delete the scaffold's icon and its link (`public/vite.svg`, `/vite.svg`).

Kortix uses the first `rel="icon"` link in the `<head>` of the root
`index.html`, else `apple-touch-icon`, else `favicon.ico`. The file must be
in the upload, an `image/*` type, and at most 1 MiB: a `data:` URL or a file
on another origin is not used. The deploy logs `[site_icon] Icon:
favicon.svg`, or a `[site_icon_missing]` warning when it found none. A
rollback shows the icon of the release it restores.

## Caching

HTML and every other file revalidate on each request (ETag, `304`). Build
output with a content hash in its name is immutable for a year:
`_next/static/`, and files under `assets/` or `static/js|css|media/` named
like `index-D8j1YYcB.js`. Never overwrite such a file in place; let the
bundler rename it. A public App's immutable files are also cached at the
Kortix edge. After a switch to private or a delete, edge copies stay
reachable by exact URL for up to 1 hour. A directory URL without its slash
(`/docs`) redirects `308` to `/docs/`, so relative links in
`docs/index.html` resolve. Files over 4 MiB are served uncompressed and
support `Range` requests.

## Verify

1. `kortix apps show <slug> --json`: `hosting_type` is `static` and
   `capabilities` lists `static`.
2. Read the stable URL from `app.url`. Fetch it. For a private App, create an
   authenticated link with `kortix apps access-link <slug> --json`, follow
   redirects, and retain the response cookie. Assert status `200`, the
   expected body marker, and the content type.
3. Discover an actual `src` or stylesheet `href` in the returned HTML. Resolve
   it against the stable App URL and fetch that hashed JavaScript or CSS
   asset. Assert status `200` and its content type. Do not guess the hashed
   filename.
4. For an SPA, fetch a client route. Confirm it returns the same root marker
   and hashed entry asset as `/`.
5. For a non-public App, fetch the stable URL without credentials and confirm
   it returns `401` before testing authorized access.
6. A person-facing App: `app.icon_url` is not null. Fetch it with no
   credentials: status `200` and an `image/*` content type. A null
   `icon_url` means the deploy logged `site_icon_missing`: fix the link
   (Icon, above) and deploy again.

A static App has no runtime: `start` and `stop` answer
`409 static_app_no_runtime`, `kortix apps ls` prints `static` as its state,
and it serves while it has an active deployment. Delete it to take it
offline. A rollback switches traffic at once.

## Diagnose

`kortix apps logs <slug> <deployment-id>` prints the deployment's events, one
per line, for example `<time> kortix  [site_published] Published 12 files (12
new, 0 unchanged)` and `<time> kortix  [site_icon] Icon: favicon.svg`. A failed deploy names its cause in the deployment's
`error_code` (`invalid_site` for a missing root, an empty root, too many
files, or a file that is too large).
