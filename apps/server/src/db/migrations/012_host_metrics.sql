-- The server's own load (apps/server/src/metrics/host.ts), one-minute averages kept for 7 days, as metrics_1m keeps
-- the services'. The disks are as last read in the minute: the one the data folder is on, and the one Docker keeps
-- images and containers on, which can be the same.
CREATE TABLE host_metrics_1m (
  minute INTEGER PRIMARY KEY,
  -- of all cores together: 100 is the whole server
  cpu_pct REAL NOT NULL,
  -- the 1-minute load average
  load_avg REAL NOT NULL,
  mem_bytes INTEGER NOT NULL,
  mem_total INTEGER NOT NULL,
  swap_bytes INTEGER NOT NULL,
  swap_total INTEGER NOT NULL,
  -- of the hottest CPU sensor, in °C; NULL on a server without one
  temp_c REAL,
  -- NULL for a disk that could not be read, and Docker's outside Linux
  data_size INTEGER,
  data_free INTEGER,
  docker_size INTEGER,
  docker_free INTEGER
) STRICT;

-- The new event `disk`, "A disk is nearly full, or has room again": a channel stores the events it is told of, so the
-- channels that exist would never hear of it.
UPDATE notification_channels SET events = json_insert(events, '$[#]', 'disk')
WHERE NOT EXISTS (SELECT 1 FROM json_each(events) WHERE value = 'disk');
