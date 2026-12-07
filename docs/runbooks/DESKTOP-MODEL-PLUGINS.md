# Bundled model providers in Tzs Desktop

A new Desktop profile lists the shipped Ollama, LM Studio, BYOK (OpenAI and Messages protocols), WorkBuddy, and Our Free Model providers in Plugin Management. Channel-Pack shares the Our Free Model plugin's account pool and lifecycle. Disabling a plugin withdraws its models immediately. Uninstall removes activation from the current profile but does not delete the installer-owned files or the user's settings; enabling it again reinstalls the saved profile selection.

## Configure a provider

Use **Settings → Models**. Only enabled model plugins expose configuration there.

- Ollama and LM Studio default to `http://127.0.0.1:11434` and `http://127.0.0.1:1234/v1` respectively. Set a Base URL and use model discovery to check it.
- BYOK accepts OpenAI Chat, OpenAI Responses, and Messages-compatible endpoints. Each endpoint has a stable route ID and model definitions, including optional reasoning tiers. Save API keys through the separate credential control. The Host uses its existing OS sealing policy and does not include keys in ordinary settings.
- For WorkBuddy, a successfully loaded external `dsh-connect-workbuddy` takes precedence; Plugin Management shows when the external version owns those routes. Disabling it or a failed load restores the bundled provider if the profile enabled it.

Existing Direct Chat, SuperAgent, and per-session model bindings are not rewritten. An unavailable bound model must be selected again explicitly; configured BYOK failover keeps its existing approval/timing rules and a disabled provider cannot be selected as a new failover candidate.

## Packaging

Windows distribution contains the official packages and their manifests under `resources/primary-runtime/model-plugins/`. The trusted Host build links the corresponding package factories into one runtime graph to maintain Cordis identity, validates the shipped catalog before activation, and never loads executable paths from a saved model settings value. Optional browser settings are compiled into the existing desktop client module registry.
