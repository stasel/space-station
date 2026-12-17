-- What a deployment's mounts resolved to: a mount's volume name and paths may have ${{…}} references
-- (packages/shared/src/templates.ts), which a deploy resolves once, when it is queued. JSON, the spec's mounts list
-- with the references replaced; NULL for a deployment queued before references were allowed there, whose mounts are
-- its spec's as written. The image name a deploy resolved is image_ref, as before.
ALTER TABLE deployments ADD COLUMN mounts TEXT;
