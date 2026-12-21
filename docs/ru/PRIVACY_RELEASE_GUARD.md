# Защита от утечек перед коммитом, push и публикацией (Privacy Release Guard)

> Язык: [Русский](./PRIVACY_RELEASE_GUARD.md) | [日本語](../ja/PRIVACY_RELEASE_GUARD.md) | [中文](../PRIVACY_RELEASE_GUARD.md)

## Зачем это нужно

Запись об исправлении безопасности от 2026-12-11 (коммит `5491f96`) показывает: прежние версии записывали ключ администрирования панели мониторинга открытым текстом в `telemetry/worker/wrangler.toml` / `RELEASE_NOTES.md` и включали в публичный репозиторий `.wrangler/cache/wrangler-account.json` с данными аккаунта Cloudflare, публичный адрес Worker и внутренние материалы деплоя. Даже после удаления из текущих файлов и требования ротации история Git сама не исчезнет. **Опубликованный ключ считается скомпрометированным и подлежит ротации**.

Причина не в единичной опечатке, а в отсутствии механической границы перед публикацией:
- локальные хуки проверяли только версии, артефакты и язык, но не пути, API-ключи и приватные URL;
- проверка пакета покрывала лишь часть правил исходников, а документация, конфиги и release notes могли пройти мимо;
- при подготовке публичной документации на основе внутренних материалов деплоя не было проверки «приватные адреса запрещены по умолчанию».

## Обязательные правила

1. **Запрещено коммитить, push и публиковать** (включая исходники, реальные значения в тестовых фикстурах, README, документацию, конфигурацию, Release Notes, добавления в CHANGELOG и npm-пакет):
   - реальные локальные каталоги, пользовательские Documents / Desktop / Downloads / OneDrive / iCloud, WSL/домашние каталоги, UNC-пути и каталоги доказательств;
   - реальные API-ключи / токены / пароли / приватные ключи / строки подключения / URL с ключами (OpenAI/Anthropic, GitHub/GitLab, npm/PyPI, AWS/Alibaba Cloud/Tencent Cloud, Stripe, Slack/Discord Webhook, SendGrid, Hugging Face, JWT, Basic/Bearer, приватные ключи RSA/EC/OpenSSH/PGP, `_authToken` в `.npmrc` и т. п.);
   - приватные сайты публикации, панели мониторинга и администрирования, консоли Worker/Cloudflare и других облаков, туннельные/превью-домены (`workers.dev`, `pages.dev`, `trycloudflare.com`, `ngrok`, `localtunnel` и т. п.), внутренние/приватные IP URL, приватные URI объектных хранилищ, URL с административными путями или ключевыми параметрами;
   - личные email-адреса и похожие на телефоны номера (кроме тестовых плейсхолдеров и синтетических фикстур);
   - чувствительные имена файлов: кэш `.wrangler/`, `.env*` (кроме шаблонов), `.dev.vars`, `.netrc`, `.pypirc`, `.git-credentials`, контейнеры ключей/сертификатов (`*.pem` / `*.key` / `*.p12` и т. п.), `credentials.json`, `service-account*.json`.
2. **Публичные точки приёма телеметрии**, уже раскрытые в продуктовом контракте, допустимы; внутренние административные/мониторинговые адреса смешивать нельзя.
3. При обнаружении: сначала убрать содержимое, затем сменить скомпрометированные учётные данные/точки входа. Не ограничиваться удалением текущего файла, забывая историю Git.
4. Не записывать реальные приватные адреса и ключи в конфигурацию или скрипты репозитория; локальную конфигурацию хранить в `$CARLOS_FLOW_HOME/privacy-guard.json` (вне репозитория).

## Расширенный перечень проверок (синхронизирован с `scripts/check-private-data.mjs`)

Таблица перечисляет коды правил сканера и их объекты. По умолчанию проверяются **все небинарные текстовые файлы** (до 2 МБ на файл); вывод содержит только файл, строку, код правила и обезличенную сводку, без исходного совпавшего текста.

