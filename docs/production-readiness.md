# Production readiness

Version 0.1.0 is ready for planning a policy change by hand. It has not been compared with a real AWS bill.

| Area             | State                                                                                                                                                             |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Billing rules    | Each is taken from an AWS page read on 2026-12-22. Gaps and conflicts in those pages are listed in [s3-billing-rules.md](s3-billing-rules.md)                     |
| Arithmetic       | Checked against exact calculations made outside the code and a naive day-by-day simulator that has its own copy of the AWS constants. Both are by the same author |
| Real inventories | Tested with files in the documented format, all synthetic. No inventory delivered by AWS was available                                                            |
| Prices           | us-east-1 only. Other regions need a table you fill in                                                                                                            |
| Scale            | Measured to 1.5 million versions. A versioned inventory also needs temporary disk space of roughly 150 bytes plus the key per row                                 |
| Security         | Works offline, reads the files you name, writes the files you name. Reports and temporary files contain key names                                                 |
| Platforms        | Developed on Windows. CI is set up for Linux but has not run yet                                                                                                  |

Before acting on a forecast:

1. Check the warnings in the report.
2. Compare the "No policy" cost with your current S3 storage charges for the bucket. If they differ, find out why first.
3. Add the cost of reading data back, if anyone will.
4. For expiration rules, review what is deleted. This tool counts deleted objects and does not judge whether they are needed.
