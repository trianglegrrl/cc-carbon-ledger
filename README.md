# carbon-ledger

A Claude Code plugin that estimates the electricity and CO2e of your own Claude Code use and keeps the record on your machine.

The method and its caveats are in [The Climate Footprint of my Agentic Coding Habit](https://xbio.ca/posts/climate-footprint-agentic-coding).

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install carbon-ledger --marketplace trianglegrrl/cc-carbon-ledger
```

Answer `y` to add the marketplace, then choose a scope.

From a shell:

```
claude plugin install carbon-ledger --marketplace trianglegrrl/cc-carbon-ledger
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `trianglegrrl/cc-carbon-ledger`, then Add plugin.

## What you get

- **A status line entry** for the open chat, updated after each turn: `this chat: 5.93 g CO2e (0.29 to 28.9)`. The first number is the central estimate. The brackets hold the low and high.
- **`/carbon`**, which prints totals for today, 7 days, 30 days and all time, and the 30-day rate as tonnes a year.
- **A ledger**, one row per turn, in `~/.claude/carbon-ledger/`.
- **A skill** that tells Claude how to read and total the ledger when you ask.

## Privacy

Nothing leaves your machine. The plugin makes no network requests.

Each row holds a timestamp, session and turn ids, the name of the working folder, the model, four token counts and the estimates. It holds no prompts, answers or file contents.

To erase the record, delete the folder.

## Method

Electricity in kWh per million tokens:

| Estimate | Output | Cache writes | Fresh input | Cache reads |
| --- | ---: | ---: | ---: | ---: |
| Low | 0.32 | 0.011 | 0.011 | 0.0011 |
| Central | 1.5 | 0.3 | 0.3 | 0.03 |
| High | 5 | 0.75 | 0.6 | 0.15 |

CO2e is kWh times grid intensity. The default is 316 gCO2e/kWh, the average for US hyperscale data centres (Guidi et al., *Nature Sustainability*, 2026), with methane and nitrous oxide added.

[The article](https://xbio.ca/posts/climate-footprint-agentic-coding) explains where each figure comes from and how wrong it could be. The coefficients are constants in `hooks/estimate.ts`.

The low row was lowered in version 0.2.2 to follow the [CLEER report](https://reports.sustainableaigroup.com/CLEER-Tech-Report/) (Sustainable AI Group, September 2026): its Claude Sonnet 4.5 figures with its allowance for the server and building, scaled to Opus. Rows already in your ledger keep the low figure they were written with.

## Limits

- These are estimates, not measurements. No AI lab publishes energy per token, so the coefficients come from published figures for other models.
- Cached tokens are the largest uncertainty, and they are most of the tokens in a typical session. The high estimate is about 80 times the low.
- Only data-centre electricity for running the model is counted. Hardware manufacturing and model training are not.
- Helper-model calls that Claude Code does not report with the turn (summarising a fetched web page, for example) are not counted.
- The grid figure is a US average. You cannot know where your requests ran.

## Settings

Change these in `/config`.

- `grid_gco2e_per_kwh` (default 316) sets the grid intensity. Each row records the figure it was written with, so a change applies only to later rows.
- `retention_days` (default 90) sets how long per-turn rows are kept. `0` keeps them all. The minimum is 31.

## Storage

The ledger does not grow without limit.

| File | Holds | Kept |
| --- | --- | --- |
| `ledger-YYYY-MM.jsonl` | One row per turn, one file per UTC month | For `retention_days` |
| `daily.jsonl` | One row per day, project and model | For good |

When a session starts, any month older than the retention period is folded into `daily.jsonl` and its file is removed. All-time totals in `/carbon` include the daily rows. After pruning you lose per-turn and per-session detail for those months, nothing else.

## Reading the ledger

Run `/carbon`, or ask Claude. To total by project yourself:

```sh
jq -rs 'unique_by([.session_id, .turn_id]) | group_by(.project)[]
  | "\(.[0].project): \(map(.kwh_central) | add) kWh, \(map(.gco2e_central) | add / 1000) kg CO2e"' \
  ~/.claude/carbon-ledger/ledger-*.jsonl
```

Token counts are in tokens, `kwh_*` fields in kWh and `gco2e_*` fields in grams. A subagent's run is its own row, with an `agent_id`.

## Development

```
claude plugin validate .
claude plugin test .
```

To run it from a folder without installing: `claude --plugin-dir /path/to/cc-carbon-ledger`.

## Licence

MIT. See `LICENSE`.
