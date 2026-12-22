# tierforecast

Simulates an S3 lifecycle policy on your real object inventory before you switch it on.

A lifecycle rule meant to save money can raise the bill. Every moved object costs a transition request, some classes bill small objects as 128 KB, the archive classes add 40 KB to each object, and leaving a class early is charged as if the object had stayed. None of this shows in an average object size. tierforecast reads an [S3 Inventory](https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage-inventory.html) and replays the policy on every object, day by day. It reports what the policy costs, when it breaks even, which prefixes lose money and which objects are too small to move.

It is for platform and FinOps engineers about to change a lifecycle configuration. It runs locally, needs no AWS credentials and makes no network calls.

![Cost table and running difference chart](docs/screenshots/overview.png)

## Quick start

You need Node.js 24 or later.

```sh
git clone https://github.com/sumedhasedhain/tierforecast.git
cd tierforecast
npm ci
npm run build
node dist/cli.js generate --out demo --objects 100000 --date 2026-12-01
node dist/cli.js forecast --inventory demo/manifest.json --policy examples/archive-everything.json --policy examples/size-aware.json --html demo/report.html
```

This makes a synthetic inventory, prints the comparison and writes a report to open in a browser. Part of the output (all of it is in [docs/evidence/forecast.txt](docs/evidence/forecast.txt)):

```text
                        Total  Difference  Storage  Transitions  Min. duration  Monitoring
  No policy           $224.08              $224.08        $0.00          $0.00       $0.00
  archive-everything   $18.61    -$205.47   $12.01        $5.44          $1.16       $0.00
  size-aware           $16.02    -$208.06   $13.86        $0.99          $1.17       $0.00

archive-everything: Saves $205.47 over 365 days
  Break-even: day 9 (2026-12-09); up to $3.72 behind on day 1
  Transition only objects of 215 KiB or more: "ObjectSizeGreaterThan": 220159 would be about $2.39 cheaper.
  Prefixes that lose money (2 of 5):
    Prefix       Objects     Size  Baseline  Policy  Difference
    thumbnails/   33,905  740 MiB     $0.20   $1.91      +$1.71
    events/       29,907  4.7 GiB     $1.30   $1.82      +$0.52
```

The first policy saves money overall and still loses it on two prefixes. A policy for [thumbnails alone](examples/thumbnails-to-deep-archive.json) [costs more than doing nothing](docs/evidence/costs-more.txt).

## With your own bucket

1. [Configure S3 Inventory](https://docs.aws.amazon.com/AmazonS3/latest/userguide/configure-inventory.html) with **CSV** output and the optional fields Size, Last modified date and Storage class. If the bucket uses Intelligent-Tiering, add its access tier and reference date. If the bucket has versioning, choose **all versions**.
2. Download the report's `manifest.json` and every file it lists. Keep the data files beside the manifest, in a `data` folder next to it, or in a `data` folder one level up, as S3 lays them out.
3. Write the lifecycle configuration in the JSON format of `aws s3api put-bucket-lifecycle-configuration`. Output from `get-bucket-lifecycle-configuration` works as it is.
4. Run `node dist/cli.js forecast --inventory manifest.json --policy lifecycle.json --html report.html`.

| Option                    | Meaning                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `--policy`                | Repeat it to compare up to five policies                                                             |
| `--baseline`              | Compare with this configuration, for example the current one, instead of with no policy              |
| `--days`, `--start`       | Length (default 365, at most 3650) and first day (default: the inventory date)                       |
| `--prices`                | Your own [price table](docs/price-table.md). us-east-1 list prices, checked 2026-12-22, are included |
| `--prefix-depth`          | Key levels in the prefix table                                                                       |
| `--versioned`             | The bucket has versioning, but the inventory lists only current versions                             |
| `--assume-tags all\|none` | Needed when a rule filters by tag, because inventories do not contain tags                           |
| `--schema`                | Columns, when you pass CSV files without a manifest                                                  |
| `--html`, `--json`        | Write reports. `--json -` prints JSON instead of text                                                |

If the inventory predates the day you would enable the policy, set `--start`. A price table older than 90 days produces a warning.

## The report

The HTML report is one file with no scripts and no outside requests. Every chart has a table version. Reports contain bucket and prefix names, so share them accordingly.

| Where the bytes go, and which prefixes lose                          | On a phone                                                                                   |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| ![Storage class chart and prefix table](docs/screenshots/policy.png) | <img src="docs/screenshots/mobile.png" alt="The same report at 390 pixels wide" width="200"> |

## What is modelled

- Transitions, expiration, noncurrent transitions and expiration, `NewerNoncurrentVersions`, day and date rules.
- Filters by prefix, tag and size, and the default that keeps objects under 128 KB in place.
- Conflicts between rules, the one-action-per-day limit, and which class can move to which.
- Storage with volume price steps, transition requests, minimum durations, 128 KB minimum billing, the 40 KB archive overhead, and Intelligent-Tiering tiers and monitoring.
- Object Lock dates, legal and event holds, and unfinished replication, when the inventory has those columns.

Each rule is quoted with its AWS page in [docs/s3-billing-rules.md](docs/s3-billing-rules.md). Expected values for the tests were [calculated separately](docs/worked-examples.md).

## Limits

- **An estimate, not a bill.** It uses list prices, without discounts, free tier or tax.
- **No reads.** Inventories do not show access. Requests, retrievals and restores are excluded, and reading data back from IA or Glacier classes costs extra. Objects in Intelligent-Tiering are assumed never to be read, which is the best case.
- **No new uploads.** Only objects already in the inventory are simulated.
- **Intelligent-Tiering without its fields.** With an access tier but no reference date, objects are assumed to have just entered their tier. With neither, they are treated as unread since they were last modified. The report warns in both cases.
- **Unknown entry dates.** For objects already in IA or Glacier, the minimum duration is counted from the last-modified date, so early charges may be understated. The report warns about this.
- **One bucket.** AWS applies volume price steps to a whole account.
- CSV inventories only, not ORC or Parquet. S3 Express One Zone and Outposts objects are counted and left out.

## Alternatives

We looked for an existing tool in December 2026 and did not find one that replays a lifecycle policy on an object inventory. These come closest:

|                                                                                                                                         | What it does                                                                                                             | Difference                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [AWS Pricing Calculator](https://aws.amazon.com/blogs/storage/identify-cold-objects-for-archiving-to-amazon-s3-glacier-storage-classes) | Estimates cost from total storage and average object size                                                                | No per-object replay. The linked AWS guide pairs it with Athena queries on S3 Inventory to find the size distribution, which is a good choice if you already use Athena |
| [Infracost](https://github.com/infracost/infracost/blob/master/infracost-usage-example.yml)                                             | Prices Terraform, with S3 usage such as `storage_gb` and `monthly_lifecycle_transition_requests` typed into a usage file | You supply the numbers that tierforecast works out                                                                                                                      |
| [Storage Class Analysis](https://docs.aws.amazon.com/AmazonS3/latest/userguide/analytics-storage-class.html)                            | Observes real access and recommends when to move Standard to Standard-IA                                                 | Knows access patterns, which tierforecast cannot. Covers that one move only. Use both                                                                                   |

## Speed

One million objects with two policies took up to 3.8 seconds and 145 MiB of memory on the development machine; 1.5 million versions took 7.0 seconds and 267 MiB ([evidence](docs/evidence/million.txt)). Run `npm run bench` to repeat it.

## More

[Architecture](docs/architecture.md) · [Production readiness](docs/production-readiness.md) · [Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

MIT licence. Not affiliated with Amazon Web Services.
