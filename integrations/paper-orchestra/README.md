# Write a paper with PaperOrchestra on Claude

[PaperOrchestra](https://github.com/google-research/paper-orchestra) is Google's open-source
tool that turns two notes, an idea and a log of results, into a LaTeX paper with a literature
review, figures and references. It is built for Google's models. The patch here runs it on
Claude, with diagrams drawn by an Azure OpenAI image model. No agent or prompt is changed.

It is separate from the research pipeline. To use both, gather the evidence with the
pipeline first, then write the two notes from it.

## What you need

- A Mac with Python 3.12, and Tectonic and Poppler for the PDF:
  `brew install python@3.12 tectonic poppler`
- In this repo's `.env`:
  - `ANTHROPIC_API_KEY`
  - `AZURE_OPENAI_ENDPOINT` and `AZURE_OPENAI_API_KEY`, for a resource with an image deployment
  - `AZURE_IMAGE_DEPLOYMENT`, if your image deployment is not called `gpt-image-2.5-sunburst`
  - `SEMANTIC_SCHOLAR_API_KEY`, [free on request](https://www.semanticscholar.org/product/api)

## Install

From this folder:

```bash
git clone https://github.com/google-research/paper-orchestra app
cd app
git checkout 93a0d18f4d099aacf786c329e274f2c50777243f
git apply ../claude.patch
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt anthropic
cd ..
```

## Write the two notes

Put both files in one folder:

- `idea_sparse.md`: the problem, the idea and how it works.
- `experimental_log.md`: the setup, every result and what you observed. Give the numbers in
  tables. The paper can only be as good as this file.

## Run it

```bash
./run.sh ~/Documents/my-paper/notes ~/Documents/my-paper/output
```

The paper is `final_paper.pdf` in the output folder. Useful options go at the end of the line:

- `--research_cutoff 2026-06` cites nothing published after that month.
- `--latex_template_dir templates/iclr2025` changes the layout. The default is CVPR 2025.
- `--use_plotting false` leaves out the figures.

## What to expect

One full run on PaperOrchestra's own example, from about 2,000 words of notes, gave:

- a 17-page paper with 7 figures and 5 tables, in 43 minutes
- 111 references, all confirmed as real papers in arXiv, OpenAlex or Crossref
- table numbers that all came from the notes
- 5 out of 10 and "Reject" from PaperOrchestra's own reviewer, before and after three
  rounds of revision

Treat the result as a first draft. Check that each reference supports the sentence that cites it.

## What is sent where

Your notes and the draft go to Anthropic. Figure descriptions go to Azure OpenAI. Paper titles
go to Semantic Scholar. Charts are drawn by code the model writes. On a Mac that code runs
without network access, your keys or your home folder.
