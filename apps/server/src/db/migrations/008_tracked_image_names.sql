-- The name of a tracked image as its service's settings have it (`registry/app:${{shared.TAG}}`), when that reaches a
-- secret variable: Clean up shows it in place of the image's tags, which then hold the secret's value (as `ref` does).
-- Kept here because the deployments that could tell go with their service. NULL: the name holds no secret, or nothing
-- has said so yet.
ALTER TABLE tracked_images ADD COLUMN written TEXT;