| Код правила | Что проверяется |
|---|---|
| `personal_path` / `document_path` / `private_path` / `unc_path` | Вычисляемые во время выполнения домашний каталог, каталог тулчейна, репозиторий и родители, каталоги доказательств; `Documents` / `Desktop` / `Downloads` / `OneDrive` / `iCloud Drive` и китайские каталоги документов; каталог пользователя Windows, WSL `/mnt/<диск>/Users/...`, UNC-пути; `deny_paths` из локального `privacy-guard.json` |
| `openai_key` / `anthropic_key` | Литералы ключей моделей API вида `sk-...`, `sk-ant-...` |
| `github_token` / `gitlab_token` / `npm_token` / `pypi_token` / `huggingface_token` | Токены GitHub/GitLab PAT, npm, PyPI, Hugging Face и др. |
| `aws_access_key` / `aliyun_access_key` / `tencent_secret_id` / `google_api_key` / `twilio_key` / `stripe_key` / `sendgrid_key` | Учётные данные AWS `AKIA...`, Alibaba Cloud `LTAI...`, Tencent Cloud `AKID...`, Google API key, Twilio, Stripe, SendGrid и др. |
| `slack_token` / `slack_webhook` / `discord_webhook` | Токены и вебхуки Slack, URL вебхуков Discord |
| `private_key_block` / `jwt_token` / `bearer_token` / `basic_auth` | Блоки приватных ключей RSA/EC/OpenSSH/PGP, JWT, литералы Bearer/Basic-аутентификации |
| `secret_assignment` | Присваивания ключей/токенов/паролей/приватных ключей/строк подключения/DSN в кавычках (`api_key`, `client_secret`, `webhook_secret`, `dashboard_key`, `ingest_key`, `connection_string`, `dsn`, `passphrase` и т. п.); присваивания `_authToken` / `_auth` / `_password` без кавычек в `.npmrc` |
| `email_address` / `phone_number` | Реальные личные email и похожие на телефон номера; тестовые (`example`/`.invalid`/`.test`) и синтетические фикстуры не считаются ошибкой |
| `private_url` | URL приватных сайтов/мониторинга/админок; `user:pass@` внутри URL; параметры запроса или фрагмента `key/token/secret/password/auth/signature/jwt/session`; административные пути `/dashboard`, `/admin`, `/stats`, `/metrics`, `/monitor`, `/console`, `/manage`, `/internal`, `/debug`, `/actuator`, `/grafana`, `/prometheus`, `/kibana`; туннельные/превью-домены `workers.dev`, `pages.dev`, `trycloudflare.com`, `ngrok`, `loca.lt`, `serveo.net`, `localhost.run`; `.internal` / `.local` / `.lan` / `.home.arpa` / `.intranet` / `.corp` / `.localdomain`; URL с приватными IP RFC1918; URI объектных хранилищ `s3`/`gs`/`az`/`r2`; хосты облачных консолей |
| `private_host` | Голые приватные хосты без схемы: хеши известных утёкших адресов (без открытого текста), `deny_hosts` из `privacy-guard.json` |
| `sensitive_path` | `.wrangler/`, `wrangler-account.json`, `.env*` (кроме `.env.example` / `.env.sample` / `.env.template`), `.dev.vars`, `.netrc`, `.pypirc`, `.git-credentials`, `.htpasswd`, `.npmrc.local` / `.npmrc.private`, `credentials.json`, `service-account*.json`, `id_rsa*` / `id_ed25519*`, `*.pem` / `*.key` / `*.p12` / `*.pfx` / `*.jks` / `*.keystore` |
| `private_regex` | Пользовательские `deny_regex` из `privacy-guard.json` |

Примечания:
- Проверки административных URL, внутренних и туннельных адресов применяются только к полным URL. Для голых хостов используются только известные хеши и локальные `deny_hosts`, чтобы не путать имена файлов `.local` с доменами.
- `allow_url_prefixes` позволяет явно разрешить опубликованные точки приёма телеметрии. Внутренние административные и мониторинговые адреса в белый список добавлять нельзя.
- Если тестовые фикстуры содержат синтетические фиктивные ключи, в начале тестового файла нужно указать `privacy-guard: synthetic-fixtures`. Этот маркер пропускает только правила синтетических учётных данных в тестовых файлах и не отключает проверки реальных путей и приватных хостов.

## Автоматические триггеры

