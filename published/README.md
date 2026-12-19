# Published records

The records chosen for the public results page. Copy each chosen run from a local `results/` batch, keeping the layout `<batch>/<task>/<n>/`: its `record.json` and its `ugas/` folder only, no transcripts.

When this directory changes on `main`, CI rebuilds the page with `pnpm bench:site --results published` and deploys it to the `gh-pages` branch. The site builder's own publishing gate decides what can be shown: if any record is refused, the workflow fails and nothing is deployed.

This file is skipped by the builder (it names it as "not a batch directory").
