# Worked examples

The expected values in `test/worked-examples.test.ts` come from [worked-examples/check.py](worked-examples/check.py). It uses exact fractions and shares no code with tierforecast. Run it with `python docs/worked-examples/check.py`. Prices are us-east-1, checked 2026-12-22. All objects are created at 2026-01-01 00:00 UTC, which is also day 0.

**A. GB-months.** The S3 FAQ's own example: 4 GB for 31 days and 5 GB for 16 days of a 31-day month is (4 × 31 + 5 × 16) / 31 = 6.581 GB-months, the figure AWS prints.

**B. 1,000 objects of 1 MiB to Glacier Flexible Retrieval on day 30, one year.**

| Part                                    | Calculation                    | USD      |
| --------------------------------------- | ------------------------------ | -------- |
| No policy                               | 0.9765625 GB × 0.023 × 12      | 0.269531 |
| Standard, 30 of 31 January days         | 0.9765625 × 0.023 × 30/31      | 0.021736 |
| Glacier with 32 KB each, 11 1/31 months | 1.0070801 × 0.0036 × 11.032258 | 0.039997 |
| 8 KB each at the Standard rate          | 0.0076294 × 0.023 × 11.032258  | 0.001936 |
| 1,000 requests                          | 1,000 × 0.03 / 1,000           | 0.030000 |
| Policy total                            |                                | 0.093670 |

**C. Ten objects of 64 KiB, Standard-IA on day 0, deleted on day 10.** Each is billed as 128 KiB: 0.001220703 GB × 0.0125 = 0.0000152588 a month. Storage is 10/31 of that. The other 20 days of the 30-day minimum cost 20/31 of it. Requests cost 0.0001.

**D. 1,000 objects of 128 KiB to Deep Archive on day 0.** Requests cost 0.05. Storage falls from 0.0028076 to 0.0003265 a month (of which 0.0001755 is the 8 KB at the Standard rate), so the fee takes 0.05 / 0.0024811 = 20.2 months to recover. Counting calendar days, the running total is first no worse on day 613, 2027-09-05. After one year the policy is still 0.020227 behind.

**E. One 1 GiB object in Intelligent-Tiering, never read, one year.** 30/31 month at 0.023, then 31 January to 31 March (2 1/31 months) at 0.0125, then nine months at 0.004: 0.083661. Monitoring adds 0.00003.

**F. 60 TiB in Standard for a month.** 51,200 GB × 0.023 + 10,240 GB × 0.022 = 1,402.88.

**G. 1 GiB to Glacier Instant Retrieval on day 0 and Deep Archive on day 40, by two rules.** The unused 50 of 90 days, 10 February to 31 March, cost 0.004 × (19/28 + 31/31) = 0.006714.

**H. 1,000 objects of 1 GiB already in Intelligent-Tiering, 90 days, the inventory reporting the tier but no reference date.** Each has just entered its tier. Frequent: 30 days at 0.023, then 60 at 0.0125, 47.668790. Infrequent: 60 days at 0.0125, then 30 at 0.004, 29.281694. Archive Instant: 90 days at 0.004, 12.007500. Each total includes 0.0075 for monitoring.

**I. 1 GiB in each class from day 0, deleted on day 10.** The rest of the minimum, counted from 11 January, costs 0.008065 in Standard-IA, 0.006452 in One Zone-IA, 0.010710 in Glacier Instant Retrieval, 0.009639 in Glacier Flexible Retrieval and 0.005588 in Deep Archive. This checks all five minimum durations.

**J. 1 GiB in the Intelligent-Tiering archive tiers for January.** Billed with the 40 KB overhead and monitoring.

`test/properties.test.ts` adds a second check: a naive simulator walks every object through every day. It is a different algorithm by the same author, with its own copy of the AWS prices, minimum durations and month lengths, and takes none of them from `src`. It covers day-based transitions and expiration of current objects, not versions, tags or Intelligent-Tiering. It must agree with the engine to 0.000000001 USD on 60 random inventories and policies, with every byte in exactly one class or deleted.
