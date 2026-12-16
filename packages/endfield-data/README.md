# Endfield display data

`catalog.json` is a small, generated display catalog from [rmxlinux/EndfieldData](https://github.com/rmxlinux/EndfieldData).
When that source lags behind a released operator, [AKEData](https://github.com/nagiyume/akedatabase)
is an alternative TableCfg source through its [documented public data service](https://github.com/nagiyume/akedatabase/blob/main/DATA_API.md).
The current snapshot pins rmxlinux/EndfieldData commit `54b0ea00fc2f4b005b2017b95047385deb9a9755`
(2026-12-16), including Mimino (米米诺) and Star of Tomorrow (明日之星).
That repository contains tables and resource identifiers, not image files. The matching PNGs come from
[555me/EndfieldAssets](https://github.com/555me/EndfieldAssets) at `b87c1316fd9702954576811e9478b16da510d5a0`
and are served locally under `apps/endfield/public/images/game`.
Game artwork and game data remain the property of their respective rights holders.

## Scheduled updates

`Sync Endfield data` runs daily at 12:00 Beijing time (04:00 UTC). It compares the nine display input tables in
`rmxlinux/EndfieldData` with the last pinned display snapshot on `develop`, then generates at the detected commit.
Unchanged inputs or provenance-only changes do not open a PR. When the generated diff is limited to managed
display data and assets, the workflow verifies the development deployment baselines, runs the Endfield tests,
and builds and packages a release before opening a `develop` PR. It leaves an existing automation PR untouched.
New or removed operators, removed weapons or files, changed character/growth/spaceship-skill tables, and changes
outside the display whitelist need manual review. See the run summary and the managed patch, when available.
If there is no usable development deployment baseline or other application changes are still pending deployment,
the workflow retains the candidate for review rather than opening an automatic PR.
Missing or invalid data/artwork fails generation. A manual run on `main` defaults to a dry run (`publish: false`).
The workflow does not merge or deploy: maintainers review the PR and use the usual `develop` to `main` release process.

## Reproducing a snapshot

Run `node scripts/sync-endfield-display-data.mjs` to reproduce the snapshot pinned in `sources.json`.
For a reviewed rmxlinux update, set `ENDFIELD_DATA_REVISION` to a full Git commit SHA for that invocation.
`node scripts/sync-endfield-solver-operators.mjs` defaults to its independent `data/ship-data.json` operator-update pin;
only pass an explicit revision when reviewing solver additions separately. Both scripts accept `--offline` or `--check`
after the source tables have been cached.
`sources.json` records both revisions, selected tables, source URLs, byte sizes and SHA-256 checksums.
The script preserves 64-bit localization IDs, downloads only the selected portraits, weapon icons, ship skill icons and workbench artwork,
and rejects failed/non-PNG downloads. The artwork revision is reviewed separately in `scripts/sync-endfield-display-data.mjs`.
For a manual AKEData switch, review an existing `tableCfgPath` from its manifest, update the approved snapshot in
`scripts/endfield-upstream.mjs`, and select its repository and revision in the display manifest with `data.inputs`
set to `{}` before regenerating. The workflow does not select AKEData or use a moving `latest` URL.
Tables from one snapshot stay together. HTTP failures do not silently switch sources or mix language tables.
Recorded table SHA-256 checksums reject changes to an already selected snapshot, including modified cache files.

This package is presentation-only. It does not replace the Arr_Solver catalog, its supported operators, or calculation rules.
An unknown operator/image gets a readable UI fallback; a character's default weapon is never treated as their equipped weapon.

`workbench-sources.json` selects original facility, resource and close-button PNGs; `workbench.json` is its generated local mapping.
Facility colors follow the pinned `SpaceshipRoomTypeTable`. Resource item IDs resolve through `ItemTable`.
The manufacturing symbol uses the available `_limit` variant from the same unpacked sprite set.
Category images identify production types, not a promise that a particular item tier will be manufactured.
