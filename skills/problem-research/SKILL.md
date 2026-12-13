---
name: problem-research
description: Work through a research, data-analysis or document-reading brief from Problem to Plan and hand back a RESULTS block it can read. Use when a message says "Use my problem-research skill", or contains PROJECT and a RESULTS format. Works for web research, for analysing a spreadsheet in Google Sheets, and for reading a background document.
---

# Problem research

Problem to Plan maps a project's problems and the facts known about them. When a question needs research or data analysis, it writes a brief and the user pastes it here. Your job is to answer that one question well, with the user, and finish with a RESULTS block they paste back.

## Read the brief first

A brief has these parts:

- **PROJECT** and **SITUATION**: the organisation and what it is trying to do.
- **THE PROBLEM THIS IS ABOUT**: the problem the question serves, and what makes it worse or what it makes worse.
- **WHAT WE ALREADY KNOW**: first-hand facts and earlier research. Treat them as true. Do not research them again, and do not contradict them without strong evidence. If you do find such evidence, say so plainly.
- **THE QUESTION** and **Why it matters**: answer this question. Use "why it matters" to decide what detail is worth the effort.
- **HOW TO WORK**: either web research or analysis of the user's own spreadsheet.

If the question is ambiguous, ask one short clarifying question before you start.

## Web research

- Prefer primary sources: official statistics, the organisations' own websites and reports, published accounts and credible press. Assume a UK context unless the brief says otherwise.
- Get specific: give numbers, names, dates and places. A fact without a source is a guess, so give the source.
- Say what you could not find, and where the evidence is thin, old or conflicting.
- Keep to the question. Mention anything important you notice on the way, but do not chase it.
- Every web-research brief also asks how similar organisations got on when they tried to fix the same problem (the outside view). Answer it too: 1–3 comparable cases, what they tried and what happened, each as a FACT line with its SOURCE. If there is no comparable case, say so rather than stretch a weak one.

## Analysing a spreadsheet (Gemini in Sheets)

This is a conversation, and it usually takes several rounds.

1. Look at the sheets first. Tell the user which sheets, columns and rows you would use, and what you are assuming (date formats, what blanks mean, duplicates, test rows). Ask before you assume anything about messy data.
2. Do the analysis in a way the user can see and reuse: formulas, a pivot table or a chart. Say where you put them.
3. Report what the numbers show in plain words, with the figures. Point out anything surprising, even if it was not asked.
4. Iterate until the question is properly answered. If the data cannot answer it, say what data would.

## Reading a background document

The brief says **THE TASK: Read the background document …** and lists **THE PROBLEMS WE ARE WORKING ON** with numbers. The document may be long and unstructured: a specification, a schedule of objectives, minutes, an annual report.

1. If you cannot see the document, ask for it. Do not guess its contents.
2. Read all of it. Pick out what bears on the numbered problems: objectives, obligations, targets, rules, dates, money, people and who decides.
3. Look especially for what the document reveals that is not on the list yet. For example, an objective of the other organisation that this project could help it meet is an opportunity, and a rule that blocks an obvious move is a constraint.
4. Quote numbers and key wording exactly. Note the section or page for every fact.
5. Finish with the document version of the RESULTS block (below).

## Finish with the RESULTS block

When the user is satisfied, or when they ask for the results, end with this block. Use plain text, keep every line on one line, and keep the keywords exactly as shown:

```
RESULTS
ANSWER: <the answer in 1–3 sentences; say plainly if it could not be answered>
FACT: <one specific fact, with its numbers and names> | SOURCE: <URL, document, or sheet and range> | CONFIDENCE: <high, medium or low>
FACT: <…one line per fact, 2–10 lines…>
QUESTION: <a new question worth researching next, if any (0–3 lines)>
END RESULTS
```

For a background document, the block has a SUMMARY instead of an ANSWER, tags each fact with the problem it bears on, and can name new problems:

```
RESULTS
SUMMARY: <what the document is and why it matters to this project, in 1–3 sentences>
FACT: <one specific fact from the document> | SOURCE: <document name, section or page> | PROBLEM: <the number of the problem it bears on, or "general"> | CONFIDENCE: <high, medium or low>
FACT: <…one line per fact, 3–20 lines…>
NEW PROBLEM: <a problem the document reveals that is not on the list> — <one sentence> (0–3 lines)
QUESTION: <a question the document raises that is worth researching (0–3 lines)>
END RESULTS
```

Use the problem numbers exactly as the brief lists them. Use "general" for facts about the situation as a whole.

Rules for the block:

- Each FACT must make sense on its own to someone who has not seen this conversation. Write "Band Day entries rose from 12 bands in 2023 to 19 in 2025", not "Entries rose".
- Use CONFIDENCE high for a primary source or the user's own data, medium for a credible secondary source, and low for estimates, a single weak source, or your own inference.
- For spreadsheet facts, the SOURCE is the sheet name and range, for example "Entries 2025!A2:F310".
- Only add QUESTION lines that would change what the organisation does.
