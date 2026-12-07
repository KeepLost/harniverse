# Agent Note: An in-box plugin row imports from the installation ahead of a profile-local copy

Status: implemented

English | [中文](2026-11-30-installation-closure-first-plugin-rows.zh.md)

## Problem

A profile's `node_modules` is the first place Node looks for a bare plugin name, because the Loader's `baseUrl` is the profile directory. The maintained fallback `$DSH_HOME/profiles/node_modules` comes later in the parent walk, so a package the profile itself installed under an in-box name (`@deepseek-ai/dsh-tool-fs` at another version, for example) silently shadowed the shipped copy for every row of that name, the base bundle's rows included: a bundle's rows could load a copy the bundle never selected. The official tree hit the same shape as #8476 and answered with a bundle-binding table inside its interception layer. The wave-9 survey found that no shipped failure occurs here today, because the owner's out-of-tree bundles declare their DSH packages as peers and `autoInstallPeers` is off, and recommended the smaller guard below instead of the interception layer.

## Decision

- `installationClosure(installAnchor)` is the one definition of "the packages the installation ships": the BFS over `dependencies` and `peerDependencies` from the app manifest that `healProfilesModuleFallback` already walked, now shared. Each entry records the package directory and the manifest whose declaration reached it. The walk is memoized per install anchor for the lifetime of the process.
- `boot` and `mountRootInclude` accept `installAnchor`. Without `bareModuleBaseUrl`, the root Include resolves a bare row whose name is in the closure as the configuration project would and keeps that resolution when it already reaches the installation's copy; a row that reaches another copy imports from the manifest that reached the package, so the copy is the one the closure resolved. Every other bare name keeps the configuration project's own resolution. Relative, absolute, and `cordis:` specifiers are untouched. Importing from the manifest alone loaded the rows of a `pnpm dsh` source launch from `lib/` while the packages importing them loaded `src/`; [the follow-up](../bug-fix/2026-12-04-in-box-rows-share-the-importers-module-plane.md) records that defect and the resolution check that closed it.
- A closed packaged runtime (`bareModuleBaseUrl`) keeps its contract: the host owns the complete plugin set.
- The CLI passes `INSTALL_ANCHOR` for exclusive compositions; a shared composition still passes the anchor as `bareModuleBaseUrl`, as before.

## Alternatives considered

- **Port the official bundle-binding table and resolution router** — rejected: it answers a profile-layout question this tree does not have (profile-scope package precedence, linked roots, bundle-conflict warnings). The closure this tree already maintains says which names the installation ships.
- **Decide membership by resolving the name from the installation anchor** — rejected: a package that happens to sit in the installation's `node_modules` without being in the dependency closure would count as shipped, and in a source checkout every workspace package resolves from the anchor.
- **Rely on the fallback links alone** — rejected: the parent walk reaches a profile-local copy first; links cannot express precedence.
- **Change shared launches to fall back to the profile for unknown names** — left out: it would resolve the shared-mode `ponytail`, but as a second behavior change without an owner's request.

## Consequences

- A row naming an in-box plugin loads the installation's copy even when the profile installed another version of that package. Installing a different version of an in-box package into a profile no longer overrides the shipped plugin; an override needs a bundle or an out-of-tree name.
- Out-of-tree plugins are unaffected, including their subpath exports and their own dependency resolution from their real directories.
- The closure is read once per boot from the manifests on disk; a declared-but-uninstalled dependency is skipped, as for the fallback links.
- The shared-mode limitation stands: a shared out-of-tree bare plugin still needs to resolve from the installed host.

## Testing

`packages/boot/app-boot/tests/app-boot.spec.ts` boots a real Loader tree whose profile shadows an in-box package and a scoped one: with the anchor, plain and subpath rows load the installation's copy while an out-of-tree plugin and a relative plugin keep the profile's resolution; without the anchor the profile's copy loads as before. `profile.spec.ts` keeps the fallback-link suite on the shared closure. `index.ts` and `profile.ts` stay at 100 %.
