[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Tangzhihui1998/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Tangzhihui1998/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze-01 — lossless PNG recompressor

`main.ts` (Node 22, built-ins only) answers a whole set of 8 screenshots in
one run: it reads `/input/<id>/image.png` (1280×720 RGBA) and writes
`/output/<id>/image.png`, losslessly, as small as it can.

## Method

For each image it tries every exact form the pixels can take and every
filter choice, and keeps the smallest:

- **Forms**: a palette (colour type 3, transparent entries first so tRNS is
  short, ordered by count or by luminance) when the image holds at most 256
  colours; grey (type 0) or grey+alpha (type 4) when every pixel is grey;
  RGB (type 2) or RGBA (type 6) otherwise; a tRNS key when one fully
  transparent value can stand for the alpha channel.
- **Filters**: every row unfiltered, one fixed filter (0–4), or each row its
  own by the minimum-sum heuristic, the fewest-distinct-pairs heuristic, or
  brute force (each of the five filters compressed by zlib after the 32 KiB
  written before it, the smallest kept).
- **Final write**: each candidate is weighed by zlib at level 6; the winner
  is written with the smallest of five zlib settings (level 9 / level 6,
  memLevel 8 / 9, default / filtered strategy).

Brute-force trials are scored at zlib level 6 on channel data and level 4
on palette data (level 6 picks worse rows on palette images, measured on
the practice set). Everything is deterministic — no clock, no randomness —
so two runs write byte-identical files. The whole set takes ~17 s on one
shared CPU, inside the 60 s wall.

## Practice-set results (measured with the kit's scorer)

| instance | theme | bytes | points |
| --- | --- | --- | --- |
| i001 | flat | 12,496 | 718.37 |
| i002 | rich | 51,852 | 705.54 |
| i003 | alpha | 106,593 | 674.69 |
| i004 | grey | 105,518 | 696.84 |
| i005 | flat | 16,552 | 742.25 |
| i006 | rich | 178,492 | 691.14 |
| i007 | alpha | 60,890 | 701.87 |
| i008 | grey | 24,897 | 714.16 |

Total score **705,608** (8/8 answered, all exact, passed). The house
baseline (fixed-paeth 1.0.0) scores 420,399 on the same set; the scale
compressor scores 666,661.

## Run it

```sh
node main.ts   # reads /input, writes /output
```

Built for the make.fun png-squeeze-01-run-20261127 bounty.
