# Changesets

Every change that should reach npm gets a changeset: run `yarn changeset`, pick the bump (patch, minor or major)
and write one line for the changelog. All `@clientdb/*` packages share one version.

On `main`, the Release workflow keeps a "Version packages" pull request up to date. Merging it bumps the versions,
writes the changelogs and publishes to npm.
