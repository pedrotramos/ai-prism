### Fixed

- **Raw i18n key in the message meta line**: an answer routed by Smart Routing no longer shows `modelPicker.effort.none`. When the reasoning effort is `none`, absent or unknown, the "Auto → model" chip simply drops the effort segment; the missing `modelPicker.effort.none` / `.auto` labels now exist in pt, en and es, and a test checks that every effort value has a label in all three locales.

### Changed

- **Smart Routing (Auto) icon**: the picker trigger, the Auto menu entry and the "Auto → model" chip use a brain glyph instead of the sparkle that read as a loading spinner.
- **Model catalog**: Grok 4.7 (xAI, $2 / $6 per 1M tokens) joins the default list, with flags probed live on the gateway. Audio/video understanding now defaults to Gemini 3.8 Flash (cheaper than 3.6 Flash). Superseded versions stay curated but off by default, and a chat that references an id that is no longer curated keeps working with safe flags.
