# Architecture

```text
manifest.json + CSV.gz ──> inventory.ts ──> lifecycle.ts ──> billing.ts ──> forecast.ts ──> report-text.ts
lifecycle.json ──────────> policy.ts ──────────┘                │              │            report-html.ts
prices.json ─────────────> prices.ts ───────────────────────────┘              └──────────> JSON
```

| Module         | Job                                                                               |
| -------------- | --------------------------------------------------------------------------------- |
| `model.ts`     | Storage class facts: minimums, overheads, allowed moves                           |
| `inventory.ts` | Streams CSV and gzip, checks every row, groups versions of a key                  |
| `policy.ts`    | Checks the lifecycle JSON as S3 would, matches rules to objects                   |
| `lifecycle.ts` | Turns one object and a policy into dated events. Knows nothing about money        |
| `billing.ts`   | Turns events into usage and usage into cost. Knows nothing about rules            |
| `forecast.ts`  | Runs all scenarios in one pass, then break-even, prefixes, threshold and warnings |

## Decisions

**Events instead of a daily loop.** An object's state changes only on a few days, so the engine jumps from one event to the next. A naive daily simulator in the tests checks that the result is the same.

**Memory depends on days and prefixes, not objects.** Each scenario keeps a table of bytes per class per day, stored as differences: an object adds its size on the first day in a class and subtracts it on the last. Values are whole bytes and exact up to 9 PB; larger inventories are refused. Every run checks that each day's bytes add up to the inventory.

**Versioned inventories use temporary files.** Rows arrive in no order, yet a noncurrent version needs its successor's date. Rows are split by a hash of the key into 64 files in a private temporary folder, grouped one file at a time, and removed at the end, also after an error.

**Volume price steps and prefixes.** Steps apply to a month's total, so moving one prefix changes the average price of another. Prefixes are therefore priced at the baseline's average rate, and the rest appears as "Volume price steps". An untouched prefix always shows zero.

**Size threshold.** For each size band the policy is billed with and without its transitions. The best cut-off is the one with the lowest total. A test applies the suggested filter and gets the promised saving.

**No runtime dependencies**, and an HTML report without scripts, protected by its own content security policy. Bucket content is escaped in HTML. Control characters are replaced in terminal output, including error messages, and written as escapes in JSON.

**Inputs are never overwritten.** Report paths are compared with every file that is read, by file identity where the file exists and by real folder and name where it does not.
