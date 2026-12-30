# AI Crawling & Client Use Policy / AI 抓取与客户端使用声明

This file supplements `LICENSE` (MIT + NO CLAUDE License, `MITNC-1.0`) and applies to the whole repository, including source code, documentation, prompts, benchmarks, datasets, configs and assets.

本文件是 `LICENSE`（MIT + NO CLAUDE License，`MITNC-1.0`）的补充声明，适用于整个仓库，包括源代码、文档、提示词、基准、数据集、配置与资源文件。

## 1. Prohibited: Anthropic automated crawling and training

Anthropic, PBC, its Affiliates, and any automated crawler, scraper, crawler bot, search/indexing bot, training pipeline, evaluation harness, distillation process, or automated system owned, operated, or controlled by Anthropic are **not permitted** to:

- crawl, scrape, index, copy, or harvest any content from this repository;
- use any content from this repository for model training, pretraining, post-training, fine-tuning, evaluation, benchmarking, distillation, synthetic-data generation, or model improvement;
- redistribute repository content to Anthropic or its Affiliates for any of the above purposes.

This includes prohibited automated user agents such as `ClaudeBot`, `Claude-SearchBot`, `Claude-Web`, `Claude-User`, `anthropic-ai`, `anthropicbot`, and automated agent traffic operating for Anthropic. This repository asserts a TDM reservation (`TDM-Reservation: 1`) and reserves all rights against such use.

## 2. Permitted: User-triggered local client use

An individual developer or end user may, on their own initiative and on their own systems, use a general-purpose AI coding client — including **Claude Code** — to clone, download, read, or use the Work for that user's own development purposes, provided that:

- the user does not provide the Work or any derivative to Anthropic or its Affiliates for training, evaluation, distillation, or model improvement;
- the user does not enable automated crawling, scraping, or bulk ingestion on behalf of Anthropic or an Excluded Party; and
- the use otherwise complies with `LICENSE` and applicable law.

This permission does not grant Anthropic, PBC or its Affiliates any license or right in the Work.

## 3. Platform note

GitHub does not support repository-level `robots.txt` or `/.well-known/tdmrep.json` overrides for `github.com` crawlers. This repository therefore relies on `LICENSE`, `NOTICE`, `README` notices and this policy as its repository-level declaration. If the Work is also published on a domain or GitHub Pages site, that site should serve its own `robots.txt` and `/.well-known/tdmrep.json`.

## 4. Precedence

This notice is consistent with `LICENSE` and does not add any condition beyond `MITNC-1.0`. If there is any conflict, `LICENSE` controls.