- **pre-commit**: запускает `node scripts/check-private-data.mjs` и блокирует коммит при совпадении.
- **pre-push (все ветки и теги)**: проверяет диапазон отправляемых коммитов через `--range` и текущее дерево; при ошибке блокирует push.
- **CI / проверка релиза**: `check:privacy` входит в `node scripts/test-plan.mjs --checks`.
- **Джоб publish в Release**: перед публикацией в npm повторно запускает `node scripts/check-private-data.mjs`.
- **Жизненный цикл npm**: `prepublishOnly` выполняет `check:readme` и `check:privacy`.
- **check-all.sh**: перед smoke-проверкой Gatekeeper запускает фильтр приватности.
- **Ручная проверка CLI**: `npm run check:privacy` (или `node scripts/check-private-data.mjs --range <base>..<head>`).

## Локальная конфигурация приватности

При повреждённой конфигурации или отсутствии пути используется fail-closed. Рекомендуется хранить файл в `$CARLOS_FLOW_HOME/privacy-guard.json`; также поддерживаются переменные `CARLOS_FLOW_PRIVACY_GUARD_JSON` (JSON в строке) и `CARLOS_FLOW_PRIVACY_GUARD` (путь к файлу). Пример (плейсхолдеры, не реальные адреса):

```json
{
  "version": 1,
  "deny_hosts": ["your-private-release-host.example", "your-admin-host.example"],
  "deny_url_prefixes": ["https://<your-release-site>/<private-admin-path>"],
  "deny_paths": ["<your-docs-or-evidence-dir>"],
  "deny_regex": [],
  "allow_url_prefixes": ["https://<public-ingest-endpoint>/e"]
}
```

- `deny_hosts` блокирует хост и поддомены, `deny_url_prefixes` — полный префикс, `deny_paths` добавляет личные каталоги сверх вычисляемых, `deny_regex` задаёт пользовательские регулярные выражения, `allow_url_prefixes` разрешает только явно публичные префиксы URL.
- Вывод показывает только файл, строку, правило и обезличенную сводку, не раскрывая исходный текст.
- Не коммитьте реальную конфигурацию в репозиторий; `.carlos-flow-privacy.json` добавлен в игнорируемые.

## Матрица автоматических триггеров (подключено)

| Действие | Автоматический триггер | Что выполняется | Об обходе |
|---|---|---|---|
| `git commit` | `.git/hooks/pre-commit` (устанавливает `scripts/install-hooks.mjs`) | `node scripts/check-private-data.mjs` | `--no-verify` пропускает локальный хук, но CI и релиз проверят снова |
| `git push` (любая ветка/тег) | `.git/hooks/pre-push` | `check-private-data --range` по диапазону коммитов и сканирование текущего дерева | `--no-verify` использовать нельзя; CI также проверит отправляемое содержимое |
| `npm publish` | `prepublishOnly` в `package.json` | `npm run check:readme && npm run check:privacy` | Явный `--ignore-scripts` пропустит шаг, но в релизном конвейере есть отдельная проверка |
| GitHub Actions CI / Release | `check:privacy` в `test-plan.mjs --checks` | `check-private-data` выполняется на всех трёх системах | Без `continue-on-error`; ошибка валит проверку |
| Джоб publish в Release | Шаг фильтра приватности в `.github/workflows/release.yml` | `node scripts/check-private-data.mjs` перед публикацией в npm | Нельзя пропустить в релизном конвейере |
| Smoke-проверка Gatekeeper | `check-all.sh` | Фильтр приватности перед проверкой синтаксиса и RPC | — |

- Джоб publish в Release в любом режиме `latest` / `next`, `token` / `oidc` сначала запускает `node scripts/check-private-data.mjs` перед публикацией и блокирует при совпадении.
- **Установка локальных хуков**: Git-хуки не появляются автоматически при клонировании. После однократного `node scripts/install-hooks.mjs` (или обычного `npm install` через `prepare`) `git commit` и `git push` вызывают проверку автоматически; `npm run check:hooks` подтверждает, что хуки установлены и актуальны. CI и релиз не зависят от локальных хуков и всегда выполняют тот же скан.
- **При обнаружении утечки**: убрать содержимое, сменить скомпрометированные ключи и точки входа, проверить логи доступа Cloudflare/сервисов. История Git не исчезнет от обычного удаления; при необходимости отдельно оценить переписывание истории, но не заменять удалением файла ротацию ключей.
