# Kutter Harness configuration — schema v1

The authoritative schema is defined in `@kutter/config` and exported to
`config/kutter.schema.v1.json` via `npm run schema`. CI verifies equality.

No production config or credentials are stored here. The example is illustrative:
replace the placeholder user directory before use. M01 creates no agent,
network listener or gateway connection. Settings that broaden tool/network
permission are forbidden by the foundation schema. M06 will implement a full
permission engine, including symlink/junction checks.
