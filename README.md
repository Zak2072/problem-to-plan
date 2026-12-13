# Problem to Plan

**Research the problem properly, map how it connects to others, find ideas that fix it and turn the best one into a plan you can deliver.**

It's free, it's open source and it runs on your own computer.

[Two-page summary](https://zak2072.github.io/problem-to-plan/summary.html) · [Full guide](https://zak2072.github.io/problem-to-plan/) · [Install](#install)

![A problem map. Yellow root causes sit on the left, with arrows running to the problems they drive.](docs/img/share.png)

## Work out what the problem is before you fall for an idea

Any AI will give you ten ideas in as many seconds, all aimed at a problem you described in one sentence. Most problems worth solving come in a tangle, and the thing you complain about most is often caused by something you haven't mentioned.

So this app makes you map the tangle first. It's built for consultants, founders and anyone who has to explain why this problem comes before that one.

## How it works

1. **Problems.** Type, paste or talk. The app splits what you said into separate problems, asks you about each one and proposes what's driving what. You approve every link. Web research can fill the gaps, and each fact keeps its source.
2. **Ideas.** It writes a few different strategies for each brief. An AI jury scores them, and the code ranks them by how much of the map they'd ease.
3. **Develop.** Each idea you choose gets its own board, where new versions have to beat the best one so far. Then you plan it, and every plan is checked against your facts.

One real project went from a rambling voice note to 19 linked problems, 370 facts, 230 ideas and five finalists. [The guide follows it from start to finish](https://zak2072.github.io/problem-to-plan/#five), including the plan that leaned on mentors who don't exist.

![A plan with two warnings under its first step. Each one quotes the fact it clashes with.](docs/img/plan-check.webp)

## Install

You need [Node.js](https://nodejs.org) 24.15 or newer. To keep everything on your own computer you also need [Ollama](https://ollama.com), a graphics card with 8 GB of memory and about 10 GB of disk space.

```bash
ollama pull gemma4:12b
git clone https://github.com/Zak2072/problem-to-plan.git
cd problem-to-plan
npm install
npm start
```

Then:

1. Open <http://localhost:8300>, click the key symbol and put `ollama:gemma4:12b` in all eight **Models** boxes. A new copy is set to use online models, which do nothing until you add a key.
2. Go to <http://localhost:8300/network.html>, describe your situation and press **Find the problems in this**.

On Windows you can double-click `start-windows.bat` instead of typing `npm start`.

No graphics card? Use an online model with a key. OpenRouter, Anthropic, OpenAI, Azure, LM Studio, MLX and anything that follows OpenAI's format are supported, although not all of them have been tried against the live service.

## What stays private

With a local model, your project and all the thinking about it stay on your computer. Four things go out, and only when you use them: web research, dictation, some read-aloud voices and anything you paste into another AI. The app can hide names in the plans and comparisons you send out.

API keys are kept in your browser and in the running app's memory, never in a file. The server listens on 127.0.0.1 and has no login, so **don't put it on the internet as it is**.

## What it can't do yet

- It stops at a plan. You'll need something else to run the project.
- It's built for one person at a time.
- Problem networks have only been used in earnest on Windows, and they're in English only.
- Local models are slow and sometimes wrong. A set of ideas takes about two minutes on an RTX 4060.

## The idea boards

The original app is still here, on the front page. Each board has a goal. You seed it with a thought or a link, branch ideas, drag one onto another to cross them, and a calibrated jury scores each one with a reason. Scouts bring in leads from X and AI research, an autopilot breeds the strongest ideas within a spending limit, and a gold idea can become a Claude Code project folder. The boards come in English and Swedish.

## For developers

TypeScript on Node with plain JavaScript in the browser. No build step, no framework and one direct dependency. Data is in SQLite, in the `data` folder.

```bash
npm test                                             # 143 tests, no network or real model
npm run calibrate -- --model ollama:gemma4:12b       # can this model tell weak ideas from strong?
npm run calibrate:boards -- --model ollama:gemma4:12b  # can it pick the better of two versions?
```

Run the calibration whenever you change a judging prompt or the jury's model. [CLAUDE.md](CLAUDE.md) explains how the code fits together, what was measured and why some decisions look odd.

Bug reports are welcome. Say what you did, what you expected and what you got. For changes, run the tests first.

## Licence and credits

[MIT](LICENSE). Use it, change it or sell something built on it, as long as you keep the copyright notice and licence text.

This is a fork of [Idea Generator 2](https://github.com/fltman/idea-generator-2) by Anders Bjarby, who built the idea boards, the calibrated jury and the support for all those providers. You can [support Anders on Patreon](https://www.patreon.com/AndersBjarby). This version adds problem networks.
