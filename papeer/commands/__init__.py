"""What the CLI's commands do with a library (docs/restructure-cli.md §4).

No HTTP here: functions over a SqliteEditRepository and its EditGraph states. The sidecar gives them a
repository with the right authority (sidecar/host/commands_host.py) and answers /api/commands/*.
"""
