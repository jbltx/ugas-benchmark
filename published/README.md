# Published records

The records chosen for the public results page. Copy each chosen run from a local `results/` batch, keeping the layout `<batch>/<task>/<n>/`: its `record.json` and its `ugas/` folder only, no transcripts.

On every push to `main`, CI rebuilds the page with `pnpm bench:site --results published` and deploys it to the `gh-pages` branch. The site builder's own publishing gate decides what can be shown: if any record is refused, the workflow fails and nothing is deployed.

While this folder holds no record, the workflow deploys the placeholder page from `site-placeholder/` instead. Enabling GitHub Pages, with the `gh-pages` branch as source, is a one-time repository setting.

This file is skipped by the builder (it names it as "not a batch directory").
