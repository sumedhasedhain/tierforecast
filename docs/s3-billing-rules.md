# S3 rules used by the model

All pages were read on 2026-12-22. UG is the [Amazon S3 User Guide](https://docs.aws.amazon.com/AmazonS3/latest/userguide/).

## Sources

| Tag        | Page                                                                                                                                                                                                                                                                                                                                          |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transition | [UG: Transitioning objects](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-transition-general-considerations.html)                                                                                                                                                                                                           |
| Expire     | [UG: Expiring objects](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-expire-general-considerations.html)                                                                                                                                                                                                                    |
| Conflicts  | [UG: Conflicts in lifecycle configurations](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-conflicts.html)                                                                                                                                                                                                                   |
| Elements   | [UG: Lifecycle configuration elements](https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-rules.html)                                                                                                                                                                                                                      |
| Filters    | [UG: Adding filters](https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-filters.html)                                                                                                                                                                                                                                      |
| Setting    | [UG: Setting a lifecycle configuration](https://docs.aws.amazon.com/AmazonS3/latest/userguide/how-to-set-lifecycle-configuration-intro.html)                                                                                                                                                                                                  |
| Classes    | [UG: Storage classes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage-class-intro.html)                                                                                                                                                                                                                                         |
| Usage      | [UG: Understanding usage reports](https://docs.aws.amazon.com/AmazonS3/latest/userguide/aws-usage-report-understand.html)                                                                                                                                                                                                                     |
| Lock       | [UG: Managing Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock-managing.html)                                                                                                                                                                                                                                   |
| Inventory  | [UG: S3 Inventory](https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage-inventory.html) and [its manifest](https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage-inventory-location.html)                                                                                                                                    |
| CLI        | [put-bucket-lifecycle-configuration](https://docs.aws.amazon.com/cli/latest/reference/s3api/put-bucket-lifecycle-configuration.html)                                                                                                                                                                                                          |
| Pricing    | [S3 pricing](https://aws.amazon.com/s3/pricing/), footnotes on the storage tab                                                                                                                                                                                                                                                                |
| FAQ        | [S3 FAQs](https://aws.amazon.com/s3/faqs/)                                                                                                                                                                                                                                                                                                    |
| Price list | AWS Price List files for us-east-1: [AmazonS3](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-1/index.json) (published 2026-12-14) and [AmazonS3GlacierDeepArchive](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3GlacierDeepArchive/current/us-east-1/index.json) (published 2026-12-10) |

## Billing

| Class                   | Minimum duration | Billed size                                   | Source              |
| ----------------------- | ---------------- | --------------------------------------------- | ------------------- |
| STANDARD                | none             | actual                                        | Classes             |
| STANDARD_IA, ONEZONE_IA | 30 days          | at least 128 KB                               | Classes, Pricing    |
| INTELLIGENT_TIERING     | none             | actual                                        | Classes, FAQ        |
| GLACIER_IR              | 90 days          | at least 128 KB                               | Classes, Pricing    |
| GLACIER                 | 90 days          | actual + 32 KB, and 8 KB at the Standard rate | Classes, Transition |
| DEEP_ARCHIVE            | 180 days         | actual + 32 KB, and 8 KB at the Standard rate | Classes, Transition |

- **Leaving early.** Objects "deleted, overwritten, or transitioned to a different storage class before the minimum storage duration will incur the normal storage usage charge plus a pro-rated charge for the remainder" (Pricing). The remainder is billed on the day the object leaves. Small objects owe it on 128 KB: the price list has separate `EarlyDelete-SIA-SmObjects`, `-ZIA-` and `-GIR-` usage types (Usage).
- **GB and months.** The FAQ versioning example divides byte-hours by 1,073,741,824 and by the hours in that month (744 for 31 days). A day is therefore 1/28 to 1/31 of a month here.
- **When billing changes.** "Changes in billing happen as soon as the Lifecycle configuration rule is satisfied", including the archive overhead and minimum duration (Setting). Intelligent-Tiering is the exception: it is billed after the physical transition, which has no published timing, so the model uses the eligible day.
- **Expiration is free.** "You are not charged for expiration" (Expire).
- **Intelligent-Tiering.** Infrequent Access after 30 days without access, Archive Instant Access after 90. Objects under 128 KB stay in Frequent Access and are not monitored (Classes, FAQ). Objects already in the optional archive tiers carry the 40 KB overhead (Pricing).

## Lifecycle behaviour

- **Day arithmetic.** Days are added to the creation time and rounded up to the next midnight UTC. 15 January 10:30 plus 3 days is 19 January 00:00. Noncurrent days count from the creation of the successor version (Elements).
- **Dates.** A date rule keeps applying after its date; a past date applies at once (Elements).
- **Same-day conflicts.** "Permanent deletion takes precedence over transition. Transition takes precedence over creation of delete markers." The cheaper transition wins, except that Intelligent-Tiering is favoured over everything but GLACIER and DEEP_ARCHIVE (Conflicts). "An object is eligible for only one S3 Lifecycle action per day" (Expire).
- **Allowed moves.** The supported transitions list, including the limits per Intelligent-Tiering access tier (Transition).
- **Small objects.** Under 128 KB nothing moves by default. With `varies_by_storage_class`, GLACIER and DEEP_ARCHIVE are exempt from that default. "Custom filters always take precedence over the default transition behavior" (CLI).
- **Size filters** exclude the values given (Filters).
- **One rule may not leave a class before its minimum duration.** S3 rejects it, and so does tierforecast (Transition). Two rules may do it, and so may a single valid rule on objects that already exist: an object aged 100 days enters GLACIER_IR on the first day of a 30/120-day rule and leaves 20 days later. The second case follows from the rules above; AWS does not spell it out.
- **Versioned buckets.** Expiration adds a delete marker and the object becomes noncurrent, still billed. Noncurrent actions need both `NoncurrentDays` and `NewerNoncurrentVersions` to be met (Elements).
- **Skipped objects.** Nothing happens while replication is PENDING or FAILED (Expire). Locked versions are not deleted (Lock).

## Choices where AWS is silent or inconsistent

- **Any size filter counts as "custom"**, even only `ObjectSizeLessThan`, following the CLI wording. The User Guide's [troubleshooting page](https://docs.aws.amazon.com/AmazonS3/latest/userguide/troubleshoot-lifecycle.html) still says small objects never move to IA or Intelligent-Tiering. The newer, more specific [size example](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-configuration-examples.html) says a filter allows any class, and the model follows it.
- **A transition that loses a same-day conflict does not run later.** This matters only for ONEZONE_IA and GLACIER_IR after Intelligent-Tiering.
- **Exact midnight** is not rounded up another day.
- **Early departure from an archive class** includes its 32 KB at the class rate, not the 8 KB at the Standard rate.
- **KB means 1,024 bytes.** The FAQ rounds 32 KB to 0.000032 GB, a difference of about 5% on the overhead alone.
- **Object Lock and noncurrent versions.** The expiring page says S3 "doesn't take any action on noncurrent versions of objects that have the S3 Object Lock configuration applied". The Object Lock page says lifecycle configurations "continue to function normally on protected objects" and speaks of "S3 Lifecycle transitions between storage classes". The model follows the second: locked versions transition, and are deleted only after the lock ends.
- **Event holds.** While an event hold is on, the retain-until date "is dynamic, based on the report generation time" (Inventory). The date it will end is unknown, so the version is never deleted, as with a legal hold. AWS documents the field but not its CSV column name; `ObjectLockEventHoldStatus` is inferred from the names of its neighbours.
- **Intelligent-Tiering position.** The reported access tier is taken as a fact on the day of the report. `IntelligentTieringReferenceDate` sets how many idle days have passed. AWS calls it best-effort, and says a `SELECT` renews it without moving the object up, so when it does not fit the tier, the nearest idle day that does fit is used. Without the date, the object is assumed to have just entered its tier, which gives the highest baseline cost. Without either field, idle days count from last-modified. The report warns in all three cases.
- **Versioning-suspended buckets** are treated as versioning-enabled. Null-version replacement is not modelled.
- **REDUCED_REDUNDANCY** is not on the supported transitions list, so it only expires.
- **Delete markers** cost nothing here and count as versions. Their own small storage is ignored.
