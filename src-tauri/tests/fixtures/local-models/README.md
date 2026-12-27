# Local model server fixtures (synthetic)

Not recordings: no model server was available when these were written. The
shapes follow the servers' documented answers; the model names, sizes, dates,
digests and texts are made up for the test. Replace with a recorded answer
when one is made.

| File | Surface | Read by |
|---|---|---|
| `ollama-api-tags.json` | Ollama `GET /api/tags`: `models[]` with `name`, `size`, `details.parameter_size`, `details.quantization_level` | `local_models::parse_ollama_models` |
| `ollama-api-show-coder.json` | Ollama `POST /api/show`: `capabilities` lists `tools`, not `vision`; `model_info.<arch>.context_length` | `local_models::parse_ollama_show` |
| `ollama-api-show-vision.json` | The same, `capabilities` lists `vision`, not `tools` | `local_models::parse_ollama_show` |
| `ollama-api-show-no-capabilities.json` | The same, with no `capabilities` (an Ollama from before them) | `local_models::parse_ollama_show` |
| `ollama-api-ps.json` | Ollama `GET /api/ps`: the loaded models, each with `context_length` | `local_models::parse_ollama_ps` |
| `lm-studio-api-v0-models.json` | LM Studio `GET /api/v0/models`: `data[]` with `type`, `quantization`, `state`, `max_context_length`, `loaded_context_length`, `capabilities` (one model without it) | `local_models::parse_lm_studio_models` |
| `v1-models.json` | `GET /v1/models` on any OpenAI-compatible server: `data[].id` | `local_models::parse_v1_models` |

Discovery (`local_models::discover`, #1970) reads only these fields. A model
whose answer leaves a fact out reads as unknown, never as no.
