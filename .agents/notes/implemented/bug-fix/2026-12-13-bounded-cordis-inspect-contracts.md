# Agent Note: Bounded Cordis inspect contracts and a client catalog that generates again

Status: implemented

English | [中文](2026-12-13-bounded-cordis-inspect-contracts.zh.md)

## Problem

An exact `cordis_inspect_query` Service or Event contract returns the type shapes its signatures reference. Once the referenced-type closure actually worked, that result had no bound: the widest Service, `subagents`, carried 110 shapes and about 27 KB of types on top of a 13.5 KB contract. The package rules require a bound wherever the complete result is known.

The bound could not have been written into the generated catalogs, because `gen-cordis-inspect-catalog` no longer ran to completion; the committed client catalog was last written on 2026-11-10. Three defects stopped the script, each hidden behind the previous one: `FaceAnalyzer.packageExportName` cast the module symbol of a cross-face re-export target and crashed inside TypeScript when the client face resolves that target outside its own package files (`PluginMentionCandidate` from `dsh-plugin-reference/types`); an export whose source is a `.tsx` file (`dsh-client-web` `./auth`) was mapped to a missing `.ts` and failed; and 53 tags the catalog policy requires were missing across 17 client methods and 3 events, because the gate that reports them never reached them. The committed client catalog was hand-mirrored instead of generated.

## Decision

**One bound on the type closure of an exact contract.** `REFERENCED_TYPES_MAX_BYTES` is 16384, written into both runtime catalogs by the generator. The closure is now returned in inclusion order — direct references first — and is cut at the bound; when that cut anything the contract carries `omittedTypes` naming the types left out, and the `Service` provider gains `getType` to read one by name. A contract that fits carries no `omittedTypes`.

**The analyzer reads a re-export target through the re-export.** `packageExportName` keeps the package-export lookup and falls back to the module symbol of the re-export's own specifier when the mapped source file is absent from the face's program; an unresolved target is reported as `not exported` instead of crashing.

**`.tsx` is a source.** Export targets resolve to `src/X.ts` or its `src/X.tsx` twin, both for the program's entry files and for every in-program lookup.

**The client face meets the same policy.** Two client events and one redeclaration gained `@mode emit`; the client workspace and session contracts and the layout service gained complete `@param` and `@returns` tags. The client catalog is generated again.

## Alternatives considered

- *No bound; the model asked for the exact contract.* Leaves the widest exact query at about 40 KB, with no way to spend less. Rejected.
- *A lower bound, 8192.* Cuts far more of the 94 Services that carry types and pushes the model into dozens of `getType` calls. 16384 cuts 17 and keeps every direct reference that fits. Kept as the ceiling.
- *Depth one only (direct references), with deeper types named.* No stable definition of "direct" once a signature names a utility type; the byte bound is measurable and testable. Rejected.
- *Skip the catalog policy for the client face.* Would ship a catalog the host face is not allowed to ship. Rejected.

## Consequences

An exact contract is at most 16384 bytes of referenced types plus its own methods; `omittedTypes` appears only on a truncated one. The provider directory gained one method, so `cordis_inspect_list` output and the tool description changed.

The regenerated client catalog differs from the committed one in more than the bound: it now follows the generator's curated client method list and reflects the signatures, JSDoc, and type declarations that changed since November.

## Testing

`tool-cordis/tests/api-catalog.spec.ts` checks the widest Service against an independent closure oracle: kept plus omitted equals the whole closure, the kept bytes stay under the bound, and the first omitted type would have crossed it; every omitted name resolves through `queryTypeApi`. `cordis-client-runner/tests/api-catalog.client.spec.ts` does the same against a synthetic Service naming every client type. `typert/generator/tests/type-model.spec.ts` covers a `.tsx` export source and a cross-face re-export whose target is a directory module. Both generators ran to completion to produce the committed catalogs.
