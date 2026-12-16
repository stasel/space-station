-- The colour of a service's icon: one of the ids in packages/shared/src/icon-color.ts, or '' for Auto (a colour
-- picked from the service's slug, as before this column existed).
ALTER TABLE services ADD COLUMN icon_color TEXT NOT NULL DEFAULT '';
