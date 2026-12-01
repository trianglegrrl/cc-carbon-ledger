---
name: carbon-ledger
description: Use when a person asks about the electricity or climate impact of their Claude Code use, wants their carbon ledger read, totalled or explained (by day, project or model), asks how the estimate is worked out, or wants to change the grid intensity figure.
---

# Reading the carbon ledger

The carbon-ledger plugin appends one row to a local file after each completed turn. Use this to read the file for the person and to explain the numbers.

## Where the files are

In `~/.claude/carbon-ledger/`:

- `ledger-YYYY-MM.jsonl`: one row per turn, one file per UTC month.
- `daily.jsonl`: one row per day, project and model, for months past the retention period (90 days by default). Those months' per-turn files have been removed.
- `ledger.jsonl`: written by versions before 0.2.0. Read it like a month file.

For an all-time total, add the `daily.jsonl` rows to the per-turn rows. A `daily.jsonl` row has `day`, `project`, `model`, `turns`, the same token, `kwh_*` and `gco2e_*` fields, and `source` (the file it came from). Count each `(source, day, project, model)` once.

The file is local and nothing in it is sent anywhere. `/carbon` prints a summary: today, 7 days, 30 days, all time, and the 30-day rate as tonnes a year. The status line shows the open chat's total.

If the folder is missing, no turn has been recorded yet: the plugin may not be loaded, or the session it ran in gave it no token counts.

## Row format

One JSON object per line, one line per completed turn (a subagent's run is a turn of its own):

```json
{"ts":"2026-06-15T18:00:00.000Z","session_id":"0b6c...","turn_id":"a41f...","project":"my-project","model":"claude-opus-5-5","output":2000,"cache_write":30000,"cache_read":400000,"fresh_input":1000,"kwh_low":0.00293,"kwh_central":0.0243,"kwh_high":0.0931,"gco2e_low":0.92588,"gco2e_central":7.6788,"gco2e_high":29.4196,"grid_gco2e_per_kwh":316}
```

| Field | Meaning |
| --- | --- |
| `ts` | When the turn ended, ISO 8601, UTC |
| `session_id`, `turn_id` | The session and the turn. Together they identify a row |
| `agent_id` | Present only when the turn was a subagent's |
| `project` | The last part of the working directory's path, nothing more |
| `model` | The model that answered last in the turn |
| `output`, `cache_write`, `cache_read`, `fresh_input` | Token counts for the turn, in tokens |
| `kwh_low`, `kwh_central`, `kwh_high` | Estimated electricity in kWh |
| `gco2e_low`, `gco2e_central`, `gco2e_high` | Estimated emissions in grams of CO2e |
| `grid_gco2e_per_kwh` | The grid figure used for that row |

When totalling, skip any line that does not parse, and count a `(session_id, turn_id)` pair once.

## Totalling it

By day, project or model, with Python:

```python
import json, collections, pathlib

KEY = "project"   # or "model", or "day"
totals = collections.defaultdict(lambda: collections.Counter())
seen = set()
for line in (l for f in sorted(pathlib.Path("~/.claude/carbon-ledger").expanduser().glob("ledger*.jsonl")) for l in f.read_text().splitlines()):
    try:
        row = json.loads(line)
        turn = (row["session_id"], row.get("turn_id"))
        if turn[1] is not None and turn in seen:
            continue
        seen.add(turn)
        group = row["ts"][:10] if KEY == "day" else row[KEY]
        for field in ("output", "cache_write", "cache_read", "fresh_input",
                      "kwh_low", "kwh_central", "kwh_high",
                      "gco2e_low", "gco2e_central", "gco2e_high"):
            totals[group][field] += row[field]
    except (ValueError, KeyError, TypeError):
        continue   # a malformed line

for group, t in sorted(totals.items()):
    print(f"{group}: {t['kwh_central']:.3f} kWh ({t['kwh_low']:.3f} to {t['kwh_high']:.3f}), "
          f"{t['gco2e_central'] / 1000:.3f} kg CO2e "
          f"({t['gco2e_low'] / 1000:.3f} to {t['gco2e_high'] / 1000:.3f})")
```

`ts[:10]` is the UTC day. Or with jq, by project:

```sh
jq -rs 'unique_by([.session_id, .turn_id]) | group_by(.project)[]
  | "\(.[0].project): \(map(.kwh_central) | add) kWh, \(map(.gco2e_central) | add / 1000) kg CO2e"' \
  ~/.claude/carbon-ledger/ledger*.jsonl
```

`jq` stops at a malformed line. If it does, use the Python recipe.

## The formula and coefficients

Electricity in kWh, with token counts in millions:

| Estimate | output | cache_write | fresh_input | cache_read |
| --- | --- | --- | --- | --- |
| low | 0.32 | 0.011 | 0.011 | 0.0011 |
| central | 1.5 | 0.3 | 0.3 | 0.03 |
| high | 5 | 0.75 | 0.6 | 0.15 |

kWh = output × a + cache_write × b + fresh_input × c + cache_read × d, with the row of coefficients for the estimate wanted.

CO2e in grams = kWh × grid intensity. The default grid intensity is 316 gCO2e/kWh, the average for US hyperscale data centres from Guidi et al., Nature Sustainability 2026, with methane and nitrous oxide added.

Check value: output 107.33M, cache writes 1,099.31M, fresh input 0.39M and cache reads 37,357.07M give about 88 / 1,612 / 6,965 kWh (low / central / high) and about 509 kg CO2e central.

The coefficients are constants in the plugin's `hooks/estimate.ts`.

## Settings

`retention_days` (default 90, minimum 31, `0` to keep everything) sets how long per-turn rows are kept before they are folded into `daily.jsonl`.

`grid_gco2e_per_kwh` (default 316) sets the grid intensity. The person changes it in `/config`, in the row "Grid intensity (gCO2e/kWh)", or in `settings.json` under `pluginConfigs`, keyed by the plugin's name, in `options`.

A change applies to rows written after it. Rows already in the ledger keep the figure they were written with, in `grid_gco2e_per_kwh`. To restate old rows with another figure, multiply each row's kWh by the new figure instead of summing the stored `gco2e_*` values.

## What to tell the person about the numbers

State these plainly whenever giving totals:

- These are estimates, not measurements.
- No AI lab publishes per-token energy figures. The coefficients are built from published figures for other models.
- The cached-token figure is the largest uncertainty. Cache reads are most of the tokens in a typical Claude Code session, so the total moves a great deal with it.
- The range between low and high is about a factor of 80. Give the range with the central figure, not the central figure alone.
- The figure covers data-centre electricity for inference only. It leaves out hardware manufacturing and model training.
- Helper-model calls that Claude Code does not report with the turn (for example, summarising a fetched web page) are not counted.
- The grid figure is a US average. The person cannot know where their requests ran, so the real figure for their use could be higher or lower.
