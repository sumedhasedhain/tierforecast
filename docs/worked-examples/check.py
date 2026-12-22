"""Exact arithmetic behind docs/worked-examples.md. Shares no code with tierforecast.

Run: python docs/worked-examples/check.py
"""
from datetime import date, timedelta
from fractions import Fraction as F
from calendar import monthrange

GIB = 2**30
KIB = 1024
STD, SIA, GIR, GFR, GDA = F("0.023"), F("0.0125"), F("0.004"), F("0.0036"), F("0.00099")


def months(first: date, days: int) -> F:
    """Each day is worth 1/(length of its calendar month)."""
    return sum((F(1, monthrange(d.year, d.month)[1]) for d in (first + timedelta(i) for i in range(days))), F(0))


JAN1 = date(2026, 1, 1)


def show(name, value):
    print(f"{name}: {float(value):.12f}")


# A. S3 FAQ versioning example: 4 GiB for 31 days and 5 GiB for 16 days of a 31-day month.
show("A gb-months", F(4 * 31 + 5 * 16, 31))

# B. 1,000 objects of 1 MiB, Glacier Flexible Retrieval on day 30, 365 days from 2026-01-01.
gb = F(1000, 1024)
show("B baseline", gb * STD * 12)
after = months(date(2026, 1, 31), 335)
show("B storage", gb * STD * F(30, 31) + (gb + F(1000 * 32 * KIB, GIB)) * GFR * after + F(1000 * 8 * KIB, GIB) * STD * after)
show("B transitions", 1000 * F("0.03") / 1000)

# C. 10 objects of 64 KiB in Standard-IA from day 0, deleted on day 10: 128 KiB billed, 30 days owed.
c = F(10 * 128 * KIB, GIB) * SIA
show("C storage", c * F(10, 31))
show("C minimum duration", c * F(20, 31))
show("C transitions", 10 * F("0.01") / 1000)

# D. 1,000 objects of 128 KiB sent to Deep Archive on day 0: first day the running total is no worse.
gb = F(1000 * 128 * KIB, GIB)
fee = 1000 * F("0.05") / 1000
rate = (gb + F(1000 * 32 * KIB, GIB)) * GDA + F(1000 * 8 * KIB, GIB) * STD
n, base, policy = 0, F(0), fee
while policy > base or n == 0:
    m = months(JAN1 + timedelta(n), 1)
    base += gb * STD * m
    policy += rate * m
    n += 1
print("D break-even day:", n, JAN1 + timedelta(n - 1))
show("D day-1 overspend", fee + (rate - gb * STD) * F(1, 31))
show("D delta after 365 days", fee + (rate - gb * STD) * 12)

# E. One 1 GiB object in Intelligent-Tiering from day 0, never read, 365 days.
show("E storage", STD * F(30, 31) + SIA * (F(1, 31) + 2) + GIR * 9)
show("E monitoring", F("0.0025") / 1000 * 12)

# F. 60 TiB in Standard for one month across the 50 TB price step.
show("F", 51200 * STD + 10240 * F("0.022"))

# G. Glacier Instant Retrieval on day 0, Deep Archive (second rule) on day 40: 50 days still owed.
gb = F(1)
show("G storage", gb * GIR * months(JAN1, 40) + ((gb + F(32 * KIB, GIB)) * GDA + F(8 * KIB, GIB) * STD) * months(date(2026, 2, 10), 325))
show("G minimum duration", gb * GIR * months(date(2026, 2, 10), 50))
show("G transitions", (F("0.02") + F("0.05")) / 1000)

# H. 1,000 objects of 1 GiB already in Intelligent-Tiering, just entered their tier, 90 days.
monitoring = 1000 * F("0.0025") / 1000 * 3
jan30, sixty = months(JAN1, 30), months(date(2026, 1, 31), 60)
show("H frequent", 1000 * (STD * jan30 + SIA * sixty) + monitoring)
show("H infrequent", 1000 * (SIA * months(JAN1, 60) + GIR * months(date(2026, 3, 2), 30)) + monitoring)
show("H archive instant", 1000 * GIR * 3 + monitoring)

# I. 1 GiB placed in each class on day 0 and deleted on day 10: the unused rest of the minimum.
for name, rate, minimum, extra in [
    ("STANDARD_IA", SIA, 30, 0),
    ("ONEZONE_IA", F("0.01"), 30, 0),
    ("GLACIER_IR", GIR, 90, 0),
    ("GLACIER", GFR, 90, 32 * KIB),
    ("DEEP_ARCHIVE", GDA, 180, 32 * KIB),
]:
    show(f"I {name}", (1 + F(extra, GIB)) * rate * months(date(2026, 1, 11), minimum - 10))

# J. 1 GiB in the optional archive access tiers of Intelligent-Tiering for January.
for name, rate in [("ARCHIVE", GFR), ("DEEP_ARCHIVE", GDA)]:
    show(f"J {name}", (1 + F(32 * KIB, GIB)) * rate + F(8 * KIB, GIB) * STD + F("0.0025") / 1000)
