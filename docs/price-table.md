# Price table

`prices/us-east-1.json` holds list prices from the AWS Price List files named in it. To use another region or a negotiated price, copy the file, edit it and pass it with `--prices`.

| Field                           | Meaning                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------ |
| `asOf`                          | The day you checked the prices. After 90 days every report carries a warning   |
| `sources`                       | Where they came from. Printed in every report                                  |
| `region`, `currency`            | Labels. `currency` is a three-letter code                                      |
| `storagePerGBMonth`             | For each meter, price steps with increasing `upToGB`; the last step has `null` |
| `transitionPer1000`             | Lifecycle transition requests into each class, per 1,000                       |
| `monitoringPer1000ObjectMonths` | Intelligent-Tiering monitoring, per 1,000 objects a month                      |

`INT_*` meters are the Intelligent-Tiering access tiers. A volume step in GB uses 1 TB = 1,024 GB, as AWS does.

To find prices for a region, open `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/<region>/index.json` and look for these usage types. Outside us-east-1 they have a region prefix such as `EUC1-`.

| Table entry                               | Usage type and operation                                                                                                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STANDARD`                                | `TimedStorage-ByteHrs`                                                                                                                                                 |
| `STANDARD_IA`, `ONEZONE_IA`, `GLACIER_IR` | `TimedStorage-SIA-ByteHrs`, `TimedStorage-ZIA-ByteHrs`, `TimedStorage-GIR-ByteHrs`                                                                                     |
| `GLACIER`                                 | `TimedStorage-GlacierByteHrs`                                                                                                                                          |
| `DEEP_ARCHIVE`                            | `TimedStorage-GDA-ByteHrs`, in the separate `AmazonS3GlacierDeepArchive` file                                                                                          |
| `INT_*`                                   | `TimedStorage-INT-FA-`, `-IA-`, `-AIA-`, `-AA-` and `-DAA-ByteHrs`                                                                                                     |
| `REDUCED_REDUNDANCY`                      | `TimedStorage-RRS-ByteHrs`                                                                                                                                             |
| Transitions                               | `Requests-Tier4` with `S3-SIATransition`, `S3-ZIATransition`, `S3-INTTransition`, `S3-GIRTransition`; `Requests-Tier3` with `S3-GlacierTransition`, `S3-GDATransition` |
| Monitoring                                | `Monitoring-Automation-INT`                                                                                                                                            |

Minimum durations and sizes are the same in every region, so they are in the code, not in this file.
